import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HomeDevice } from "../src/bridge/model.js";
import { BridgeService, RENAMES_RETRY_MS } from "../src/bridge/service.js";

const lamp = (device_id: string): HomeDevice => ({
  device_id, name: "Garage light", device_type: "light", plugin_id: "core.glue", available: true, attributes: { on: false },
  schema: { attributes: {} },
});

/** A service with a stand-in homeCore and bridge; `renamed` answers the renames list. */
function service(renamed: () => Promise<{ from: string; to: string }[]>) {
  const svc = new BridgeService(mkdtempSync(join(tmpdir(), "hc-matter-bridge-")), "plugin.matter", () => {});
  const calls: string[] = [];
  const bridge = {
    share: async (d: HomeDevice) => void calls.push(`share ${d.device_id}`),
    unshare: async (id: string) => void calls.push(`unshare ${id}`),
    rekey: (from: string, to: string) => void calls.push(`rekey ${from} ${to}`),
    stop: async () => {},
  };
  const s = svc as unknown as Record<string, unknown>;
  s.bridge = bridge;
  s.home = { renamed, close: () => {}, schema: async () => null };
  (s.store as { share(id: string, c: boolean): void }).share("switch_garage", false);
  const snapshot = (list: HomeDevice[]) => (s.onSnapshot as (l: HomeDevice[]) => Promise<void>).call(svc, list);
  return { svc, calls, snapshot, store: s.store as { get(): { devices: Record<string, { key_id?: string }> } } };
}

describe("the bridge across homeCore's one-time move of its own devices", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps a shared device on the bridge while the renames can't be read, then follows them", async () => {
    vi.useFakeTimers();
    let fail = true;
    const { svc, calls, snapshot, store } = service(async () => {
      if (fail) throw new Error("homeCore answered 503");
      return [{ from: "switch_garage", to: "core.switch_garage" }];
    });
    await snapshot([lamp("core.switch_garage")]);
    // Not taken off: in the other app that would be a new device.
    expect(calls).toEqual([]);

    fail = false;
    await vi.advanceTimersByTimeAsync(RENAMES_RETRY_MS);
    expect(calls).toEqual(["rekey switch_garage core.switch_garage", "share core.switch_garage"]);
    expect(store.get().devices["core.switch_garage"]).toEqual({ key_id: "switch_garage" });
    await svc.stop();
  });

  it("takes a device homeCore no longer has off the bridge once the renames are known", async () => {
    const { calls, snapshot } = service(async () => []);
    await snapshot([]);
    expect(calls).toEqual(["unshare switch_garage"]);
  });
});
