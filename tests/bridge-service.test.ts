import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BridgePart, HomeDevice } from "../src/bridge/model.js";
import { BridgeService } from "../src/bridge/service.js";

const lamp = (device_id: string): HomeDevice => ({
  device_id, name: "Garage light", device_type: "light", plugin_id: "core.glue", available: true, attributes: { on: false },
  schema: { attributes: {} },
});

/** A service with a stand-in homeCore and bridge, sharing `switch_garage` unless `saved` (bridge.json) says otherwise. */
function service(saved?: object) {
  const dir = mkdtempSync(join(tmpdir(), "hc-matter-bridge-"));
  if (saved) writeFileSync(join(dir, "bridge.json"), JSON.stringify(saved));
  const svc = new BridgeService(dir, "plugin.matter", () => {});
  const calls: string[] = [];
  const fail = { rekey: false };
  const bridge = {
    share: async (d: HomeDevice, parts: BridgePart[]) => void calls.push(`share ${d.device_id} ${parts.map((p) => p.key).join(",")}`),
    rekey: async (from: string, d: HomeDevice, parts: BridgePart[]) => {
      if (fail.rekey) throw new Error("no room on the bridge");
      calls.push(`rekey ${from} -> ${d.device_id} ${parts.map((p) => p.key).join(",")}`);
    },
    unshare: async (id: string) => void calls.push(`unshare ${id}`),
    stop: async () => {},
  };
  const s = svc as unknown as Record<string, unknown>;
  s.bridge = bridge;
  s.home = { close: () => {}, schema: async () => null };
  if (!saved) (s.store as { share(id: string, c: boolean): void }).share("switch_garage", false);
  const snapshot = (list: HomeDevice[]) => (s.onSnapshot as (l: HomeDevice[]) => Promise<void>).call(svc, list);
  const saved_ = () => JSON.parse(readFileSync(join(dir, "bridge.json"), "utf8")).devices as Record<string, Record<string, unknown>>;
  return { svc, calls, snapshot, fail, saved: saved_ };
}

describe("the bridge following homeCore's snapshot", () => {
  it("shows a shared device homeCore has", async () => {
    const { calls, snapshot } = service();
    await snapshot([lamp("switch_garage")]);
    expect(calls).toEqual(["share switch_garage hc_switch_garage"]);
  });

  it("keeps the part keys a device that moved id was shared under, as an older bridge saved them", async () => {
    const { calls, snapshot } = service({
      enabled: true, passcode: 20202021, discriminator: 3840,
      devices: { "core.switch_garage": { key_id: "switch_garage" } },
    });
    await snapshot([lamp("core.switch_garage")]);
    expect(calls).toEqual(["share core.switch_garage hc_switch_garage"]);
  });

  it("takes a device homeCore no longer has off the bridge", async () => {
    const { calls, snapshot } = service();
    await snapshot([]);
    expect(calls).toEqual(["unshare switch_garage"]);
  });
});

