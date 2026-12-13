import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clusterState, colorCommand, commandFrom, needsSecurityConfirm, partKey, partsFor, whyRefused, type HomeDevice } from "../src/bridge/model.js";
import { candidates } from "../src/bridge/service.js";
import { BridgeStore, newPasscode } from "../src/bridge/store.js";

const dev = (device_type: string, attributes: Record<string, unknown>, extra: Partial<HomeDevice> = {}): HomeDevice => ({
  device_id: `${device_type}.1`, name: `My ${device_type}`, device_type, plugin_id: "plugin.hue", available: true, attributes, ...extra,
});

describe("what a homeCore device can be", () => {
  it("picks the light Matter has for what it can do", () => {
    expect(partsFor(dev("light", { on: true }), "plugin.matter")).toEqual([{ key: "hc_light_1", kind: "on_off_light" }]);
    expect(partsFor(dev("light", { on: true, brightness_pct: 40 }), "plugin.matter")).toMatchObject([{ kind: "dimmable_light" }]);
    expect(partsFor(dev("light", { on: true, brightness_pct: 40, color_temp: 2700 }), "plugin.matter")).toMatchObject([{ kind: "color_temperature_light" }]);
    expect(partsFor(dev("light", { on: true, color_xy: { x: 0.3, y: 0.3 } }), "plugin.matter")).toMatchObject([{ kind: "extended_color_light" }]);
  });

  it("makes a climate sensor two parts, and refuses what it can't show", () => {
    expect(partsFor(dev("temperature_sensor", { temperature: 21, humidity: 40 }), "x")).toEqual([
      { key: "hc_temperature_sensor_1", kind: "temperature_sensor" },
      { key: "hc_temperature_sensor_1_rh", kind: "humidity_sensor" },
    ]);
    expect(partsFor(dev("media_player", { state: "playing" }), "x")).toEqual({ reason: "Matter has no media player this bridge can show yet." });
  });

  it("never offers a device that came from Matter", () => {
    expect(partsFor(dev("light", { on: true }, { plugin_id: "plugin.matter" }), "plugin.matter")).toHaveProperty("reason");
  });

  it("keeps endpoint ids to what matter.js accepts", () => {
    expect(partKey("Hue.Light/Kitchen #2")).toBe("hc_hue_light_kitchen_2");
  });

  it("gives a climate sensor with a long id two parts with different keys", () => {
    // 60 characters as a key already: the humidity part's suffix was cut off,
    // and two endpoints with one id can't both be on the bridge.
    const id = "hue.001788fffe6841b3_019f9c7b-e17d-4bf0-86c6-30610690fd62";
    const parts = partsFor({ ...dev("sensor", { temperature: 21, humidity: 40 }), device_id: id }, "x") as { key: string }[];
    expect(parts).toHaveLength(2);
    expect(parts[0].key).toBe(partKey(id));
    expect(parts[1].key).not.toBe(parts[0].key);
    expect(parts[1].key.length).toBeLessThanOrEqual(60);
    expect(parts[1].key.endsWith("_rh")).toBe(true);
  });
});

describe("what needs the security warning", () => {
  it("locks, garage and gate covers, and what someone marked as security that can be commanded", () => {
    expect(needsSecurityConfirm(dev("lock", { locked: true }))).toBe(true);
    expect(needsSecurityConfirm(dev("cover", { position: 0 }, { ui_hint: "garage" }))).toBe(true);
    expect(needsSecurityConfirm(dev("cover", { position: 0 }))).toBe(false);
    expect(needsSecurityConfirm(dev("switch", { on: true }, { security: true }))).toBe(true);
    expect(needsSecurityConfirm(dev("lock", { locked: true }, { security: false }))).toBe(false);
  });
  it("not a sensor, which only reports", () => {
    expect(needsSecurityConfirm(dev("contact_sensor", { open: false }, { security: true }))).toBe(false);
  });
});

