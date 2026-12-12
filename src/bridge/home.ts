// homeCore as the bridge sees it: every device and its state, kept current
// from the event stream, and commands sent back through the API. With the
// plugin's own key (api_access: devices:read, devices:command), reminted by
// homeCore on every start.

import WebSocket from "ws";
import type { Log } from "../server.js";
import type { HomeDevice } from "./model.js";

export interface HomeEvents {
  /** The whole house: on connecting, and again after falling behind. */
  onSnapshot(devices: HomeDevice[]): void;
  onState(deviceId: string, current: Record<string, unknown>): void;
  onAvailability(deviceId: string, available: boolean): void;
  /** Added, or its name, room, type or security changed. */
  onDevice(device: HomeDevice): void;
  onRemoved(deviceId: string): void;
  /** TRANSITION(plugin-identity): homeCore moved a device to a new id. */
  onRenamed(from: string, to: string): void;
}

// TRANSITION(plugin-identity): device_renamed goes with core's device renames.
const TYPES = ["device_state_changed", "device_availability_changed", "device_added", "device_metadata_changed", "device_removed", "device_renamed"];
/** How often the stream to homeCore is pinged; a ping unanswered by the next one ends it. */
const HEARTBEAT_MS = 30_000;

export class HomeLink {
  private ws: WebSocket | null = null;
  private retry: NodeJS.Timeout | null = null;
  private backoff = 1000;
  private closed = false;
  private access: { url: string; key: string } | null = null;

  constructor(private readonly log: Log, private readonly events: HomeEvents) {}

  /** New access from homeCore: (re)connect with it. */
  setAccess(url: string, key: string): void {
    this.access = { url: url.replace(/\/+$/, ""), key };
    this.pause();
    this.connect();
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private connect(): void {
    if (this.closed || !this.access || this.ws) return;
    const { url, key } = this.access;
    const wsUrl = `${url.replace(/^http/, "ws")}/events/stream?snapshot=true&type=${TYPES.join(",")}&token=${encodeURIComponent(key)}`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    // A stream that dies without closing (a host that went away, a NAT that
    // forgot it) would leave the bridge showing old state for good: ping, and
    // start again when a ping goes unanswered.
    let alive = true;
    let beat: NodeJS.Timeout | null = null;
    ws.on("pong", () => {
      alive = true;
    });
    ws.on("open", () => {
      this.backoff = 1000;
      this.log("info", "bridge: following homeCore's devices");
      beat = setInterval(() => {
        if (!alive) {
          this.log("warn", `bridge: homeCore's stream stopped answering; connecting again`);
          ws.terminate();
          return;
        }
        alive = false;
        ws.ping();
      }, HEARTBEAT_MS);
      beat.unref?.();
    });
    ws.on("message", (raw) => {
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(raw.toString());
      } catch (err) {
        this.log("warn", `bridge: homeCore sent an event that isn't JSON, skipped: ${(err as Error).message}`);
        return;
      }
      this.dispatch(e);
    });
    ws.on("error", (err) => this.log("debug", `bridge: homeCore stream: ${err.message}`));
    ws.on("close", (code) => {
      if (beat) clearInterval(beat);
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.closed) return;
      this.log(code === 1008 ? "info" : "warn", `bridge: homeCore stream closed (${code}); reconnecting`);
      this.retry = setTimeout(() => {
        this.retry = null;
        this.connect();
      }, this.backoff);
      this.backoff = Math.min(30_000, this.backoff * 2);
    });
  }

  private dispatch(e: Record<string, unknown>): void {
    switch (e.type) {
      case "snapshot":
        if (Array.isArray(e.devices)) this.events.onSnapshot(e.devices as HomeDevice[]);
        break;
      case "lagged":
        // Missed events and no snapshot coming: start again for one.
        this.ws?.close();
        break;
      case "device_state_changed":
        if (typeof e.device_id === "string" && e.current && typeof e.current === "object") {
          this.events.onState(e.device_id, e.current as Record<string, unknown>);
        }
        break;
      case "device_availability_changed":
        if (typeof e.device_id === "string") this.events.onAvailability(e.device_id, e.available === true);
        break;
      case "device_added":
      case "device_metadata_changed":
        if (e.device && typeof e.device === "object") this.events.onDevice(e.device as HomeDevice);
        break;
      case "device_removed":
        if (typeof e.device_id === "string") this.events.onRemoved(e.device_id);
        break;
      // TRANSITION(plugin-identity): goes with core's device renames.
      case "device_renamed":
        if (typeof e.from === "string" && typeof e.to === "string") this.events.onRenamed(e.from, e.to);
        break;
    }
  }

  /**
   * TRANSITION(plugin-identity): every rename homeCore has made (`from` the
   * old id, `to` where it is now), for choices kept while this plugin was
   * stopped or older. Goes with core's device renames.
   */
  async renamed(): Promise<{ from: string; to: string }[]> {
    if (!this.access) return [];
    const res = await fetch(`${this.access.url}/devices/renamed`, {
      headers: { Authorization: `Bearer ${this.access.key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`homeCore answered ${res.status}`);
    const list = (await res.json()) as unknown;
    return Array.isArray(list)
      ? list.filter((r): r is { from: string; to: string } => typeof r?.from === "string" && typeof r?.to === "string")
      : [];
  }

  /**
   * A device's schema: what each attribute is, its limits and options. The
   * snapshot carries it; device_added does not. Null when it has none.
   */
  async schema(deviceId: string): Promise<HomeDevice["schema"]> {
    if (!this.access) throw new Error("no access to homeCore yet");
    const res = await fetch(`${this.access.url}/devices/${encodeURIComponent(deviceId)}/schema`, {
      headers: { Authorization: `Bearer ${this.access.key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`homeCore answered ${res.status}`);
    return (await res.json()) as HomeDevice["schema"];
  }

  /** Command a device, as the other app asked. */
  async command(deviceId: string, body: Record<string, unknown>): Promise<void> {
    if (!this.access) throw new Error("no access to homeCore yet");
    const res = await fetch(`${this.access.url}/devices/${encodeURIComponent(deviceId)}/state`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${this.access.key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`homeCore answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  /** Stop following homeCore until access is set again (the bridge was turned off). */
  pause(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  close(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.ws?.close();
    this.ws = null;
  }
}
