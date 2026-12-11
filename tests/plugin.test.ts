// The plugin around the mapping: commands and what it says about them, with
// matter-server and the broker faked. Nothing here starts a process or opens a
// socket.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type { NodeData } from "../src/devices.js";
import { MatterPlugin } from "../src/plugin.js";

const fixture = (): NodeData => JSON.parse(readFileSync(new URL("./fixtures/standin-node.json", import.meta.url), "utf8"));

/* eslint-disable @typescript-eslint/no-explicit-any */
type Published = { kind: string; id: string; body: unknown };

/** A plugin with the stand-in's node, a fake matter-server client and a recording broker. */
function harness(client: Record<string, unknown> | null = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hc-matter-plugin-"));
  const config = parseConfig("[matter]\nfirmware_updates = false\n", join(dir, "config.toml"));
  const plugin = new MatterPlugin(config, "0.0.0-test") as any;
  const published: Published[] = [];
  const record = (kind: string) => (id: string, body?: unknown, ...rest: unknown[]) => published.push({ kind, id, body: rest.length ? [body, ...rest] : body });
  for (const m of ["publishState", "publishStatePartial", "publishStateForCommand", "publishStatePartialForCommand", "publishAvailability",
    "registerDeviceFull", "registerDeviceSchema", "unregisterDevice", "setAlerts", "reconcileDevices"]) {
    plugin[m] = record(m);
  }
  plugin.publishCommandResult = (id: string, ok: boolean, opts?: unknown) => published.push({ kind: "cmd/result", id, body: { ok, ...(opts as object) } });
  plugin.forwardLog = () => {};
  plugin.notices = { set: () => {} };
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  plugin.mqttUp = true;
  plugin.link.client = client;
  plugin.onNodes([fixture()]);
  const id = (name: string) => [...plugin.devices.values()].find((d: any) => d.name === name).id as string;
  const results = () => published.filter((p) => p.kind === "cmd/result");
  return { plugin, published, id, results };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("command results", () => {
  it("refuses a value the device can't take, saying why on cmd/result", async () => {
    const h = harness({ deviceCommand: vi.fn(), writeAttribute: vi.fn() });
    await h.plugin.command(h.id("Living Room Thermostat"), { hvac_mode: "sauna" });
    expect(h.results()).toEqual([{ kind: "cmd/result", id: h.id("Living Room Thermostat"), body: { ok: false, code: "invalid", message: expect.stringMatching(/unknown hvac_mode sauna/) } }]);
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
