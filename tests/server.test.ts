// The matter-server supervisor, with a program that isn't matter-server:
// nothing here speaks Matter or opens a network socket.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { MatterServerProcess } from "../src/server.js";

function settings() {
  const dir = mkdtempSync(join(tmpdir(), "hc-matter-server-"));
  return parseConfig("", join(dir, "config.toml")).matter;
}

describe("the matter-server supervisor", () => {
  it("treats a server that could not be started at all as one that stopped: it says so and tries again", async () => {
    const onExit = vi.fn();
    const p = new MatterServerProcess(settings(), () => {}, { onReady: () => {}, onExit }, "/nonexistent/hc-matter-test/node");
    p.start();
    await vi.waitFor(() => expect(onExit).toHaveBeenCalled(), { timeout: 2000 });
    const restart = (p as unknown as { restartTimer: NodeJS.Timeout | null }).restartTimer;
    expect(restart).not.toBeNull();
    await p.stop();
  });
});
