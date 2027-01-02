// The bridge's parts on matter.js itself: made and set, never started, so
// nothing is announced on any network.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Endpoint, Environment, Logger, ServerNode } from "@matter/main";
import { AggregatorEndpoint } from "@matter/main/endpoints/aggregator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MatterBridge } from "../src/bridge/bridge.js";
import { partsFor, type HomeDevice } from "../src/bridge/model.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const warned: string[] = [];
let node: ServerNode;
let bridge: any;
beforeAll(async () => {
  Environment.default.vars.set("path.root", mkdtempSync(join(tmpdir(), "hc-matter-parts-")));
  Logger.level = "error";
  node = await ServerNode.create({ id: "parts-test" } as any);
  const aggregator = new Endpoint(AggregatorEndpoint, { id: "devices" });
  await node.add(aggregator);
  bridge = new MatterBridge("/nowhere", { passcode: 20202021, discriminator: 1 }, (_l, m) => warned.push(m), async () => {});
  bridge.aggregator = aggregator;
});
afterAll(() => node.close());

const door = (attributes: Record<string, unknown>, available = true): HomeDevice => ({ device_id: "zwave.9", name: "Front door", device_type: "lock", plugin_id: "plugin.zwave", available, attributes });
const share = (d: HomeDevice) => bridge.share(d, partsFor(d, "plugin.matter"));
const shown = () => bridge.shared.get("zwave.9").parts[0].endpoint.state;

describe("a lock on the bridge", () => {
  it("is never shown locked when homeCore does not know that it is", async () => {
    await share(door({ locked: null }));
    expect(shown().doorLock.lockState).toBeNull();
    await bridge.setState("zwave.9", { locked: true });
    expect(shown().doorLock.lockState).toBe(1);
    await bridge.setState("zwave.9", { locked: null });
    expect(shown().doorLock.lockState).toBeNull();
    expect(warned).toEqual([]);
  });

  it("follows what changed while homeCore's stream was away", async () => {
    await share(door({ locked: true }, false));
    expect(shown().bridgedDeviceBasicInformation.reachable).toBe(false);
    await share(door({ locked: true }, true));
    expect(shown().bridgedDeviceBasicInformation.reachable).toBe(true);
  });
});

describe("a door contact on the bridge", () => {
  const contact = (open: unknown): HomeDevice => ({ device_id: "zwave.10", name: "Back door", device_type: "contact_sensor", plugin_id: "plugin.zwave", available: true, attributes: { open } });
  const said = () => {
    const s = bridge.shared.get("zwave.10").parts[0].endpoint.state;
    return [s.bridgedDeviceBasicInformation.reachable, s.booleanState.stateValue];
  };

  it("does not read closed before homeCore knows", async () => {
    await share(contact(null));
    expect(said()[0]).toBe(false);
    await bridge.setState("zwave.10", { open: true });
    expect(said()).toEqual([true, false]);
    await bridge.setState("zwave.10", { open: null });
    expect(said()[0]).toBe(false);
    await bridge.setAvailable("zwave.10", true);
    expect(said()[0]).toBe(false);
    await bridge.setState("zwave.10", { open: false });
    expect(said()).toEqual([true, true]);
  });
});
