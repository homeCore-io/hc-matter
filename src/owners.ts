// Which Matter node each homeCore device came from, kept over restarts.
//
// matter-server can list a node without what it has (one not read since its
// storage was lost, one that never answers). Its devices can't be told from
// the node then, and a device no node gives is removed from homeCore, with its
// room and automations. This says whose they were.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Log } from "./server.js";

export class Owners {
  /** homeCore device id → node id; null until every node was read at least once. */
  private byDevice: Map<string, string> | null = null;

  constructor(private readonly path: string, private readonly log: Log) {
    try {
      const o = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("not a JSON object");
      this.byDevice = new Map(Object.entries(o).map(([id, n]) => [id, String(n)]));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") log("warn", `${path} could not be read (${(e as Error).message}); it is made again when every Matter node has been read`);
    }
  }

  /**
   * The devices not to remove while `unread` nodes are listed without what
   * they have: theirs; and for a node never read at all, which may be a device
   * paired again, every device whose own node is no longer listed. "all" when
   * nothing is known yet.
   */
  held(unread: string[], listed: Set<string>): Set<string> | "all" {
    if (!unread.length) return new Set();
    if (!this.byDevice) return "all";
    const known = new Set(this.byDevice.values());
    const stranger = unread.some((n) => !known.has(n));
    return new Set([...this.byDevice].filter(([, n]) => unread.includes(n) || (stranger && !listed.has(n))).map(([id]) => id));
  }

  /** What it is now: `devices` (id → node), and the ones held back as they were. */
  keep(devices: Iterable<[string, string]>, held: Set<string>): void {
    const now = new Map([...held].map((id) => [id, this.byDevice?.get(id) ?? ""]));
    for (const [id, node] of devices) now.set(id, node);
    const text = (m: Map<string, string>) => JSON.stringify(Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1))), null, 1);
    if (this.byDevice && text(this.byDevice) === text(now)) return;
    this.byDevice = now;
    try {
      writeFileSync(`${this.path}.tmp`, text(now), { mode: 0o600 });
      renameSync(`${this.path}.tmp`, this.path);
    } catch (e) {
      this.log("warn", `could not keep which Matter node each device is from in ${this.path}: ${(e as Error).message}. It is tried again when that changes; check that the folder can be written`);
    }
  }
}
