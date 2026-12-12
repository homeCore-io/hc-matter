// The plugin around the mapping: commands and what it says about them, with
// matter-server and the broker faked. Nothing here starts a process or opens a
// socket.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { pack, unpack } from "../src/backup.js";
import { parseConfig } from "../src/config.js";
import type { NodeData } from "../src/devices.js";
import { MatterLink } from "../src/link.js";
import { MatterPlugin } from "../src/plugin.js";

const fixture = (): NodeData => JSON.parse(readFileSync(new URL("./fixtures/standin-node.json", import.meta.url), "utf8"));

/* eslint-disable @typescript-eslint/no-explicit-any */
type Published = { kind: string; id: string; body: unknown };

/** A plugin with the stand-in's node, a fake matter-server client and a recording broker. */
function harness(client: Record<string, unknown> | null = {}, matter = "") {
  const dir = mkdtempSync(join(tmpdir(), "hc-matter-plugin-"));
  const firmware = matter.includes("firmware_updates") ? "" : "firmware_updates = false\n";
  const config = parseConfig(`[matter]\n${firmware}${matter}`, join(dir, "config.toml"));
  const plugin = new MatterPlugin(config, "0.0.0-test") as any;
  const published: Published[] = [];
  const record = (kind: string) => (id: string, body?: unknown, ...rest: unknown[]) => published.push({ kind, id, body: rest.length ? [body, ...rest] : body });
  for (const m of ["publishState", "publishStatePartial", "publishStateForCommand", "publishStatePartialForCommand", "publishAvailability",
    "registerDeviceFull", "registerDeviceSchema", "unregisterDevice", "setAlerts", "reconcileDevices"]) {
    plugin[m] = record(m);
  }
  plugin.publishCommandResult = (id: string, ok: boolean, opts?: unknown) => {
    published.push({ kind: "cmd/result", id, body: { ok, ...(opts as object) } });
  };
  plugin.forwardLog = () => {};
  plugin.notices = { set: () => {} };
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  plugin.mqttUp = true;
  plugin.link.client = client;
  plugin.onNodes([fixture()]);
  const id = (name: string) => [...plugin.devices.values()].find((d: any) => d.name === name).id as string;
  const results = () => published.filter((p) => p.kind === "cmd/result");
  return { plugin, published, id, results, dir, config };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("command results", () => {
  it("refuses a value the device can't take, saying why on cmd/result", async () => {
    const h = harness({ deviceCommand: vi.fn(), writeAttribute: vi.fn() });
    await h.plugin.command(h.id("Living Room Thermostat"), { hvac_mode: "sauna" });
    expect(h.results()).toEqual([{ kind: "cmd/result", id: h.id("Living Room Thermostat"), body: { ok: false, code: "invalid", message: expect.stringMatching(/unknown hvac_mode sauna/) } }]);
  });

  it("refuses a command that isn't an object, rather than throwing where nothing catches it", async () => {
    const h = harness({ deviceCommand: vi.fn() });
    for (const payload of [null, 5, "on", [1]]) {
      await expect(h.plugin.command(h.id("Kettle Plug"), payload)).resolves.toBeUndefined();
    }
    expect(h.results().map((r) => (r.body as { code: string }).code)).toEqual(["invalid", "invalid", "invalid", "invalid"]);
  });

  it("hands the SDK the command's promise, so a failure is counted, not left unhandled", () => {
    const h = harness(null);
    expect(h.plugin.onCommand(h.id("Kettle Plug"), { on: true })).toBeInstanceOf(Promise);
  });

  it("says so when the Matter server isn't there to send it", async () => {
    const h = harness(null);
    await h.plugin.command(h.id("Kettle Plug"), { on: true });
    expect(h.results()).toEqual([{ kind: "cmd/result", id: h.id("Kettle Plug"), body: { ok: false, code: "unavailable", message: expect.any(String) } }]);
  });

  it("says so when the device refuses it", async () => {
    const h = harness({ deviceCommand: vi.fn().mockRejectedValue(new Error("UnsupportedCommand")) });
    await h.plugin.command(h.id("Kettle Plug"), { on: true });
    expect(h.results()).toEqual([{ kind: "cmd/result", id: h.id("Kettle Plug"), body: { ok: false, code: "refused", message: expect.stringMatching(/UnsupportedCommand/) } }]);
  });

  it("confirms a command the device took, which state may never show (identify)", async () => {
    const deviceCommand = vi.fn().mockResolvedValue(undefined);
    const h = harness({ deviceCommand });
    await h.plugin.command(h.id("Sink Leak"), { action: "identify" });
    await settle();
    expect(deviceCommand).toHaveBeenCalledOnce();
    expect(h.results()).toEqual([{ kind: "cmd/result", id: h.id("Sink Leak"), body: { ok: true } }]);
  });
});

describe("firmware alerts", () => {
  // The broker keeps a device's alerts (retained) across the plugin's
  // restarts; the first device of the stand-in's node is where one would be.
  const first = (h: ReturnType<typeof harness>) => h.id("Desk Lamp");
  const cleared = (h: ReturnType<typeof harness>) => h.published.some((p) => p.kind === "setAlerts" && p.id === first(h) && Array.isArray(p.body) && p.body.length === 0);

  it("clears one an earlier run raised once firmware updates are turned off, since its button can't work", () => {
    expect(cleared(harness({}, "firmware_updates = false\n"))).toBe(true);
  });

  it("clears one an earlier run raised once a check finds no update (installed from another app)", () => {
    const h = harness({}, "firmware_updates = true\n");
    h.plugin.firmware.stop();
    h.published.length = 0;
    h.plugin.recordUpdate(String(fixture().node_id), null);
    expect(cleared(h)).toBe(true);
  });
});

/** A streaming action's context that keeps what it is told. */
function streamCtx() {
  const events: { kind: string; data: any }[] = [];
  const ctx = {
    caller: null,
    progress: (data: any) => events.push({ kind: "progress", data }),
    itemAdd: (data: any) => events.push({ kind: "item", data }),
    complete: (data: any) => events.push({ kind: "complete", data }),
    error: (data: any) => events.push({ kind: "error", data }),
    isCanceled: () => false,
  };
  return { ctx, events };
}

describe("backups", () => {
  it("hold the controller's pairings when storage_dir puts them somewhere of its own", async () => {
    vi.spyOn(MatterLink.prototype, "connect").mockImplementation(() => {});
    const h = harness({ disconnect: () => {} }, 'storage_dir = "fabric"\n');
    // Started again after the copy: not in a test.
    h.plugin.server.resume = () => {};
    mkdirSync(join(h.config.matter.storageDir, "server-1"), { recursive: true });
    writeFileSync(join(h.config.matter.storageDir, "server-1", "snapshot.json.gz"), "fabric");
    const { ctx, events } = streamCtx();
    await h.plugin.backup(ctx);
    expect(events.find((e) => e.kind === "error")).toBeUndefined();
    const file = Buffer.from(events.filter((e) => e.data?.data?.piece !== undefined).map((e) => e.data.data.piece).join(""), "base64");
    // What restore_backup would take back.
    expect(Object.keys(unpack(file).files)).toContain("matter-server/server-1/snapshot.json.gz");
  });
});

describe("pausing Matter", () => {
  it("connects again after a server that didn't stop in time, which never says it is ready again", async () => {
    const connect = vi.spyOn(MatterLink.prototype, "connect").mockImplementation(() => {});
    const h = harness({ disconnect: () => {} });
    h.plugin.server.stop = async () => false;
    h.plugin.server.resume = () => {};
    const { ctx, events } = streamCtx();
    await h.plugin.backup(ctx);
    expect(events.find((e) => e.kind === "error")?.data).toMatch(/didn't pause in time/);
    expect(connect).toHaveBeenCalled();
    connect.mockRestore();
  });

  it("starts again when a restore fails, and says why", async () => {
    const connect = vi.spyOn(MatterLink.prototype, "connect").mockImplementation(() => {});
    const h = harness({ disconnect: () => {} });
    h.plugin.server.stop = async () => true;
    const resume = vi.fn();
    h.plugin.server.resume = resume;
    vi.spyOn(console, "error").mockImplementation(() => {});
    mkdirSync(join(h.config.matter.storageDir, "server-1"), { recursive: true });
    writeFileSync(join(h.config.matter.storageDir, "server-1", "snapshot.json.gz"), "fabric");
    // A backup whose second file can't be written (its folder is a file).
    const file = join(h.dir, "backup.json.gz");
    writeFileSync(file, pack({ "matter-server/a": Buffer.from("x"), "matter-server/a/b": Buffer.from("y") }, "0.0.0"));
    await expect(h.plugin.restore(file)).rejects.toThrow(/previous pairings are back in place/);
    expect(resume).toHaveBeenCalled();
    expect(readFileSync(join(h.config.matter.storageDir, "server-1", "snapshot.json.gz"), "utf8")).toBe("fabric");
    connect.mockRestore();
  });
});

describe("notices about the Matter server", () => {
  function noticed(h: ReturnType<typeof harness>) {
    const seen: string[][] = [];
    h.plugin.notices = { set: (list: { code: string }[]) => seen.push(list.map((n) => n.code)) };
    return () => seen[seen.length - 1] ?? [];
  }

  it("says the server is restarting only when it stays down, not on every blip", () => {
    vi.useFakeTimers();
    try {
      const h = harness({});
      const last = noticed(h);
      h.plugin.link.client = null;
      h.plugin.onLinkDown();
      h.plugin.refreshNotices();
      expect(last()).not.toContain("matter_server_restarting");
      vi.advanceTimersByTime(15_000);
      expect(last()).toContain("matter_server_restarting");
      // Back: gone.
      h.plugin.link.client = {};
      h.plugin.onNodes([fixture()]);
      expect(last()).not.toContain("matter_server_restarting");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps saying a server that keeps falling over is failing while it starts each time", () => {
    const h = harness({});
    const last = noticed(h);
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.plugin.link.connect = () => {};
    const events = h.plugin.server.events;
    events.onExit(1, null, 3, ["fatal: no IPv6"]);
    expect(last()).toContain("matter_server_failing");
    events.onReady();
    h.plugin.refreshNotices();
    expect(last()).toContain("matter_server_failing");
    events.onHealthy();
    expect(last()).not.toContain("matter_server_failing");
  });
});

describe("a command with keys the device has nothing to do with", () => {
  it("does what it can, and says what it left out instead of a bare ok", async () => {
    const deviceCommand = vi.fn().mockResolvedValue(undefined);
    const h = harness({ deviceCommand });
    await h.plugin.command(h.id("Kettle Plug"), { on: true, color_temp: 2700 });
    expect(deviceCommand).toHaveBeenCalledOnce();
    expect(h.results()).toEqual([{ kind: "cmd/result", id: h.id("Kettle Plug"), body: { ok: true, message: expect.stringMatching(/Ignored color_temp/) } }]);
  });
});
