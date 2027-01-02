// A copy of homeCore's core/sdk/ui/screen.js: keep the words the same.
//
// What every plugin's screens say and do the same way: put on the app's look,
// say how long ago, tell the time, say what a device says now, and how strong
// its signal is. Plain functions a plugin's bundle takes in (`import { ago }
// from '…/sdk/ui/screen.js'`), so a screen says the same words on any app;
// a plugin outside this repo keeps a copy. The words are the app's own: its
// `src/lib/when.ts` and `card.ts`, and docs/plugin-development.md §8.

/** The host these screens were handed: one plugin's bundle has one. */
let house;

/** Give a shadow root the app's parts (`host.theme.sheet`) beside its own. */
export function adopt(el, host) {
	if (host) house = host;
	const root = el?.shadowRoot;
	const sheet = host?.theme?.sheet;
	if (!root || !sheet) return;
	if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [sheet, ...root.adoptedStyleSheets];
}

// ---------------------------------------------------------------- time

/** A time as a Date, from ISO text, ms or a Date; undefined when it is none. */
function at(x) {
	if (x === null || x === undefined || x === '') return undefined;
	const d = new Date(x);
	return Number.isFinite(d.getTime()) ? d : undefined;
}

/** "just now", "5 min ago", "3 h ago", "12 d ago"; '' when there is no time. Rounded down; hours up to 48. */
export function ago(x, now = Date.now()) {
	const d = at(x);
	if (!d) return '';
	const min = Math.floor((Number(now) - d.getTime()) / 60_000);
	if (min < 1) return 'just now';
	if (min < 60) return `${min} min ago`;
	const h = Math.floor(min / 60);
	return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

/** How long a state has lasted: "for 5 min", "for 3 h", "for 2 d"; '' under a minute. */
export function lasting(x, now = Date.now()) {
	const said = ago(x, now);
	return said && said !== 'just now' ? `for ${said.replace(' ago', '')}` : '';
}

/** When something was last heard from: `ago`, or "Not heard yet". */
export const heard = (x, now = Date.now()) => ago(x, now) || 'Not heard yet';

/** The person's 12 or 24 hours (app 0.1.113), for `toLocaleTimeString`; the browser's own on an older app. */
export const hours = () => (house?.units?.clock ? { hour12: house.units.clock === '12h' } : {});

/** "2:04 PM", or "14:04" where the person reads 24 hours; '' when there is no time. */
export function clock(x) {
	return at(x)?.toLocaleTimeString([], { ...hours(), hour: 'numeric', minute: '2-digit' }) ?? '';
}

/** "Oct 27", with the year when it isn't this one. */
export function day(x, now = Date.now()) {
	const d = at(x);
	if (!d) return '';
	const year = d.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' };
	return d.toLocaleDateString([], { month: 'short', day: 'numeric', ...year });
}

/** "Today, 2:04 PM", "Yesterday, 2:04 PM", else "Oct 27, 2:04 PM". */
export function moment(x, now = Date.now()) {
	const d = at(x);
	if (!d) return '';
	const before = new Date(now);
	const today = before.toDateString();
	before.setDate(before.getDate() - 1);
	const on = d.toDateString();
	return `${on === today ? 'Today' : on === before.toDateString() ? 'Yesterday' : day(d, now)}, ${clock(d)}`;
}

// ------------------------------------------------------------- devices

const TONES = { on: 'on', off: 'off', neutral: '', alert: 'bad' };

/**
 * What a device says now, as `[tone, words]` for `hc-state` (a tone of '' is
 * plain words with no dot): the app's own line (`host.devices.state`, in
 * the app of homeCore 0.4.0), so a device reads the same here as on its card. `own` is the
 * screen's own pair, for an older app.
 */
export function stateOf(host, d, own) {
	const s = host?.devices?.state?.(d.device_id);
	return s?.line ? [TONES[s.tone] ?? 'off', s.line] : own();
}

/** The same in a word ("Open", "On", "76°F"), for where there is room for one. */
export function wordOf(host, d, own) {
	const s = host?.devices?.state?.(d.device_id);
	return s?.word ? [TONES[s.tone] ?? 'off', s.word] : own();
}

/**
 * A reading at a glance, for cards, tiles and lists: a temperature (in °C)
 * whole in °F and to the half in °C ("76°F", "24.5°C"), anything else as the
 * person reads it. A page of its own keeps the tenths (`host.units.show`).
 */
export function glance(host, value, unit) {
	const u = host?.units;
	const newer = u?.glance?.(value, unit);
	if (newer) return newer;
	if (unit !== '°C') return u?.show?.(value, unit).text ?? `${value}${unit ? ` ${unit}` : ''}`;
	const f = u?.temperature === 'F';
	return f ? `${Math.round((value * 9) / 5 + 32)}°F` : `${Math.round(value * 2) / 2}°C`;
}

const SIGNAL = { good: ['good', 'Good'], fair: ['off', 'Fair'], poor: ['bad', 'Poor'], weak: ['bad', 'Poor'] };

/** A signal (`good`, `fair`, `poor`) as `[tone, words]` for `hc-state`; undefined when it isn't known. */
export const signalOf = (level) => SIGNAL[level];
