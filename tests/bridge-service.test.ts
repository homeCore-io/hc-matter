import { mkdtempSync, writeFileSync } from "node:fs";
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
  const bridge = {
    share: async (d: HomeDevice, parts: BridgePart[]) => void calls.push(`share ${d.device_id} ${parts.map((p) => p.key).join(",")}`),
    unshare: async (id: string) => void calls.push(`unshare ${id}`),
    stop: async () => {},
  };
  const s = svc as unknown as Record<string, unknown>;
  s.bridge = bridge;
  s.home = { close: () => {}, schema: async () => null };
  if (!saved) (s.store as { share(id: string, c: boolean): void }).share("switch_garage", false);
  const snapshot = (list: HomeDevice[]) => (s.onSnapshot as (l: HomeDevice[]) => Promise<void>).call(svc, list);
  return { svc, calls, snapshot };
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
