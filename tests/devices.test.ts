// The mapping, against what matter-server reported for the stand-in bridge
// (standin/standin.mjs, paired in the hc-matter-lab network): a real node
// dump, not a hand-written one.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { availableOf, buttonPatches, commandFor, devicesOf as devicesFor, devicesTouchedBy, stateOf, type Device, type NodeData } from "../src/devices.js";

const fixture = (): NodeData => JSON.parse(readFileSync(new URL("./fixtures/standin-node.json", import.meta.url), "utf8"));
// As the plugin builds them: the SDK's deviceId for plugin.matter.
const devicesOf = (n: NodeData) => devicesFor(n, (local) => `matter.${local}`);

const byName = (devices: Device[], name: string) => {
  const d = devices.find((x) => x.name === name);
  if (!d) throw new Error(`no device ${name} in ${devices.map((x) => x.name).join(", ")}`);
  return d;
};

describe("devices of a bridge", () => {
  const node = fixture();
  const devices = devicesOf(node);

  it("makes one device per bridged endpoint, and none for the root or the aggregator", () => {
    expect(devices.map((d) => d.endpoint)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });

  it("names devices by what they are, so pairing again brings back the same ids", () => {
    // The node's UniqueID and each bridged device's, hashed: not the node number.
    const ids = devices.map((d) => d.id);
    for (const id of ids) expect(id).toMatch(/^matter\.[0-9a-f]{12}_[0-9a-f]{8}$/);
    expect(new Set(ids).size).toBe(ids.length);
    const repaired = devicesOf({ ...fixture(), node_id: 7 }).map((d) => d.id);
    expect(repaired).toEqual(ids);
  });

  it("makes local ids homeCore accepts", () => {
    for (const d of devices) {
      const local = d.id.slice("matter.".length);
      // homeCore's local-id rule (the SDK's validLocalId).
      expect(local).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
    }
  });

  it("follows a bridged device the bridge has moved to another endpoint", () => {
    const n = fixture();
    // The lamp's bridged id now on endpoint 3, the plug's on 2.
    n.attributes["2/57/18"] = "plug";
    n.attributes["3/57/18"] = "light";
    const moved = devicesOf(n);
    expect(moved.find((d) => d.name === "Desk Lamp")!.id).toBe(byName(devices, "Kettle Plug").id);
  });

  it("names devices by their bridged name, and says which is which when two share one", () => {
    expect(devices.map((d) => d.name)).toEqual([
      "Desk Lamp", "Kettle Plug", "Front Door", "Hall Climate temperature", "Hall Climate humidity",
      "Sink Leak", "Office Presence", "Porch Light Level", "Back Door Lock", "Bedroom Blind",
      "Living Room Thermostat", "Ceiling Fan",
    ]);
  });

  it("gives each the homeCore type its Matter type means", () => {
    expect(Object.fromEntries(devices.map((d) => [d.name, d.kind]))).toMatchObject({
      "Desk Lamp": "light", "Kettle Plug": "switch", "Front Door": "contact_sensor",
      "Hall Climate temperature": "temperature_sensor", "Sink Leak": "water_sensor",
      "Back Door Lock": "lock", "Bedroom Blind": "cover", "Living Room Thermostat": "thermostat", "Ceiling Fan": "fan",
    });
  });

  it("declares a colour light's attributes in homeCore's names, with its real range", () => {
    const lamp = byName(devices, "Desk Lamp");
    expect(Object.keys(lamp.schema.attributes)).toEqual(expect.arrayContaining(["on", "brightness_pct", "color_temp", "color_xy"]));
    expect(lamp.schema.attributes.color_temp).toMatchObject({ unit: "K", min: 2000, max: 6536, writable: true });
    expect(lamp.schema.actions?.map((a) => a.id)).toEqual(["toggle", "identify"]);
  });

  it("reports state in homeCore's units", () => {
    const s = (name: string) => stateOf(node, byName(devices, name));
    expect(s("Desk Lamp")).toMatchObject({ on: false, brightness_pct: 0, color_temp: 2703 });
    expect(s("Front Door")).toMatchObject({ open: false, battery_pct: 80, battery_low: false });
    expect(s("Hall Climate temperature")).toMatchObject({ temperature: 21.5 });
    expect(s("Hall Climate humidity")).toMatchObject({ humidity: 42 });
    expect(s("Sink Leak")).toMatchObject({ water_detected: false });
    expect(s("Office Presence")).toMatchObject({ occupied: false });
    expect(s("Porch Light Level")).toMatchObject({ illuminance: 1000 });
    expect(s("Back Door Lock")).toMatchObject({ locked: true, jammed: false });
    expect(s("Bedroom Blind")).toMatchObject({ position: 50 });
    expect(s("Living Room Thermostat")).toMatchObject({ temperature: 20, heat_setpoint: 20, cool_setpoint: 26, hvac_mode: "heat" });
    expect(s("Ceiling Fan")).toMatchObject({ on: false, speed_pct: 0 });
  });

  it("says where a device comes from, out of the way", () => {
    const s = stateOf(node, byName(devices, "Desk Lamp"));
    expect(s).toMatchObject({ vendor: "homeCore stand-in", product: "Desk Lamp", matter_device_type: "Extended Color Light" });
    expect(byName(devices, "Desk Lamp").schema.attributes.vendor.category).toBe("diagnostic");
  });

  it("lists clusters it does not map, instead of dropping them silently", () => {
    // The stand-in's plug has nothing unmapped; give it one.
    const n = fixture();
    (n.attributes["3/29/1"] as number[]).push(0x0408);
    const plug = byName(devicesOf(n), "Kettle Plug");
    expect(stateOf(n, plug).matter_unmapped_clusters).toBe("0x0408");
  });

  it("is offline when the node is, or when the bridge says the device is unreachable", () => {
    const lamp = byName(devices, "Desk Lamp");
    expect(availableOf(node, lamp)).toBe(true);
    expect(availableOf({ ...node, available: false }, lamp)).toBe(false);
    const n = fixture();
    n.attributes["2/57/17"] = false;
    expect(availableOf(n, lamp)).toBe(false);
  });

  it("finds the devices an attribute change touches", () => {
    expect(devicesTouchedBy(node, devices, "2/6/0").map((d) => d.name)).toEqual(["Desk Lamp"]);
    expect(devicesTouchedBy(node, devices, "4/47/12").map((d) => d.name)).toEqual(["Front Door"]);
  });
});

describe("commands", () => {
  const node = fixture();
  const devices = devicesOf(node);
  const plan = (name: string, payload: Record<string, unknown>) => commandFor(node, byName(devices, name), payload);

  it("turns a light on with Matter's On, which restores its level", () => {
    expect(plan("Desk Lamp", { on: true }).ops).toEqual([{ op: "command", endpoint: 2, cluster: 6, command: "on" }]);
  });

  it("sets brightness with MoveToLevelWithOnOff, and 0 % as off", () => {
    expect(plan("Desk Lamp", { brightness_pct: 100, transition_ms: 500 }).ops).toEqual([
      { op: "command", endpoint: 2, cluster: 8, command: "moveToLevelWithOnOff", payload: { level: 254, transitionTime: 5, optionsMask: 0, optionsOverride: 0 } },
    ]);
    expect(plan("Desk Lamp", { brightness_pct: 0 }).ops).toEqual([{ op: "command", endpoint: 2, cluster: 6, command: "off" }]);
  });

  it("turns off and keeps the brightness asked with it for next time, rather than dropping it", () => {
    expect(plan("Desk Lamp", { on: false, brightness_pct: 50 }).ops).toEqual([
      { op: "command", endpoint: 2, cluster: 6, command: "off" },
      { op: "command", endpoint: 2, cluster: 8, command: "moveToLevel", payload: { level: 127, transitionTime: 0, optionsMask: 1, optionsOverride: 1 } },
    ]);
  });

  it("changes colour first, even while off, then the level", () => {
    const ops = plan("Desk Lamp", { on: true, color_temp: 4000 }).ops;
    expect(ops.map((o) => (o.op === "command" ? o.command : o.op))).toEqual(["moveToColorTemperature", "on"]);
    expect(ops[0]).toMatchObject({ payload: { colorTemperatureMireds: 250, optionsMask: 1, optionsOverride: 1 } });
  });

  it("takes an sRGB colour as xy", () => {
    const ops = plan("Desk Lamp", { color_rgb: { r: 255, g: 0, b: 0 } }).ops;
    expect(ops[0]).toMatchObject({ command: "moveToColor", payload: { colorX: 41950 } }); // x 0.6401, sRGB red
  });

  it("locks with a timed request", () => {
    expect(plan("Back Door Lock", { locked: false }).ops).toEqual([
      { op: "command", endpoint: 10, cluster: 257, command: "unlockDoor", payload: {}, timedMs: 10000 },
    ]);
  });

  it("moves a cover in homeCore's direction", () => {
    expect(plan("Bedroom Blind", { position: 100 }).ops).toEqual([
      { op: "command", endpoint: 11, cluster: 258, command: "goToLiftPercentage", payload: { liftPercent100thsValue: 0 } },
    ]);
    expect(plan("Bedroom Blind", { action: "stop" }).ops[0]).toMatchObject({ command: "stopMotion" });
  });

  it("writes a thermostat's setpoints and mode", () => {
    expect(plan("Living Room Thermostat", { heat_setpoint: 21.5, hvac_mode: "auto" }).ops).toEqual([
      { op: "write", endpoint: 12, cluster: 513, attribute: 28, value: 1 },
      { op: "write", endpoint: 12, cluster: 513, attribute: 18, value: 2150 },
    ]);
    expect(plan("Living Room Thermostat", { hvac_mode: "sauna" }).error).toMatch(/unknown hvac_mode/);
  });

  it("sets a fan's speed, and off", () => {
    expect(plan("Ceiling Fan", { speed_pct: 40 }).ops).toEqual([{ op: "write", endpoint: 13, cluster: 514, attribute: 2, value: 40 }]);
    expect(plan("Ceiling Fan", { on: false }).ops).toEqual([{ op: "write", endpoint: 13, cluster: 514, attribute: 0, value: 0 }]);
  });

  it("identifies, and refuses what a device cannot do", () => {
    expect(plan("Sink Leak", { action: "identify", duration_secs: 5 }).ops).toEqual([
      { op: "command", endpoint: 7, cluster: 3, command: "identify", payload: { identifyTime: 5 } },
    ]);
    expect(plan("Sink Leak", { water_detected: true }).error).toMatch(/cannot be set: water_detected/);
    expect(plan("Sink Leak", { action: "explode" }).error).toMatch(/no action explode/);
  });

  it("says which keys it left out: a plug takes no brightness, though lights share its trait", () => {
    expect(plan("Kettle Plug", { on: true, brightness_pct: 50 })).toMatchObject({ ignored: ["brightness_pct"], ops: [{ command: "on" }] });
    expect(plan("Kettle Plug", { brightness_pct: 50 }).error).toMatch(/cannot be set: brightness_pct/);
    expect(plan("Desk Lamp", { on: true, brightness_pct: 50, transition_ms: 100 }).ignored).toEqual([]);
  });

  it("ignores the command's metadata", () => {
    expect(plan("Kettle Plug", { on: false, _hc: { command: { source: "x" } } })).toEqual({
      ops: [{ op: "command", endpoint: 3, cluster: 6, command: "off" }], ignored: [],
    });
  });
});

describe("a plain node", () => {
  it("is one device, named by the node, with a battery on its root", () => {
    const node: NodeData = {
      node_id: 9007199254740993n,
      available: true,
      is_bridge: false,
      attributes: {
        "0/29/0": [{ "0": 22, "1": 1 }],
        "0/29/1": [29, 40, 47],
        "0/29/3": [1],
        "0/40/1": "Acme",
        "0/40/3": "Acme Door Sensor",
        "0/47/65532": 2,
        "0/47/12": 200,
        "0/47/14": 1,
        "1/29/0": [{ "0": 21, "1": 1 }],
        "1/29/1": [29, 69],
        "1/69/0": false,
      },
    };
    const [d, ...rest] = devicesOf(node);
    expect(rest).toEqual([]);
    // No UniqueID (optional before Matter 1.2): the node number it is.
    expect(d).toMatchObject({ id: "matter.n9007199254740993_1", name: "Acme Door Sensor", kind: "contact_sensor" });
    const withUid = devicesOf({ ...node, attributes: { ...node.attributes, "0/40/18": "acme-0001" } })[0];
    expect(withUid.id).toMatch(/^matter\.[0-9a-f]{12}_1$/);
    expect(stateOf(node, d)).toMatchObject({ open: true, battery_pct: 100, battery_low: true, vendor: "Acme" });
    expect(devicesTouchedBy(node, [d], "0/47/12")).toEqual([d]);
  });

  it("reports a hue and saturation light's colour as the xy it declares", () => {
    const node: NodeData = {
      node_id: 8, available: true, is_bridge: false,
      attributes: {
        "0/40/3": "Strip",
        "1/29/0": [{ "0": 0x010d, "1": 1 }],
        "1/29/1": [29, 6, 8, 768],
        "1/6/0": true,
        "1/8/0": 254,
        "1/768/65532": 1,
        "1/768/8": 0,
        "1/768/0": 0,
        "1/768/1": 254,
      },
    };
    const [d] = devicesOf(node);
    expect(d.schema.attributes.color_xy).toMatchObject({ writable: true });
    const xy = stateOf(node, d).color_xy as { x: number; y: number };
    expect(xy.x).toBeCloseTo(0.64, 2);
    expect(xy.y).toBeCloseTo(0.33, 2);
    // In colour temperature mode it has no xy to report.
    expect(stateOf({ ...node, attributes: { ...node.attributes, "1/768/8": 2 } }, d).color_xy).toBeNull();
  });

  it("offers the thermostat modes it can be in, and refuses those its features rule out", () => {
    const ac = (types: number[], clusters: number[], mode: number): NodeData => ({
      node_id: 9, available: true, is_bridge: false,
      attributes: {
        "0/40/3": "AC",
        "1/29/0": types.map((t) => ({ "0": t, "1": 1 })),
        "1/29/1": [29, 513, ...clusters],
        "1/513/65532": 2,
        "1/513/28": mode,
        "1/513/17": 2400,
      },
    });
    const options = (n: NodeData) => devicesOf(n)[0].schema.attributes.hvac_mode.options!.map((o) => o.value);
    // A cooling-only room air conditioner with a fan.
    expect(options(ac([0x0072, 0x0301], [514], 3))).toEqual(["off", "cool", "fan_only", "dry"]);
    // A plain thermostat with a fan, in a mode Matter has but it doesn't list.
    expect(options(ac([0x0301], [514], 8))).toEqual(["off", "cool", "fan_only", "dry"]);
    expect(options(ac([0x0301], [], 3))).toEqual(["off", "cool"]);
    const n = ac([0x0301], [], 3);
    expect(commandFor(n, devicesOf(n)[0], { hvac_mode: "heat" }).error).toMatch(/no heat mode/);
    expect(commandFor(n, devicesOf(n)[0], { hvac_mode: "auto" }).error).toMatch(/no auto mode/);
    expect(commandFor(n, devicesOf(n)[0], { hvac_mode: "fan_only" }).ops).toHaveLength(1);
  });

  it("keeps an endpoint of a type it does not know, as a generic device", () => {
    const node: NodeData = {
      node_id: 7, available: true, is_bridge: false,
      attributes: {
        "0/40/3": "Speaker",
        "1/29/0": [{ "0": 0x0022, "1": 1 }],
        "1/29/1": [29, 6, 8],
        "1/6/0": true,
      },
    };
    const [d] = devicesOf(node);
    expect(d).toMatchObject({ kind: "matter", matterType: "Matter device type 0x0022" });
    expect(stateOf(node, d)).toMatchObject({ on: true });
    expect(d.schema.attributes.brightness_pct).toBeUndefined();
  });
});

describe("refinements", () => {
  it("reads CO₂ in the sensor's own unit", async () => {
    const { co2Ppm } = await import("../src/devices.js");
    expect(co2Ppm(612, 0)).toBe(612);
    expect(co2Ppm(612000, 1)).toBe(612);
    expect(co2Ppm(612, undefined)).toBe(612);
    expect(co2Ppm(1.2, 3)).toBeNull();
  });

  it("refuses a command the device has nothing to do with, rather than doing nothing", () => {
    const node = fixture();
    const plug = byName(devicesOf(node), "Kettle Plug");
    expect(commandFor(node, plug, { brightness_pct: 50 }).error).toMatch(/cannot be set: brightness_pct/);
    expect(commandFor(node, plug, { transition_ms: 500 }).error).toBeUndefined();
  });

  it("does not count homeCore's own keys as something to set", () => {
    const node = fixture();
    const plug = byName(devicesOf(node), "Kettle Plug");
    const plan = commandFor(node, plug, { on: true, _hc: { command_id: "c-1" }, correlation_id: "r-1" });
    expect(plan.error).toBeUndefined();
    expect(plan.ignored).toEqual([]);
    expect(plan.ops).toHaveLength(1);
  });
});

describe("remotes", () => {
  const sw = (ep: number, features = 0b11110) => ({
    [`${ep}/29/0`]: [{ "0": 0x000f, "1": 1 }], [`${ep}/29/1`]: [29, 59], [`${ep}/59/65532`]: features, [`${ep}/59/1`]: 0,
  });
  const node: NodeData = {
    node_id: 5, available: true, is_bridge: false,
    attributes: { "0/40/3": "Hue dimmer", "0/40/18": "dimmer-1", "0/29/3": [1, 2, 3], ...sw(1), ...sw(2), ...sw(3) },
  };

  it("are one device with its buttons, numbered in endpoint order", () => {
    const [d, ...rest] = devicesOf(node);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ name: "Hue dimmer", kind: "remote", buttons: [1, 2, 3] });
    expect(Object.keys(d.schema.attributes)).toEqual(expect.arrayContaining(["button_1", "button_2", "button_3", "pushed", "held", "released", "double_tapped", "last_button"]));
    expect(d.schema.attributes.button_2.options?.map((o) => o.value)).toEqual(["press", "hold", "release"]);
  });

  it("turn presses into what homeCore's remotes say, set then cleared", () => {
    const [d] = devicesOf(node);
    expect(buttonPatches(d, 2, 1, { newPosition: 1 })).toEqual([{ button_2: "press", pushed: 2, last_button: 2, _hc: { momentary: ["last_button"] } }, { pushed: null }]);
    expect(buttonPatches(d, 2, 2, { "0": 1 })).toEqual([{ button_2: "hold", held: 2 }, { held: null }]);
    expect(buttonPatches(d, 2, 4, {})).toEqual([{ button_2: "release", released: 2 }, { released: null }]);
    expect(buttonPatches(d, 3, 6, { totalNumberOfPressesCounted: 2 })).toEqual([{ double_tapped: 3 }, { double_tapped: null }]);
    expect(buttonPatches(d, 3, 6, { "1": 1 })).toEqual([]);
    expect(buttonPatches(d, 9, 1, {})).toEqual([]);
  });

  it("clear a button that never says it was let go, as no change, so its next press is one", () => {
    // MomentarySwitch alone; and the same with a release.
    const only = (features: number) => devicesOf({ ...node, attributes: { "0/40/3": "Bell", "0/40/18": "bell-1", ...sw(1, features) } })[0]!;
    const pressed = { button_1: "press", pushed: 1, last_button: 1, _hc: { momentary: ["last_button"] } };
    expect(buttonPatches(only(0b10), 1, 1, {})).toEqual([pressed, { pushed: null, button_1: null, _hc: { known: ["button_1"] } }]);
    expect(buttonPatches(only(0b110), 1, 1, {})).toEqual([pressed, { pushed: null }]);
  });

  it("behind a bridge are one remote per bridged device", () => {
    const bridged = (ep: number, label: string) => ({ [`${ep}/57/5`]: label, [`${ep}/57/17`]: true, [`${ep}/57/18`]: label, [`${ep}/29/1`]: [29, 59, 57] });
    const b: NodeData = {
      node_id: 6, available: true, is_bridge: true,
      attributes: {
        "0/40/18": "bridge-1", "1/29/0": [{ "0": 14, "1": 1 }],
        ...sw(2), ...bridged(2, "Kitchen remote"), ...sw(3), ...bridged(3, "Hall remote"),
      },
      endpoint_parents: { "1": 0, "2": 1, "3": 1 },
    };
    expect(devicesOf(b).map((d) => [d.name, d.buttons])).toEqual([["Kitchen remote", [2]], ["Hall remote", [3]]]);
  });

  it("report a latching switch's position as its state", () => {
    const n: NodeData = { node_id: 7, available: true, is_bridge: false, attributes: { "0/40/3": "Rocker", ...sw(1, 1), "1/59/1": 2 } };
    const [d] = devicesOf(n);
    expect(stateOf(n, d)).toMatchObject({ button_1: 2 });
    expect(buttonPatches(d, 1, 0, { newPosition: 1 })).toEqual([{ button_1: 1, last_button: 1, _hc: { momentary: ["last_button"] } }]);
  });

  it("follow a latching switch's position on any of its buttons, not only the first", () => {
    const n: NodeData = { node_id: 7, available: true, is_bridge: false, attributes: { "0/40/3": "Rocker", "0/40/18": "rocker-1", ...sw(1, 1), ...sw(2, 1) } };
    const [d] = devicesOf(n);
    expect(d.buttons).toEqual([1, 2]);
    expect(devicesTouchedBy(n, [d], "2/59/1")).toEqual([d]);
  });
});

