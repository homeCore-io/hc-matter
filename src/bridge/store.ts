// What the bridge keeps between starts, beside the plugin's other data:
// whether it is on, which homeCore devices it shares, and its pairing code.
// matter.js keeps the bridge's fabrics itself, under data/bridge/.

import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface BridgeChoices {
  enabled: boolean;
  /** Shared devices, by homeCore id. */
  devices: Record<string, SharedChoice>;
  passcode: number;
  discriminator: number;
}

export interface SharedChoice {
  /** Once someone accepted the warning for a device that can be unlocked or opened. */
  security_confirmed?: boolean;
  /**
   * The id its bridge parts were named from, when that is not its id now: it
   * was shared under an id homeCore has since changed. The other app knows a
   * part by its key (and the UniqueID made from it), so a new key would be a
   * new device there, without its room, scenes or automations. Kept for as
   * long as the device stays shared.
   */
  key_id?: string;
  /**
   * The kinds of its bridge parts when it was last shown (`plug`,
   * `dimmable_light`, ...). What another device must also be to take its
   * place, known even once the device itself is gone from homeCore.
   */
  kinds?: string[];
}

/** Passcodes Matter forbids (§ 5.1.7.1): all one digit, and the two runs. */
const FORBIDDEN = new Set([0, 11111111, 22222222, 33333333, 44444444, 55555555, 66666666, 77777777, 88888888, 99999999, 12345678, 87654321]);

export function newPasscode(rand: (lo: number, hi: number) => number = randomInt): number {
  for (;;) {
    const p = rand(1, 99999999);
    if (!FORBIDDEN.has(p)) return p;
  }
}

export class BridgeStore {
  private choices: BridgeChoices;

  constructor(private readonly path: string, private readonly warn: (message: string) => void = () => {}) {
    this.choices = this.load();
  }

  private load(): BridgeChoices {
    if (existsSync(this.path)) {
      try {
        const c = JSON.parse(readFileSync(this.path, "utf8")) as Partial<BridgeChoices>;
        if (typeof c.passcode === "number" && typeof c.discriminator === "number") {
          return { enabled: !!c.enabled, devices: c.devices ?? {}, passcode: c.passcode, discriminator: c.discriminator };
        }
        throw new Error("it holds no pairing code");
      } catch (e) {
        // A damaged file must not stop the plugin: keep it for a look, start afresh.
        const kept = `${this.path}.corrupt-${Date.now()}`;
        renameSync(this.path, kept);
        this.warn(`${this.path} could not be read (${(e as Error).message}); kept as ${kept}, starting with the bridge off and nothing shared`);
      }
    }
    const fresh: BridgeChoices = { enabled: false, devices: {}, passcode: newPasscode(), discriminator: randomInt(0, 4096) };
    this.choices = fresh;
    this.save();
    return fresh;
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.choices, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  get(): Readonly<BridgeChoices> {
    return this.choices;
  }

  setEnabled(on: boolean): void {
    this.choices.enabled = on;
    this.save();
  }

  share(deviceId: string, securityConfirmed: boolean): void {
    const before = this.choices.devices[deviceId];
    this.choices.devices[deviceId] = {
      ...(securityConfirmed ? { security_confirmed: true } : {}),
      ...(before?.key_id ? { key_id: before.key_id } : {}),
      ...(before?.kinds ? { kinds: before.kinds } : {}),
    };
    this.save();
  }

  /** Remember the kinds of a shared device's parts, when they changed. */
  setKinds(deviceId: string, kinds: string[]): void {
    const c = this.choices.devices[deviceId];
    if (!c || JSON.stringify(c.kinds ?? null) === JSON.stringify(kinds)) return;
    c.kinds = kinds;
    this.save();
  }

  /**
   * The choice made for `from` is now `to`'s: homeCore uses `to` in its
   * place. Its parts keep the key they were named from, so the other apps
   * see the same parts. Returns what to hand `restore` to undo it.
   */
  rekey(from: string, to: string): { from: string; to: string; choice: SharedChoice } | null {
    const choice = this.choices.devices[from];
    if (!choice || this.choices.devices[to]) return null;
    delete this.choices.devices[from];
    this.choices.devices[to] = { ...choice, key_id: choice.key_id ?? from };
    this.save();
    return { from, to, choice };
  }

  /** Undo a `rekey` that could not be finished. */
  restore(undo: { from: string; to: string; choice: SharedChoice }): void {
    delete this.choices.devices[undo.to];
    this.choices.devices[undo.from] = undo.choice;
    this.save();
  }

  unshare(deviceId: string): void {
    delete this.choices.devices[deviceId];
    this.save();
  }

  /** After a reset: a new code, as a new bridge. What it shares stays chosen. */
  reset(): void {
    this.choices = { ...this.choices, passcode: newPasscode(), discriminator: randomInt(0, 4096) };
    this.save();
  }
}