describe("homeCore state into Matter", () => {
  const p = (kind: string, extra = {}) => ({ key: "k", kind, ...extra }) as never;
  it("converts each kind at both ends of its scale", () => {
    expect(clusterState(p("dimmable_light"), { on: true, brightness_pct: 100 })).toEqual({ onOff: { onOff: true }, levelControl: { currentLevel: 254 } });
    expect(clusterState(p("dimmable_light"), { on: true, brightness_pct: 1 }).levelControl).toEqual({ currentLevel: 3 });
    expect(clusterState(p("door_lock"), { locked: false })).toEqual({ doorLock: { lockState: 2 } });
    expect(clusterState(p("window_covering", { positioned: true }), { position: 100 })).toEqual({
      windowCovering: { currentPositionLiftPercent100ths: 0, targetPositionLiftPercent100ths: 0 } });
    expect(clusterState(p("contact_sensor"), { open: true })).toEqual({ booleanState: { stateValue: false } });
    expect(clusterState(p("temperature_sensor"), { temperature: -12.5 })).toEqual({ temperatureMeasurement: { measuredValue: -1250 } });
    expect(clusterState(p("light_sensor"), { illuminance: 1000 })).toEqual({ illuminanceMeasurement: { measuredValue: 30001 } });
    expect(clusterState(p("occupancy_sensor"), { motion: true })).toEqual({ occupancySensing: { occupancy: { occupied: true } } });
  });
  it("leaves what the device doesn't report alone", () => {
    expect(clusterState(p("extended_color_light"), { on: false })).toEqual({ onOff: { onOff: false } });
  });
});

describe("another app's change into a homeCore command", () => {
  const light = { key: "k", kind: "extended_color_light" } as const;
  it("sends what changed, in homeCore's names", () => {
    expect(commandFrom(light, { cluster: "onOff", attribute: "onOff", value: true }, { on: false })).toEqual({ on: true });
    expect(commandFrom(light, { cluster: "levelControl", attribute: "currentLevel", value: 127 }, { on: true, brightness_pct: 10 })).toEqual({ brightness_pct: 50 });
    expect(commandFrom(light, { cluster: "colorControl", attribute: "colorTemperatureMireds", value: 250 }, { color_temp: 2700 })).toEqual({ color_temp: 4000 });
    expect(colorCommand(41950, 21627, { color_xy: { x: 0.3, y: 0.3 } })).toEqual({ color_xy: { x: 0.6401, y: 0.33 } });
  });
  it("sends nothing for homeCore's own change reflected back", () => {
    expect(commandFrom(light, { cluster: "onOff", attribute: "onOff", value: true }, { on: true })).toBeNull();
    expect(commandFrom(light, { cluster: "levelControl", attribute: "currentLevel", value: 127 }, { on: true, brightness_pct: 50 })).toBeNull();
    expect(colorCommand(41950, 21627, { color_xy: { x: 0.6401, y: 0.33 } })).toBeNull();
  });
  it("locks and moves covers in homeCore's direction", () => {
    expect(commandFrom({ key: "k", kind: "door_lock" }, { cluster: "doorLock", attribute: "lockState", value: 2 }, { locked: true })).toEqual({ locked: false });
    expect(commandFrom({ key: "k", kind: "window_covering", positioned: true },
      { cluster: "windowCovering", attribute: "targetPositionLiftPercent100ths", value: 2500 }, { position: 0 })).toEqual({ position: 75 });
    expect(commandFrom({ key: "k", kind: "window_covering", positioned: false },
      { cluster: "windowCovering", attribute: "targetPositionLiftPercent100ths", value: 10000 }, {})).toEqual({ action: "close" });
  });
});

describe("the page's list", () => {
  it("says what each can be, why not, and which need the warning", () => {
    const list = candidates([
      dev("lock", { locked: true }, { device_id: "b", name: "Back door" }),
      dev("media_player", {}, { device_id: "a", name: "Amp" }),
    ], new Set(["b"]), "plugin.matter");
    expect(list.map((c) => [c.name, c.can_share, c.shared, c.needs_confirm, c.shows_as])).toEqual([
      ["Amp", false, false, false, null],
      ["Back door", true, true, true, "lock"],
    ]);
  });
});