describe("smoke and CO alarms, and air quality", () => {
  const alarm = (extra: Record<string, unknown>): NodeData => ({
    node_id: 8, available: true, is_bridge: false,
    attributes: {
      "0/40/3": "Hall alarm",
      "1/29/0": [{ "0": 0x0076, "1": 1 }], "1/29/1": [29, 92], "1/92/65532": 3,
      "1/92/1": 0, "1/92/2": 0, "1/92/3": 0, "1/92/4": 0, "1/92/5": false, "1/92/6": false, "1/92/7": 0,
      ...extra,
    },
  });

  it("report smoke and CO in homeCore's names, which raise its critical alerts", () => {
    const n = alarm({ "1/92/1": 2, "1/92/2": 1 });
    const [d] = devicesOf(n);
    expect(d.kind).toBe("smoke_alarm");
    expect(stateOf(n, d)).toMatchObject({ smoke: true, smoke_level: "critical", co_detected: true, co_level: "warning", battery_low: false });
    expect(stateOf(alarm({}), d)).toMatchObject({ smoke: false, co_detected: false });
    expect(commandFor(n, d, { action: "self_test" }).ops).toEqual([{ op: "command", endpoint: 1, cluster: 92, command: "selfTestRequest" }]);
  });

  it("only say what the alarm has: a smoke-only alarm has no CO", () => {
    const n = alarm({ "1/92/65532": 1 });
    const [d] = devicesOf(n);
    expect(d.schema.attributes.co_detected).toBeUndefined();
    expect(stateOf(n, d)).not.toHaveProperty("co_detected");
  });

  it("read air quality and particulates in µg/m³, whatever unit the sensor uses", async () => {
    const { particulateUgm3 } = await import("../src/devices.js");
    const n: NodeData = {
      node_id: 9, available: true, is_bridge: false,
      attributes: {
        "0/40/3": "Air monitor", "1/29/0": [{ "0": 0x002c, "1": 1 }], "1/29/1": [29, 91, 1066],
        "1/91/0": 3, "1/1066/0": 0.012, "1/1066/8": 3,
      },
    };
    const [d] = devicesOf(n);
    expect(stateOf(n, d)).toMatchObject({ air_quality: "moderate", pm25_ugm3: 12 });
    expect(particulateUgm3(12, 4)).toBe(12);
    expect(particulateUgm3(12000, 5)).toBe(12);
    expect(particulateUgm3(5, 0)).toBeNull();
  });
});

