// What hc-matter's screen works out, kept apart from the drawing so it can be
// tested with node --test (ui/test/).

import qrcode from './qrcode.mjs';

/** A manual pairing code the way Matter prints it: 4-3-4, or 4-3-4-5-5. */
export function formatManualCode(code) {
	const d = String(code ?? '').replace(/\D/g, '');
	if (d.length === 11) return `${d.slice(0, 4)}-${d.slice(4, 7)}-${d.slice(7)}`;
	if (d.length === 21) return `${d.slice(0, 4)}-${d.slice(4, 7)}-${d.slice(7, 11)}-${d.slice(11, 16)}-${d.slice(16)}`;
	return d;
}

/** Whether text can be a setup code, before asking the plugin. */
export function looksLikeCode(text) {
	const t = String(text ?? '').trim();
	if (/^MT:[0-9A-Z.\-]+$/.test(t)) return true;
	const d = t.replace(/[\s-]/g, '');
	return /^\d{11}$/.test(d) || /^\d{21}$/.test(d);
}

/**
 * A QR code as an SVG string, in currentColor so it follows the theme, with
 * the quiet zone scanners need. Matter's `MT:` text is all QR alphanumeric
 * characters, which keeps the code small.
 */
export function qrSvg(text, { size = 200 } = {}) {
	const qr = qrcode(0, 'M');
	qr.addData(text, /^[0-9A-Z $%*+\-./:]+$/.test(text) ? 'Alphanumeric' : 'Byte');
	qr.make();
	const n = qr.getModuleCount();
	const quiet = 4;
	const total = n + quiet * 2;
	let path = '';
	for (let r = 0; r < n; r++) {
		for (let c = 0; c < n; c++) {
			if (qr.isDark(r, c)) path += `M${c + quiet} ${r + quiet}h1v1h-1z`;
		}
	}
	// A light ground of its own: a dark-on-dark code does not scan.
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" role="img" aria-label="QR code" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

/** "14:59" left of a window that closes at `until` (ms). */
export function timeLeft(until, now = Date.now()) {
	const s = Math.max(0, Math.round((until - now) / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A pairing run, folded from its stream events: what to show while it goes. */
export function pairingView(events) {
	const view = { running: true, percent: 0, message: '', devices: [], error: null, done: false };
	for (const e of events) {
		if (e.stage === 'progress') {
			if (typeof e.percent === 'number') view.percent = e.percent;
			if (e.message) view.message = e.message;
		} else if (e.stage === 'item' && e.data && (e.op ?? 'add') === 'add') {
			if (!view.devices.some((d) => d.id === e.data.id)) view.devices.push(e.data);
		} else if (e.stage === 'complete') {
			view.running = false;
			view.done = true;
			view.percent = 100;
			view.message = view.devices.length ? `Paired: ${view.devices.length} device${view.devices.length === 1 ? '' : 's'}` : 'Paired';
		} else if (['error', 'timeout', 'canceled', 'busy'].includes(e.stage)) {
			view.running = false;
			view.error = e.stage === 'timeout' ? 'Pairing took too long and was stopped.'
				: e.stage === 'canceled' ? 'Pairing was stopped.'
				: e.stage === 'busy' ? 'Another pairing is already running.'
				: e.message || 'Pairing failed.';
		}
	}
	return view;
}

/** Words for a firmware update in progress, or null when none is. */
export function updateWords(node) {
	const s = node.update_state;
	if (!s || s === 'idle' || s === 'unknown') return null;
	const pct = typeof node.update_percent === 'number' ? ` ${node.update_percent}%` : '';
	return {
		querying: 'Checking for firmware',
		downloading: `Downloading firmware${pct}`,
		applying: 'Installing firmware',
		rolling_back: 'Rolling back firmware',
	}[s] ?? `Firmware: ${s.replace(/_/g, ' ')}`;
}

/** The ecosystems people recognise, by Matter vendor id. */
const VENDORS = { 0x1349: 'Apple Home', 0x6006: 'Google Home', 0x1217: 'Amazon Alexa', 0x110a: 'SmartThings', 0x134b: 'Home Assistant', 0xfff1: 'A test controller' };

export function vendorName(id, label) {
	return VENDORS[id] ?? (label ? label : `Matter app (vendor ${id})`);
}

/** The bridge's devices, filtered by what someone typed: name or type, any case. */
export function filterCandidates(list, text) {
	const t = String(text ?? '').trim().toLowerCase();
	if (!t) return list;
	return list.filter((c) => c.name.toLowerCase().includes(t) || (c.type ?? '').replace(/_/g, ' ').includes(t));
}

/**
 * A backup's bytes, from the stream events that carried it in pieces
 * ({piece, index, of} in each progress event's data), or null if one is missing.
 */
export function joinPieces(events) {
	const got = new Map();
	let of = 0;
	for (const e of events) {
		const d = e?.data;
		if (e?.stage === 'progress' && d && typeof d.piece === 'string' && Number.isInteger(d.index)) {
			got.set(d.index, d.piece);
			of = d.of;
		}
	}
	if (!of || got.size !== of) return null;
	const b64 = Array.from({ length: of }, (_, i) => got.get(i)).join('');
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/** Hex SHA-256 of bytes, with the browser's (or Node's) Web Crypto. */
export async function sha256Hex(bytes) {
	const d = await crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * What the page shows of the plugin's devices: their names, rooms and
 * whether they answer. The same key means nothing the page shows changed: a
 * reading (a plug's power, every few seconds) is no reason to ask again.
 */
export function devicesKey(devices) {
	return JSON.stringify(
		(devices ?? [])
			.map((d) => [d.device_id, d.name ?? null, d.name_override ?? null, d.available !== false, d.room ?? null])
			.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
	);
}

// ── The Devices tab's list: what its search, chips and sorts look at ─────

/**
 * Whether a newer firmware waits for a node: the plugin says so as a
 * `firmware_update` alert on one of the node's devices (src/firmware.ts).
 */
export function updateReady(node, alerts) {
	const ids = new Set((node.devices ?? []).map((d) => d.id));
	return (alerts ?? []).some((a) => ids.has(a.device_id) && /^plugin:[^:]+:firmware_update:/.test(a.id));
}

/**
 * Trouble first: a node that does not answer, then one with a device that
 * does not, then one homeCore has an alert on, then one with an update
 * waiting, then the rest.
 */
export function nodeRank(node, alerts) {
	if (!node.available) return 0;
	const devices = node.devices ?? [];
	if (devices.some((d) => !d.available)) return 1;
	const ids = new Set(devices.map((d) => d.id));
	const mine = (alerts ?? []).filter((a) => ids.has(a.device_id));
	if (mine.some((a) => !/^plugin:[^:]+:firmware_update:/.test(a.id))) return 2;
	return mine.length ? 3 : 4;
}

/**
 * When a node was last heard (ms), as homeCore knows it from the node's
 * devices (`live(id)` gives homeCore's device); undefined when it knows none.
 */
export function nodeHeard(node, live) {
	let at;
	for (const d of node.devices ?? []) {
		const t = Date.parse(live(d.id)?.last_seen ?? '');
		if (Number.isFinite(t) && (at === undefined || t > at)) at = t;
	}
	return at;
}

/** "5 min ago", for when something was last heard. */
export function ago(at, now = Date.now()) {
	if (!Number.isFinite(at)) return '';
	const s = Math.max(0, (now - at) / 1000);
	if (s < 60) return 'just now';
	if (s < 3600) return `${Math.round(s / 60)} min ago`;
	if (s < 86400) return `${Math.round(s / 3600)} h ago`;
	return `${Math.round(s / 86400)} d ago`;
}