describe("homeCore replacing a shared device", () => {
  const plug = (device_id: string, extra: Partial<HomeDevice> = {}): HomeDevice => ({
    device_id, name: "Heater plug", device_type: "switch", plugin_id: "plugin.zwave", available: true, attributes: { on: false },
    schema: { attributes: {} }, ...extra,
  });
  const choices = (devices: object) => ({ enabled: true, passcode: 20202021, discriminator: 3840, devices });
  const replace = (svc: BridgeService, from: string, to: HomeDevice | string, dry_run = false) =>
    svc.action("replace_device_reference", { from, to: typeof to === "string" ? to : to.device_id, to_device: typeof to === "string" ? undefined : to, dry_run }, "kim") as
      Promise<{ places: { result: string; reason?: string; where: string }[] }>;

  it("lists what it shares, all or only what is asked about", async () => {
    const { svc } = service(choices({ "zwave.plug_1": {}, "hue.lamp": {} }));
    const all = (await svc.action("device_references", {}, "kim")) as { references: { device_id: string; where: string }[] };
    expect(all.references.map((r) => r.device_id)).toEqual(["zwave.plug_1", "hue.lamp"]);
    expect(all.references[0].where).toBe("Matter bridge, shared with other apps");
    const one = (await svc.action("device_references", { device_ids: ["hue.lamp", "x.y"] }, "kim")) as { references: unknown[] };
    expect(one.references).toHaveLength(1);
  });

  it("shares the new device as the same part, keeping the key the other apps know it by", async () => {
    const { svc, calls, snapshot, saved } = service(choices({ "zwave.plug_1": {} }));
    await snapshot([plug("zwave.plug_1"), plug("zigbee.plug_9")]);
    calls.length = 0;

    // Asking first changes nothing.
    expect((await replace(svc, "zwave.plug_1", plug("zigbee.plug_9"), true)).places[0].result).toBe("would_change");
    expect(calls).toEqual([]);
    expect(Object.keys(saved())).toEqual(["zwave.plug_1"]);

    expect((await replace(svc, "zwave.plug_1", plug("zigbee.plug_9"))).places[0].result).toBe("changed");
    // The endpoints are kept (rekey, not unshare and share), under the old key.
    expect(calls).toEqual(["rekey zwave.plug_1 -> zigbee.plug_9 hc_zwave_plug_1"]);
    expect(saved()).toEqual({ "zigbee.plug_9": { key_id: "zwave.plug_1", kinds: ["plug"] } });

    // Again: nothing is shared under the old id, so nothing to do.
    expect((await replace(svc, "zwave.plug_1", plug("zigbee.plug_9"))).places).toEqual([]);
    // A later snapshot shows it under the same key still.
    calls.length = 0;
    await snapshot([plug("zigbee.plug_9")]);
    expect(calls).toEqual(["share zigbee.plug_9 hc_zwave_plug_1"]);
  });

  it("keeps an older key through a second replacement", async () => {
    const { svc, snapshot, saved } = service(choices({ "zigbee.plug_9": { key_id: "zwave.plug_1" } }));
    await snapshot([plug("zigbee.plug_9"), plug("shelly.plug_3")]);
    expect((await replace(svc, "zigbee.plug_9", plug("shelly.plug_3"))).places[0].result).toBe("changed");
    expect(saved()["shelly.plug_3"].key_id).toBe("zwave.plug_1");
  });

  it("refuses a device that would show as another kind, and changes nothing", async () => {
    const { svc, calls, snapshot, saved } = service(choices({ "zwave.plug_1": {} }));
    await snapshot([plug("zwave.plug_1"), lamp("hue.lamp")]);
    calls.length = 0;
    const r = await replace(svc, "zwave.plug_1", lamp("hue.lamp"));
    expect(r.places[0].result).toBe("refused");
    expect(r.places[0].reason).toContain("shows as switch");
    expect(r.places[0].reason).toContain("would show as light");
    expect(calls).toEqual([]);
    expect(Object.keys(saved())).toEqual(["zwave.plug_1"]);
  });

  it("refuses a device that can't be shared at all", async () => {
    const { svc, snapshot } = service(choices({ "zwave.plug_1": {} }));
    await snapshot([plug("zwave.plug_1")]);
    const r = await replace(svc, "zwave.plug_1", plug("sonos.den", { device_type: "media_player" }));
    expect(r.places[0].result).toBe("refused");
    expect(r.places[0].reason).toContain("can't be shared");
  });

  it("never shares something that can be unlocked or opened without its confirmation", async () => {
    const { svc, calls, snapshot, saved } = service(choices({ "zwave.plug_1": {}, "zwave.gate": { security_confirmed: true } }));
    await snapshot([plug("zwave.plug_1"), plug("zwave.gate", { security: true })]);
    calls.length = 0;
    // The old plug was an ordinary one; the new one counts for security.
    const r = await replace(svc, "zwave.plug_1", plug("zigbee.gate_plug", { security: true }));
    expect(r.places[0].result).toBe("refused");
    expect(r.places[0].reason).toContain("unlocked or opened");
    expect(calls).toEqual([]);
    // One whose confirmation was given keeps it for its replacement.
    expect((await replace(svc, "zwave.gate", plug("zigbee.gate_plug", { security: true }))).places[0].result).toBe("changed");
    expect(saved()["zigbee.gate_plug"].security_confirmed).toBe(true);
  });

  it("leaves both alone when the new device is already shared in its own right", async () => {
    const { svc, calls, snapshot, saved } = service(choices({ "zwave.plug_1": {}, "zigbee.plug_9": {} }));
    await snapshot([plug("zwave.plug_1"), plug("zigbee.plug_9")]);
    calls.length = 0;
    const r = await replace(svc, "zwave.plug_1", plug("zigbee.plug_9"));
    expect(r.places[0].result).toBe("refused");
    expect(r.places[0].reason).toContain("already shared");
    expect(calls).toEqual([]);
    expect(Object.keys(saved()).sort()).toEqual(["zigbee.plug_9", "zwave.plug_1"]);
  });

  it("goes by what the old device last showed as once homeCore no longer has it", async () => {
    const { svc, snapshot, saved } = service(choices({ "zwave.plug_1": {} }));
    await snapshot([plug("zwave.plug_1")]);
    expect(saved()["zwave.plug_1"].kinds).toEqual(["plug"]);
    // The old plug is deleted from homeCore; its choice stays.
    await snapshot([]);
    expect((await replace(svc, "zwave.plug_1", lamp("hue.lamp"))).places[0].result).toBe("refused");
    expect((await replace(svc, "zwave.plug_1", plug("zigbee.plug_9"))).places[0].result).toBe("changed");
    expect(Object.keys(saved())).toEqual(["zigbee.plug_9"]);
  });

  it("says so when the old device is gone and was never seen by this version", async () => {
    const { svc } = service(choices({ "zwave.plug_1": {} }));
    const r = await replace(svc, "zwave.plug_1", plug("zigbee.plug_9"));
    expect(r.places[0].result).toBe("refused");
    expect(r.places[0].reason).toContain("does not know what the old device showed as");
  });

  it("puts it back as it was when the new device can't be put on the bridge", async () => {
    const { svc, calls, snapshot, saved, fail } = service(choices({ "zwave.plug_1": {} }));
    await snapshot([plug("zwave.plug_1"), plug("zigbee.plug_9")]);
    calls.length = 0;
    fail.rekey = true;
    const r = await replace(svc, "zwave.plug_1", plug("zigbee.plug_9"));
    expect(r.places[0].result).toBe("refused");
    expect(r.places[0].reason).toContain("no room on the bridge");
    expect(Object.keys(saved())).toEqual(["zwave.plug_1"]);
    expect(calls).toEqual(["share zwave.plug_1 hc_zwave_plug_1"]);
    // Sent again once it can: done.
    fail.rekey = false;
    expect((await replace(svc, "zwave.plug_1", plug("zigbee.plug_9"))).places[0].result).toBe("changed");
  });
});