describe("the bridge's own choices", () => {
  it("keeps a valid code across starts, only to itself, and a new one after a reset", () => {
    const dir = mkdtempSync(join(tmpdir(), "hcm-"));
    const path = join(dir, "data", "bridge.json");
    const a = new BridgeStore(path);
    const code = a.get().passcode;
    expect(code).toBeGreaterThan(0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    a.share("x", false);
    const b = new BridgeStore(path);
    expect(b.get().passcode).toBe(code);
    expect(Object.keys(b.get().devices)).toEqual(["x"]);
    b.reset();
    expect(b.get().passcode).not.toBe(code);
    expect(JSON.parse(readFileSync(path, "utf8")).devices).toEqual({ x: {} });
  });
  it("keeps the part keys a device was first shared under, across starts", () => {
    const dir = mkdtempSync(join(tmpdir(), "hcm-"));
    const path = join(dir, "bridge.json");
    // As a 0.3.x bridge left it: moved to its new id, keys from the old one.
    writeFileSync(path, JSON.stringify({ enabled: true, passcode: 20202021, discriminator: 3840, devices: { "hue.lamp": { security_confirmed: true, key_id: "hue_lamp" } } }));
    const store = new BridgeStore(path);
    expect(store.get().devices).toEqual({ "hue.lamp": { security_confirmed: true, key_id: "hue_lamp" } });
    // Sharing it again (confirming security) keeps where its keys came from.
    store.share("hue.lamp", false);
    expect(new BridgeStore(path).get().devices["hue.lamp"]).toEqual({ key_id: "hue_lamp" });
    const lamp = dev("light", { on: true }, { device_id: "hue.lamp" });
    expect(partsFor(lamp, "plugin.matter", "hue_lamp")).toEqual(partsFor({ ...lamp, device_id: "hue_lamp" }, "plugin.matter"));
  });

  // TRANSITION(core-ids): goes with core's renames of its own devices.
  it("keeps a renamed core device shared, with the part keys the other app knows", () => {
    const dir = mkdtempSync(join(tmpdir(), "hcm-"));
    const store = new BridgeStore(join(dir, "bridge.json"));
    store.share("switch_garage", true);
    expect(store.rename("switch_garage", "core.switch_garage")).toBe(true);
    expect(store.get().devices).toEqual({ "core.switch_garage": { security_confirmed: true, key_id: "switch_garage" } });
    // Said twice (the event, then the list at the next start): once is enough.
    expect(store.rename("switch_garage", "core.switch_garage")).toBe(false);
    const sw = dev("switch", { on: true }, { device_id: "core.switch_garage" });
    expect(partsFor(sw, "plugin.matter", "switch_garage")).toEqual(partsFor({ ...sw, device_id: "switch_garage" }, "plugin.matter"));
  });

  it("never picks a passcode Matter forbids", () => {
    const seq = [12345678, 11111111, 4242];
    expect(newPasscode(() => seq.shift()!)).toBe(4242);
  });
});

describe("what matter.js needs", () => {
  it("keeps each part's UniqueID within Matter's 32 characters, and different", async () => {
    const { uniqueIdFor } = await import("../src/bridge/bridge.js");
    const a = uniqueIdFor("hc_ecowitt_indoor");
    const b = uniqueIdFor("hc_ecowitt_indoor_rh");
    expect(a).toHaveLength(32);
    expect(b).toHaveLength(32);
    expect(a).not.toBe(b);
  });

  it("says why matter.js refused, not only that it did", async () => {
    const { describe: say } = await import("../src/bridge/service.js");
    const inner = new Error("Matter requires you to set this attribute");
    const outer = Object.assign(new AggregateError([new Error("initializing colorControl", { cause: inner })], "Behaviors have errors"));
    expect(say(outer)).toBe("Behaviors have errors (initializing colorControl (Matter requires you to set this attribute))");
  });
});

describe("thermostats", () => {
  const mysa = dev("thermostat", { heat_setpoint: 26.1, hvac_mode: "heat", temperature: 22.44 }, {
    schema: { attributes: { heat_setpoint: { writable: true, min: 5, max: 30 }, hvac_mode: { writable: true, options: [{ value: "off" }, { value: "heat" }] } } },
  });
  const nuheat = dev("thermostat", { setpoint: 12.67, hvac_mode: "heat", hvac_action: "idle", temperature: 23.17 }, {
    schema: { attributes: { setpoint: { writable: true, min: 5, max: 30 }, hvac_mode: { writable: false, options: ["heat"] } } },
  });
  const dual = dev("thermostat", { heat_setpoint: 20, cool_setpoint: 26, hvac_mode: "auto", temperature: 21 }, {
    schema: { attributes: { heat_setpoint: { writable: true }, cool_setpoint: { writable: true }, hvac_mode: { writable: true, options: ["off", "heat", "cool", "auto", "eco"] } } },
  });
  const part = (d: HomeDevice) => (partsFor(d, "plugin.matter") as never[])[0] as never;

  it("has what the device has: heating, cooling, its limits, and the modes it takes", () => {
    expect(part(mysa)).toMatchObject({ heat: "heat_setpoint", cool: null, heatLimits: [5, 30], modes: ["off", "heat"], modeWritable: true });
    expect(part(nuheat)).toMatchObject({ heat: "setpoint", modes: ["heat"], modeWritable: false });
    expect(part(dual)).toMatchObject({ heat: "heat_setpoint", cool: "cool_setpoint", modes: ["off", "heat", "cool", "auto"] });
    expect(partsFor(dev("thermostat", { temperature: 20 }), "x")).toEqual({ reason: "It has no setpoint." });
  });

  it("keeps an auto thermostat's setpoints 2 °C apart, in Matter's tenths, with limits that allow it", async () => {
    const { thermostatConfig } = await import("../src/bridge/bridge.js");
    const { features, state } = thermostatConfig(part(dual));
    expect(features).toEqual(["Heating", "Cooling", "AutoMode"]);
    // matter.js reads MinSetpointDeadBand in 0.1 °C: 20 is 2 °C, 2 was 0.2 °C.
    expect(state.minSetpointDeadBand).toBe(20);
    expect(thermostatConfig(part(mysa)).state).not.toHaveProperty("minSetpointDeadBand");
    // A device whose two ranges are the same is narrowed so the ends are 2 °C apart.
    const same = dev("thermostat", { heat_setpoint: 20, cool_setpoint: 24, hvac_mode: "auto" }, {
      schema: { attributes: { heat_setpoint: { min: 5, max: 35 }, cool_setpoint: { min: 5, max: 35 }, hvac_mode: { options: ["heat", "cool", "auto"] } } },
    });
    expect(part(same)).toMatchObject({ heatLimits: [5, 33], coolLimits: [7, 35] });
  });

  it("shows temperatures and setpoints in hundredths, within the device's limits", () => {
    expect(clusterState(part(mysa), mysa.attributes)).toEqual({ thermostat: { localTemperature: 2244, occupiedHeatingSetpoint: 2610, systemMode: 4 } });
    expect(clusterState(part(nuheat), { ...nuheat.attributes, setpoint: 40 }).thermostat).toMatchObject({ occupiedHeatingSetpoint: 3000 });
    expect(clusterState(part(dual), { hvac_action: "cooling" }).thermostat).toEqual({ thermostatRunningState: { heat: false, cool: true, fan: false } });
  });

  it("leaves out a mode Matter would refuse, so the setpoints still show", () => {
    // Mysa heats only: cool would fail the whole thermostat set in matter.js.
    expect(clusterState(part(mysa), { ...mysa.attributes, hvac_mode: "cool" })).toEqual({ thermostat: { localTemperature: 2244, occupiedHeatingSetpoint: 2610 } });
    // Both, but no auto mode declared: no AutoMode feature, so no auto.
    const noAuto = dev("thermostat", { heat_setpoint: 20, cool_setpoint: 26, hvac_mode: "auto" }, {
      schema: { attributes: { hvac_mode: { writable: true, options: ["off", "heat", "cool"] } } },
    });
    expect(clusterState(part(noAuto), noAuto.attributes).thermostat).not.toHaveProperty("systemMode");
    expect(clusterState(part(dual), { hvac_mode: "auto" }).thermostat).toEqual({ systemMode: 1 });
    expect(clusterState(part(mysa), { hvac_mode: "fan_only" }).thermostat).toEqual({ systemMode: 7 });
  });

  it("says why it refuses a change, and not for one homeCore already has", () => {
    const mode = (value: number) => ({ cluster: "thermostat", attribute: "systemMode", value });
    expect(whyRefused(part(nuheat), mode(0))).toMatch(/can't be set/);
    expect(whyRefused(part(mysa), mode(3))).toBe("it has no cool mode");
    expect(whyRefused(part(mysa), mode(9))).toMatch(/no homeCore counterpart/);
    expect(whyRefused(part(mysa), { cluster: "thermostat", attribute: "occupiedCoolingSetpoint", value: 2400 })).toBe("it has no cooling setpoint");
    expect(whyRefused(part(mysa), mode(4))).toBeNull();
    expect(whyRefused(part(mysa), { cluster: "thermostat", attribute: "occupiedHeatingSetpoint", value: 2610 })).toBeNull();
  });

  it("sends setpoints and modes back under the device's own names", () => {
    expect(commandFrom(part(nuheat), { cluster: "thermostat", attribute: "occupiedHeatingSetpoint", value: 2050 }, nuheat.attributes)).toEqual({ setpoint: 20.5 });
    expect(commandFrom(part(dual), { cluster: "thermostat", attribute: "occupiedCoolingSetpoint", value: 2400 }, dual.attributes)).toEqual({ cool_setpoint: 24 });
    expect(commandFrom(part(mysa), { cluster: "thermostat", attribute: "systemMode", value: 0 }, mysa.attributes)).toEqual({ hvac_mode: "off" });
  });

  it("sends nothing it can't do, or homeCore already has", () => {
    // NuHeat's mode can't be set; Mysa has no cooling; the setpoint is homeCore's own, reflected.
    expect(commandFrom(part(nuheat), { cluster: "thermostat", attribute: "systemMode", value: 0 }, nuheat.attributes)).toBeNull();
    expect(commandFrom(part(mysa), { cluster: "thermostat", attribute: "systemMode", value: 3 }, mysa.attributes)).toBeNull();
    expect(commandFrom(part(mysa), { cluster: "thermostat", attribute: "occupiedHeatingSetpoint", value: 2610 }, mysa.attributes)).toBeNull();
  });
});

describe("fans", () => {
  const fan = { key: "k", kind: "fan" } as const;
  it("shows on and speed as Matter's mode and percent", () => {
    expect(clusterState(fan, { on: true, speed_pct: 25.5 })).toEqual({ fanControl: { fanMode: 1, percentSetting: 26, percentCurrent: 26 } });
    expect(clusterState(fan, { on: false, speed_pct: 60 })).toEqual({ fanControl: { fanMode: 0, percentSetting: 0, percentCurrent: 0 } });
    expect(clusterState(fan, { on: true })).toEqual({ fanControl: { fanMode: 3, percentSetting: 100, percentCurrent: 100 } });
  });
  it("turns another app's speed or mode into homeCore's, and ignores its own reflected", () => {
    expect(commandFrom(fan, { cluster: "fanControl", attribute: "percentSetting", value: 50 }, { on: true, speed_pct: 25 })).toEqual({ speed_pct: 50 });
    expect(commandFrom(fan, { cluster: "fanControl", attribute: "percentSetting", value: 0 }, { on: true, speed_pct: 25 })).toEqual({ on: false });
    expect(commandFrom(fan, { cluster: "fanControl", attribute: "fanMode", value: 3 }, { on: false, speed_pct: 0 })).toEqual({ speed_pct: 100 });
    expect(commandFrom(fan, { cluster: "fanControl", attribute: "fanMode", value: 0 }, { on: true, speed_pct: 40 })).toEqual({ on: false });
    // 25.5 % shows as Low and 26 %: neither is a change.
    expect(commandFrom(fan, { cluster: "fanControl", attribute: "fanMode", value: 1 }, { on: true, speed_pct: 25.5 })).toBeNull();
    expect(commandFrom(fan, { cluster: "fanControl", attribute: "percentSetting", value: 26 }, { on: true, speed_pct: 25.5 })).toBeNull();
  });
});

describe("a damaged bridge.json", () => {
  it("is set aside, and the plugin starts with the bridge off", async () => {
    const { writeFileSync, readdirSync, mkdirSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "hcm-"));
    mkdirSync(join(dir, "data"));
    const path = join(dir, "data", "bridge.json");
    writeFileSync(path, "{ not json");
    const said: string[] = [];
    const store = new BridgeStore(path, (m) => said.push(m));
    expect(store.get()).toMatchObject({ enabled: false, devices: {} });
    expect(said[0]).toMatch(/could not be read/);
    expect(readdirSync(join(dir, "data")).some((f) => f.startsWith("bridge.json.corrupt-"))).toBe(true);
  });
});

describe("a device homeCore added after the snapshot", () => {
  it("is shared with its schema, which device_added doesn't carry, not with a guess from its state", async () => {
    const { BridgeService } = await import("../src/bridge/service.js");
    const dir = mkdtempSync(join(tmpdir(), "hcm-svc-"));
    const svc = new BridgeService(dir, "plugin.matter", () => {}) as any;
    const events = svc.home.events;
    const schema = { attributes: { heat_setpoint: { writable: true, min: 5, max: 35 }, hvac_mode: { writable: true, options: ["off", "heat"] } } };
    const fetched: string[] = [];
    svc.home = { schema: async (id: string) => (fetched.push(id), schema), pause: () => {}, close: () => {} };
    const shared: unknown[][] = [];
    svc.bridge = { share: async (d: HomeDevice, parts: unknown[]) => shared.push([d, parts]), unshare: async () => {} };
    svc.store.setEnabled(true);
    events.onSnapshot([]);
    await new Promise((r) => setTimeout(r, 0));
    events.onDevice(dev("thermostat", { heat_setpoint: 21, hvac_mode: "heat" }));
    await svc.share("thermostat.1", true, false, "test");
    expect(fetched).toEqual(["thermostat.1"]);
    expect(shared[0][1]).toMatchObject([{ heatLimits: [5, 35], modes: ["off", "heat"] }]);
    // A metadata change keeps it.
    events.onDevice(dev("thermostat", { heat_setpoint: 21, hvac_mode: "heat" }, { name: "Hall" }));
    expect(svc.devices.get("thermostat.1").schema).toEqual(schema);
  });

  it("is not shared when homeCore can't say what it can do", async () => {
    const { BridgeService } = await import("../src/bridge/service.js");
    const svc = new BridgeService(mkdtempSync(join(tmpdir(), "hcm-svc-")), "plugin.matter", () => {}) as any;
    const events = svc.home.events;
    svc.home = { schema: async () => { throw new Error("homeCore answered 500"); } };
    svc.bridge = { share: async () => {}, unshare: async () => {} };
    svc.store.setEnabled(true);
    events.onDevice(dev("thermostat", { heat_setpoint: 21 }));
    await expect(svc.share("thermostat.1", true, false, "test")).rejects.toThrow(/Could not read what thermostat.1 can do.*500/);
    expect(svc.store.get().devices).toEqual({});
  });
});
