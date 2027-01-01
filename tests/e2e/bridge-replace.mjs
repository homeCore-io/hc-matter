#!/usr/bin/env node
// End to end: the bridge, paired by a real Matter controller, when homeCore
// replaces a shared device. The other app must keep the same part (endpoint
// number and UniqueID) and see the new device's name and state, and its
// commands must reach the new device only. Also after the plugin restarts,
// and a replacement by another kind of device must leave the part alone.
//
// Needs a scratch homeCore (0.3.29 or later) that lets 127.0.0.1 in without
// signing in and runs this plugin, built, as plugin.matter on fresh data (a
// plugin homeCore did not install gets no key to its API, and the bridge
// needs one), and its broker for the made-up devices:
//
//   HC_API=http://127.0.0.1:18090/api/v1 BROKER_HOST=127.0.0.1 BROKER_PORT=18831 \
//     node tests/e2e/bridge-replace.mjs
//
// Matter announces itself by mDNS on every interface, so this refuses to run
// unless the only interfaces are loopback and dummies: a network namespace
// made for it (tests/e2e/confined.sh). Never on a house LAN.

import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(join(root, "package.json"));
const { PluginBase, commandFields } = require("homecore-plugin-sdk");
const { MatterClient } = await import("@matter-server/ws-client");
const { default: WebSocket } = await import("ws");

const api = (process.env.HC_API ?? "http://127.0.0.1:18090/api/v1").replace(/\/+$/, "");
const host = process.env.BROKER_HOST ?? "127.0.0.1";
const port = Number(process.env.BROKER_PORT ?? 1883);
const work = mkdtempSync(join(tmpdir(), "hcm-bridge-"));
const children = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (m) => console.log(`e2e: ${m}`);
let failed = false;

// ── Confined, or not at all ──────────────────────────────────────────────────
const links = JSON.parse(execFileSync("ip", ["-d", "-j", "link", "show"], { encoding: "utf8" }));
const open = links.filter((l) => l.link_type !== "loopback" && l.linkinfo?.info_kind !== "dummy").map((l) => l.ifname);
if (open.length) {
  console.error(`e2e: refusing to run: ${open.join(", ")} could carry Matter's mDNS to a real network. Run it through tests/e2e/confined.sh`);
  process.exit(2);
}
say(`confined to ${links.map((l) => l.ifname).join(", ")}`);

async function finish(code) {
  for (const c of children) c.kill("SIGTERM");
  await sleep(2500);
  for (const c of children) c.kill("SIGKILL");
  process.exit(code);
}
setTimeout(() => {
  console.error("e2e: FAIL took longer than 6 minutes");
  finish(1);
}, 360_000).unref();

async function until(what, f, ms = 60_000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try {
      const v = await f();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`no ${what} within ${ms / 1000}s${last ? ` (${last.message})` : ""}`);
    await sleep(500);
  }
}
function check(ok, what) {
  if (ok) return say(`ok    ${what}`);
  console.error(`e2e: WRONG ${what}`);
  failed = true;
}

