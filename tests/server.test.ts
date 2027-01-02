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

describe("a stuck server", () => {
  // The built one: it starts the launcher beside it.
  async function run(program: string, waitMs: number) {
    const { MatterServerProcess: Built } = (await import(new URL("../out/server.js", import.meta.url).href)) as { MatterServerProcess: typeof MatterServerProcess };
    const dir = mkdtempSync(join(tmpdir(), "hc-matter-stuck-"));
    const bin = join(dir, "bin.mjs");
    writeFileSync(bin, program.replaceAll("SAVED", JSON.stringify(join(dir, "saved"))));
    const said: string[] = [];
    const exits: (string | null)[] = [];
    const p = new Built({ ...settings(), storageDir: join(dir, "store"), socketPath: join(dir, "s.sock") }, (_l, m) => said.push(m), { onReady: () => {}, onExit: (_c, signal) => exits.push(signal) }, process.execPath, bin);
    p.start();
    await vi.waitFor(() => expect(said.some((m) => m.includes("up"))).toBe(true), { timeout: 5000 });
    const killed = vi.fn();
    p.endStuck(killed, waitMs);
    await vi.waitFor(() => expect(exits.length).toBe(1), { timeout: 8000 });
    const restarts = (p as unknown as { restartTimer: unknown }).restartTimer !== null;
    await p.stop();
    return { dir, killed, exits, restarts };
  }

  it("that still can, saves and goes by itself", async () => {
    const r = await run(`
      import { writeFileSync } from "node:fs";
      const t = setInterval(() => {}, 1000);
      process.on("SIGTERM", () => setTimeout(() => { writeFileSync(SAVED, "fabric"); clearInterval(t); }, 500));
      console.log("up");`, 6000);
    expect(r.killed).not.toHaveBeenCalled();
    expect(r.exits).toEqual([null]);
    expect(readFileSync(join(r.dir, "saved"), "utf8")).toBe("fabric");
    expect(r.restarts).toBe(true);
  }, 15_000);

  it("that cannot is killed, and started again", async () => {
    const r = await run('process.on("SIGTERM", () => {}); console.log("up"); for (;;);', 1000);
    expect(r.killed).toHaveBeenCalledOnce();
    expect(r.exits).toEqual(["SIGKILL"]);
    expect(r.restarts).toBe(true);
  }, 15_000);
});
