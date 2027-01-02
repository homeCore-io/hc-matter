// The plugin around the mapping: commands and what it says about them, with
// matter-server and the broker faked. Nothing here starts a process or opens a
// socket.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const answered: unknown[] = [];
  const record = (kind: string) => (id: string, body?: unknown, ...rest: unknown[]) => published.push({ kind, id, body: rest.length ? [body, ...rest] : body });
  for (const m of ["publishState", "publishStatePartial", "publishStateForCommand", "publishStatePartialForCommand", "publishAvailability",
    "registerDeviceFull", "registerDeviceSchema", "unregisterDevice", "setAlerts", "reconcileDevices"]) {
    plugin[m] = record(m);
  }
  // The command it names is checked where that matters; here only what is said.
  plugin.publishCommandResult = (id: string, ok: boolean, { command, ...opts }: any = {}) => {
    answered.push(command);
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
  return { plugin, published, answered, id, results, dir, config };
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

describe("what a command is answered with", () => {
  const lockNode = (attributes: Record<string, unknown> = {}): NodeData => ({
    node_id: 7, available: true, is_bridge: false,
    attributes: { "0/29/1": [29, 40], "0/40/18": "lock-uid", "1/29/0": [{ "0": 0x000a, "1": 1 }], "1/29/1": [29, 257, 47], "1/29/3": [],
      "1/257/0": 2, "1/257/65532": 0, "1/47/65532": 2, "1/47/12": 160, ...attributes },
  });
  const withLock = (client: Record<string, unknown>) => {
    const h = harness(client);
    h.plugin.onNodes([lockNode()]);
    h.published.length = 0;
    return { h, door: [...h.plugin.devices.keys()][0] as string };
  };

  it("names the command, and does not take the battery moving for the lock turning", async () => {
    let took = () => {};
    const { h, door } = withLock({ deviceCommand: () => new Promise<void>((r) => { took = r; }) });
    const command = { locked: true, _hc: { command_id: "c1" } };
    const done = h.plugin.onCommand(door, command);
    h.plugin.onNodeChanged({ nodeId: 7, reason: "attribute_updated", attributeKey: "1/47/12" }, lockNode({ "1/47/12": 150 }));
    expect(h.published.map((p) => p.kind)).toEqual(["publishStatePartial"]);
    h.plugin.onNodeChanged({ nodeId: 7, reason: "attribute_updated", attributeKey: "1/257/0" }, lockNode({ "1/47/12": 150, "1/257/0": 1 }));
    expect(h.published.at(-1)).toMatchObject({ kind: "publishStatePartialForCommand", body: [{ locked: true }, command, expect.anything()] });
    took();
    await done;
    expect(h.answered).toEqual([command]);
  });

  it("carries out a device's commands one after the other", async () => {
    const order: string[] = [];
    const h = harness({ deviceCommand: async (_n: unknown, _e: unknown, _c: unknown, name: string) => { order.push(name); await settle(); } });
    const lamp = h.id("Desk Lamp");
    await Promise.all([h.plugin.onCommand(lamp, { color_temp: 2700, brightness_pct: 50 }), h.plugin.onCommand(lamp, { on: false })]);
    expect(order).toEqual(["moveToColorTemperature", "moveToLevelWithOnOff", "off"]);
  });

  it("does not unlock a door minutes late", async () => {
    vi.useFakeTimers();
    try {
      const sent: string[] = [];
      let fail = (_e: Error) => {};
      const { h, door } = withLock({ deviceCommand: (_n: unknown, _e: unknown, _c: unknown, name: string) => { sent.push(name); return new Promise((_r, reject) => { fail = reject; }); } });
      const first = h.plugin.onCommand(door, { locked: true });
      const second = h.plugin.onCommand(door, { locked: false });
      await vi.advanceTimersByTimeAsync(30_000);
      fail(new Error("timed out"));
      await Promise.all([first, second]);
      expect(sent).toEqual(["lockDoor"]);
      expect(h.results().map((r) => (r.body as { ok: boolean }).ok)).toEqual([false, false]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("nodes that are gone, half read, or there twice", () => {
  const first = (h: ReturnType<typeof harness>) => [...h.plugin.devices.values()] as { id: string; nodeId: string }[];

  it("keeps the devices of a node listed without what it has", () => {
    const h = harness({});
    h.published.length = 0;
    const bare = { ...fixture(), available: false, attributes: {} };
    h.plugin.onNodes([bare]);
    h.plugin.onNodeChanged({ nodeId: bare.node_id, reason: "node_updated" }, bare);
    expect(h.published.filter((p) => p.kind === "unregisterDevice")).toEqual([]);
    for (const p of h.published.filter((x) => x.kind === "reconcileDevices")) expect((p.id as unknown as Set<string>).size).toBe(h.plugin.devices.size);
    expect(h.plugin.devices.size).toBeGreaterThan(0);
  });

  it("uses the node that answers when a device was reset and paired again", () => {
    const h = harness({});
    const old = { ...fixture(), available: false };
    const again = { ...fixture(), node_id: Number(old.node_id) + 1 };
    h.plugin.onNodes([old, again]);
    expect(new Set(first(h).map((d) => d.nodeId))).toEqual(new Set([String(again.node_id)]));
    // The dead one says something (matter-server gave up on it again): no change.
    h.plugin.onNodeChanged({ nodeId: old.node_id, reason: "node_updated" }, old);
    expect(new Set(first(h).map((d) => d.nodeId))).toEqual(new Set([String(again.node_id)]));
    // The dead one is removed: the devices stay.
    h.published.length = 0;
    h.plugin.onNodeChanged({ nodeId: old.node_id, reason: "node_removed" }, null);
    expect(h.published.filter((p) => p.kind === "unregisterDevice")).toEqual([]);
    expect(first(h).length).toBeGreaterThan(0);
  });
});

describe("one node that is never read", () => {
  const other = (): NodeData => ({ node_id: 77, available: true, is_bridge: false, attributes: { "0/29/1": [29, 40], "0/40/18": "plug-uid", "1/29/0": [{ "0": 0x010a, "1": 1 }], "1/29/1": [29, 6], "1/29/3": [], "1/6/0": true } });
  const bare = (id: number): NodeData => ({ node_id: id, available: false, is_bridge: false, attributes: {} });
  const kept = (h: ReturnType<typeof harness>) => h.published.filter((p) => p.kind === "reconcileDevices").map((p) => [...(p.id as unknown as Set<string>)]).at(-1);
  /** The plugin started again on the same folder, with these nodes listed. */
  const restart = (h: ReturnType<typeof harness>, nodes: NodeData[]) => {
    const p = new MatterPlugin(h.config, "0.0.0-test") as any;
    const lives: Set<string>[] = [];
    for (const m of ["publishState", "publishStatePartial", "publishAvailability", "registerDeviceFull", "registerDeviceSchema", "unregisterDevice", "setAlerts", "forwardLog", "publishPluginStatus", "enableManagement"]) p[m] = () => {};
    p.reconcileDevices = (live: Set<string>) => lives.push(live);
    const notices: string[] = [];
    p.notices = { set: (l: { code: string }[]) => notices.splice(0, notices.length, ...l.map((n) => n.code)) };
    p.onNodes(nodes);
    p.onConnect();
    return { p, last: () => lives.at(-1) && [...lives.at(-1)!].sort(), notices };
  };

  it("holds back its own devices, and not the removal of another node's", () => {
    const h = harness({});
    h.plugin.onNodes([fixture(), other()]);
    const all = [...h.plugin.devices.values()] as { id: string; nodeId: string }[];
    const its = all.filter((d) => d.nodeId !== "77").map((d) => d.id).sort();
    expect(kept(h)).toHaveLength(all.length);
    // While the plugin was down node 77 was removed, and the other is not read since.
    const r = restart(h, [bare(Number(fixture().node_id))]);
    expect(r.last()).toEqual(its);
    // And it still knows at the start after that.
    expect(restart(h, [bare(Number(fixture().node_id))]).last()).toEqual(its);
    // Read at last, without one: that one goes.
    r.p.onNodeChanged({ nodeId: 77, reason: "node_added" }, other());
    r.p.onNodeChanged({ nodeId: fixture().node_id, reason: "node_removed" }, null);
    expect(r.last()).toEqual(all.filter((d) => d.nodeId === "77").map((d) => d.id));
  });

  it("that is new may be a device paired again: what has lost its node waits for it", () => {
    const h = harness({});
    h.plugin.onNodes([fixture(), other()]);
    const plug = ([...h.plugin.devices.values()] as { id: string; nodeId: string }[]).find((d) => d.nodeId === "77")!.id;
    expect(restart(h, [fixture(), bare(78)]).last()).toContain(plug);
    expect(restart(h, [fixture()]).last()).not.toContain(plug);
  });

  it("removes nothing when it is not known whose the devices are, and says so after an hour", () => {
    vi.useFakeTimers();
    try {
      const h = harness({});
      rmSync(join(h.dir, "data", "device-nodes.json"));
      const r = restart(h, [bare(5), other()]);
      expect(r.last()).toBeUndefined();
      expect(r.notices).not.toContain("nodes_unread");
      vi.advanceTimersByTime(61 * 60_000);
      expect(r.notices).toContain("nodes_unread");
      r.p.onNodeChanged({ nodeId: 5, reason: "node_removed" }, null);
      expect(r.last()).toHaveLength(1);
      expect(r.notices).not.toContain("nodes_unread");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a Matter server that does not come back", () => {
  it("its devices show as unavailable after a minute, and again as available when it is back", () => {
    vi.useFakeTimers();
    try {
      const h = harness({});
      const lamp = h.id("Desk Lamp");
      const said = () => h.published.filter((p) => p.kind === "publishAvailability" && p.id === lamp).map((p) => p.body);
      h.published.length = 0;
      h.plugin.link.client = null;
      h.plugin.onLinkDown();
      vi.setSystemTime(Date.now() - 3_600_000);
      vi.advanceTimersByTime(59_000);
      expect(said()).toEqual([]);
      vi.advanceTimersByTime(2_000);
      expect(said()).toEqual([false]);
      h.plugin.onNodes([fixture()]);
      expect(said()).toEqual([false, true]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a Matter server that runs and answers nothing", () => {
  it("is ended after five minutes, once an hour at most, and not when it only keeps restarting", () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = harness({});
      const notices: string[][] = [];
      h.plugin.notices = { set: (list: { code: string }[]) => notices.push(list.map((n) => n.code)) };
      let young = true;
      const endStuck = vi.fn();
      Object.defineProperty(h.plugin.server, "runningFor", { get: () => (young ? 1000 : 10 * 60_000) });
      h.plugin.server.endStuck = endStuck;
      h.plugin.link.client = null;
      h.plugin.onLinkDown();
      vi.advanceTimersByTime(6 * 60_000);
      expect(endStuck).not.toHaveBeenCalled();
      young = false;
      vi.advanceTimersByTime(61_000);
      expect(endStuck).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(50 * 60_000);
      expect(endStuck).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(11 * 60_000);
      expect(endStuck).toHaveBeenCalledTimes(2);
      // Killed: said for a day.
      endStuck.mock.calls[1]![0]();
      expect(notices.at(-1)).toContain("matter_server_killed");
      h.plugin.onNodes([fixture()]);
      vi.advanceTimersByTime(3 * 3_600_000);
      expect(endStuck).toHaveBeenCalledTimes(2);
      expect(notices.at(-1)).toContain("matter_server_killed");
      vi.advanceTimersByTime(22 * 3_600_000);
      expect(notices.at(-1)).not.toContain("matter_server_killed");
    } finally {
      vi.useRealTimers();
    }
  });
});