async function hc(method, path, body) {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(process.env.HC_TOKEN ? { Authorization: `Bearer ${process.env.HC_TOKEN}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(70_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
const action = (name, params = {}) => hc("POST", "/plugins/plugin.matter/command", { action: name, ...params });

// ── Made-up devices, as a plugin of their own ────────────────────────────────
const MADE_UP = {
  door: { name: "Side Door", type: "contact_sensor", state: { open: false } },
  door_new: { name: "Side Door Sensor 2", type: "contact_sensor", state: { open: true } },
  plug: { name: "Kettle", type: "switch", state: { on: false } },
  plug_new: { name: "Kettle Plug 2", type: "switch", state: { on: true } },
  lamp: { name: "Desk Lamp", type: "light", state: { on: false } },
};
/** Every command a made-up device was sent: [local id, fields]. */
const commanded = [];
class MadeUp extends PluginBase {
  onConnect() {
    this.enableManagement({ version: "0.0.0" });
    for (const [local, d] of Object.entries(MADE_UP)) {
      const id = this.deviceId(local);
      this.registerDeviceFull(id, d.name, { deviceType: d.type });
      this.publishState(id, d.state);
      this.publishAvailability(id, true);
    }
    this.publishPluginStatus("active");
  }
  onCommand(deviceId, payload) {
    const local = deviceId.split(".")[1];
    const fields = commandFields(payload);
    commanded.push([local, fields]);
    Object.assign(MADE_UP[local].state, fields);
    this.publishStateForCommand(deviceId, MADE_UP[local].state, payload, "e2e");
  }
  set(local, state) {
    Object.assign(MADE_UP[local].state, state);
    this.publishState(this.deviceId(local), MADE_UP[local].state);
  }
}
const madeUp = new MadeUp({ pluginId: "plugin.madeup", brokerHost: host, brokerPort: port });
madeUp.run();
const ID = (local) => `madeup.${local}`;

// ── The plugin, with its bridge ──────────────────────────────────────────────
const log = [];
const bridgeReady = () => until("the bridge running and following homeCore", async () => {
  const s = await action("bridge_status");
  return s.running && s.following_homecore ? s : null;
}, 90_000);

// ── The other app: a Matter controller of its own ────────────────────────────
function startController() {
  const bin = join(root, "node_modules", "matter-server", "dist", "esm", "bin.js");
  const c = spawn(process.execPath, [bin, "--storage-path", join(work, "controller"), "--port", "5599", "--listen-address", "127.0.0.1",
    "--disable-dashboard", "--log-level", "notice", "--enable-test-net-dcl", "--dcl-offline", "--disable-thread-diagnostics", "--disable-ota",
    "--default-fabric-label", "Other app"], { stdio: ["ignore", "pipe", "pipe"] });
  children.add(c);
  for (const s of [c.stdout, c.stderr]) s.on("data", (d) => log.push(...String(d).split("\n").filter(Boolean).map((l) => `controller: ${l}`)));
  c.on("exit", () => children.delete(c));
}

const BRIDGED = 57; // BridgedDeviceBasicInformation: 5 NodeLabel, 17 Reachable, 18 UniqueID
/** The bridge's parts as the controller holds them, by UniqueID. */
function partsSeen(node) {
  const a = node.attributes;
  const out = {};
  for (const key of Object.keys(a)) {
    const m = /^(\d+)\/57\/18$/.exec(key);
    if (!m) continue;
    const ep = Number(m[1]);
    out[a[key]] = {
      endpoint: ep,
      unique_id: a[key],
      label: a[`${ep}/${BRIDGED}/5`],
      reachable: a[`${ep}/${BRIDGED}/17`],
      on: a[`${ep}/6/0`],
      // BooleanState: true is closed.
      contact: a[`${ep}/69/0`],
    };
  }
  return out;
}

try {
  await until("homeCore to hold the made-up devices", async () => {
    const all = await hc("GET", "/devices");
    return Object.keys(MADE_UP).every((l) => all.some((d) => d.device_id === ID(l) && d.available));
  });
  say("homeCore holds the made-up devices");

  await until("the plugin in homeCore", async () => (await hc("GET", "/plugins/plugin.matter")).status === "active", 90_000);
  await action("bridge_enable", { on: true });
  await bridgeReady();
  await action("bridge_share", { device_id: ID("door"), shared: true });
  await action("bridge_share", { device_id: ID("plug"), shared: true });
  const status = await action("bridge_status");
  if (!status.manual_code) throw new Error(`the bridge gave no pairing code: ${JSON.stringify(status)}`);
  say(`bridge on, sharing ${status.shared} devices`);

  startController();
  const client = new MatterClient("ws://127.0.0.1:5599/ws", { wsFactory: (u) => new WebSocket(u), logger: { debug() {}, info() {}, warn() {}, error() {} } });
  await until("the controller answering", async () => {
    try {
      await client.startListening();
      return true;
    } catch {
      return false;
    }
  }, 60_000);
  const paired = await client.commissionWithCode(status.manual_code, true, 120_000);
  const nodeId = paired.node_id;
  say(`the controller paired the bridge as node ${nodeId}`);
  const node = () => client.nodes[String(nodeId)];
  const seen = () => partsSeen(node());
  const part = (label) => Object.values(seen()).find((p) => p.label === label);

  const before = {
    door: await until("the door's part", () => part("Side Door")),
    plug: await until("the plug's part", () => part("Kettle")),
  };
  console.log("BEFORE", JSON.stringify(before));
  check(before.door.contact === true && before.plug.on === false, "the parts show the old devices' state (door closed, plug off)");

  // ── A replacement by another kind is refused and changes nothing ───────────
  const refused = await hc("POST", `/devices/${ID("door")}/replace-with`, { to: ID("lamp"), take_name: false, take_room: false, accept_missing: true });
  const place = refused.plugins?.find((p) => p.plugin_id === "plugin.matter")?.places?.[0];
  console.log("REFUSED", JSON.stringify(place));
  check(place?.result === "refused", "a light in a contact sensor's place is refused by the bridge");
  madeUp.set("door", { open: true });
  await until("the door's part following the old door still", () => part("Side Door")?.contact === false);
  check(JSON.stringify([seen()[before.door.unique_id].endpoint, Object.keys(seen()).length]) === JSON.stringify([before.door.endpoint, 2]),
    "the refused part is untouched: same endpoint and UniqueID, still the old door's state");
  madeUp.set("door", { open: false });

  // ── The real replacements ──────────────────────────────────────────────────
  for (const [from, to] of [["door", "door_new"], ["plug", "plug_new"]]) {
    const r = await hc("POST", `/devices/${ID(from)}/replace-with`, { to: ID(to), take_name: true, take_room: false });
    const p = r.plugins?.find((x) => x.plugin_id === "plugin.matter")?.places?.[0];
    console.log("REPLACED", from, JSON.stringify(p));
    check(p?.result === "changed", `the bridge shares ${ID(to)} in place of ${ID(from)}`);
  }
  const compare = async (when) => {
    const after = {
      door: await until(`the door's part showing the new sensor ${when}`, () => {
        const p = seen()[before.door.unique_id];
        return p && p.contact === false && p.reachable !== false ? p : null;
      }),
      plug: await until(`the plug's part showing the new plug ${when}`, () => {
        const p = seen()[before.plug.unique_id];
        return p && p.on === MADE_UP.plug_new.state.on && p.reachable !== false ? p : null;
      }),
    };
    console.log(`AFTER ${when}`, JSON.stringify(after));
    check(Object.keys(seen()).length === 2, `${when}: still two parts, none added or dropped`);
    for (const k of ["door", "plug"]) {
      check(after[k].endpoint === before[k].endpoint && after[k].unique_id === before[k].unique_id, `${when}: ${k} kept endpoint ${before[k].endpoint} and its UniqueID`);
    }
    check(after.door.label === "Side Door" && after.plug.label === "Kettle", `${when}: labels are the names the new devices took`);
    return after;
  };
  await compare("after the replacement");

  const command = async (name, want, when) => {
    commanded.length = 0;
    await client.deviceCommand(nodeId, before.plug.endpoint, 6, name, {});
    await until(`the ${name} command at the new plug`, () => commanded.some(([l]) => l === "plug_new"));
    await sleep(1500);
    console.log(`COMMANDED ${when}`, JSON.stringify(commanded));
    check(commanded.every(([l]) => l === "plug_new") && commanded.some(([, f]) => f.on === want), `${when}: ${name} from the controller reached the new plug only`);
    await until("the part showing it", () => seen()[before.plug.unique_id]?.on === want);
  };
  await command("Off", false, "after the replacement");

  // The old devices no longer move the parts.
  madeUp.set("plug", { on: true });
  madeUp.set("door", { open: false });
  await sleep(3000);
  check(seen()[before.plug.unique_id].on === false && seen()[before.door.unique_id].contact === false, "the old devices no longer move the parts");

  // ── And after the plugin restarts ──────────────────────────────────────────
  const since = (await hc("GET", "/plugins/plugin.matter")).uptime_started;
  await hc("POST", "/plugins/plugin.matter/restart");
  await until("homeCore starting the plugin again", async () => {
    const p = await hc("GET", "/plugins/plugin.matter");
    return p.status === "active" && p.uptime_started && p.uptime_started !== since;
  }, 90_000);
  await bridgeReady();
  say("the plugin restarted");
  await until("the controller reaching the bridge again", () => node()?.available === true, 120_000);
  await compare("after a restart");
  await command("On", true, "after a restart");

  say(failed ? "FAIL" : "PASS");
  await finish(failed ? 1 : 0);
} catch (e) {
  console.error(log.slice(-40).join("\n"));
  console.error(`e2e: FAIL ${e.message}`);
  await finish(1);
}