describe("a lock with a door sensor", () => {
  const lock = (doorState: number): NodeData => ({
    node_id: 12, available: true, is_bridge: false,
    attributes: { "0/40/3": "Back door", "1/29/0": [{ "0": 0x000a, "1": 1 }], "1/29/1": [29, 257], "1/257/65532": 1 << 5, "1/257/0": 1, "1/257/3": doorState },
  });

  it("reads a door forced open as open", () => {
    const [d] = devicesOf(lock(3));
    expect(stateOf(lock(0), d)).toMatchObject({ open: true });
    expect(stateOf(lock(1), d)).toMatchObject({ open: false });
    expect(stateOf(lock(3), d)).toMatchObject({ open: true });
    expect(stateOf(lock(5), d)).toMatchObject({ open: true });
  });
});

describe("mounted controls", () => {
  const mounted = (type: number): NodeData => ({
    node_id: 11, available: true, is_bridge: false,
    attributes: { "0/40/3": "Wall control", "1/29/0": [{ "0": type, "1": 1 }], "1/29/1": [29, 6, 8], "1/6/0": true, "1/8/0": 127 },
  });

  it("knows Mounted On/Off Control (0x010F) as a switch and Mounted Dimmable Load Control (0x0110) as a dimmer", () => {
    const [onOff] = devicesOf(mounted(0x010f));
    expect(onOff).toMatchObject({ kind: "switch", matterType: "Mounted On/Off Control" });
    const [dimmer] = devicesOf(mounted(0x0110));
    expect(dimmer).toMatchObject({ kind: "light", matterType: "Mounted Dimmable Load Control" });
    expect(stateOf(mounted(0x0110), dimmer)).toMatchObject({ on: true, brightness_pct: 50 });
  });
});
