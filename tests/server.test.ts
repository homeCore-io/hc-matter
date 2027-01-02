// The matter-server supervisor, with a program that isn't matter-server:
// nothing here speaks Matter or opens a network socket.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

describe("the launcher", () => {
  it("lets matter-server close its storage when the plugin is gone, its pipes closed and it slow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hc-matter-launcher-"));
    writeFileSync(join(dir, "bin.mjs"), `
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {
        process.stdout.write("stopping\\n");
        setTimeout(() => process.stdout.write("closing\\n"), 100);
        setTimeout(() => { writeFileSync(${JSON.stringify(join(dir, "closed"))}, "fabric"); process.exit(0); }, 3500);
      });
      setInterval(() => {}, 1000);
      process.stdout.write("up\\n");`);
    const child = spawn(process.execPath, [fileURLToPath(new URL("../out/launch-server.js", import.meta.url)), join(dir, "bin.mjs")], { stdio: ["pipe", "pipe", "pipe"] });
    await new Promise((r) => child.stdout.once("data", r));
    child.stdout.destroy();
    child.stderr.destroy();
    child.stdin.destroy();
    await new Promise((r) => child.once("exit", r));
    expect(readFileSync(join(dir, "closed"), "utf8")).toBe("fabric");
  }, 15_000);
});
