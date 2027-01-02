// The screen's logic, on the built modules (npm run build first).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ago, deviceNow, deviceRows, devicesKey, formatManualCode, groupRows, kindWords, looksLikeCode, nodeHeard, nodeRank, pairingView, qrSvg, saysKey, timeLeft, updateReady, updateWords, waiting } from '../dist/lib.js';

test('prints manual codes the way Matter does', () => {
	assert.equal(formatManualCode('34970112332'), '3497-011-2332');
	assert.equal(formatManualCode('749701123365521327694'), '7497-011-2336-55213-27694');
});

test('knows a setup code when it sees one', () => {
	assert.ok(looksLikeCode('MT:Y.K90AFN00KA0648G00'));
	assert.ok(looksLikeCode('3497-011-2332'));
	assert.ok(!looksLikeCode('hello'));
	assert.ok(!looksLikeCode('1234'));
});

test('draws a QR code with a light ground and a quiet zone', () => {
	const svg = qrSvg('MT:Y.K90AFN00KA0648G00');
	assert.match(svg, /^<svg /);
	assert.match(svg, /fill="#fff"/);
	// Version 2 (25 modules) for this text at level M, plus 4 on each side.
	assert.match(svg, /viewBox="0 0 33 33"/);
});

test('follows a pairing run to its end', () => {
	const v = pairingView([
		{ stage: 'progress', percent: 5, message: 'Looking for the device on the network' },
		{ stage: 'item', op: 'add', data: { id: 'a', name: 'Lamp' } },
		{ stage: 'item', op: 'add', data: { id: 'a', name: 'Lamp' } },
		{ stage: 'complete', data: {} },
	]);
	assert.deepEqual([v.running, v.done, v.devices.length, v.message], [false, true, 1, 'Paired: 1 device']);
	assert.equal(pairingView([{ stage: 'error', message: 'No device answered.' }]).error, 'No device answered.');
	assert.equal(pairingView([{ stage: 'busy' }]).error, 'Another pairing is already running.');
});

test('counts down a share window, and words a firmware update', () => {
	assert.equal(timeLeft(1_000_000 + 899_400, 1_000_000), '14:59');
	assert.equal(timeLeft(0, 1), '0:00');
	assert.equal(updateWords({ update_state: 'downloading', update_percent: 40 }), 'Downloading firmware 40%');
	assert.equal(updateWords({ update_state: 'idle' }), null);
});

import { filterCandidates, vendorName } from '../dist/lib.js';

test('names the apps a bridge is paired with', () => {
	assert.equal(vendorName(0x1349), 'Apple Home');
	assert.equal(vendorName(4242, 'Kitchen hub'), 'Kitchen hub');
	assert.equal(vendorName(4242), 'Matter app (vendor 4242)');
});

test('filters the devices to share by name or type', () => {
	const list = [{ name: 'Desk Lamp', type: 'light' }, { name: 'Back door', type: 'lock' }, { name: 'Hall', type: 'contact_sensor' }];
	assert.deepEqual(filterCandidates(list, 'LAMP').map((c) => c.name), ['Desk Lamp']);
	assert.deepEqual(filterCandidates(list, 'contact').map((c) => c.name), ['Hall']);
	assert.equal(filterCandidates(list, ' ').length, 3);
});

import { joinPieces, sha256Hex } from '../dist/lib.js';

test('puts a backup back together from its pieces, in any order, and knows when one is missing', async () => {
	const bytes = Buffer.from('a backup of the pairings, long enough to split');
	const b64 = bytes.toString('base64');
	const parts = [b64.slice(0, 20), b64.slice(20, 40), b64.slice(40)];
	const ev = (i) => ({ stage: 'progress', data: { piece: parts[i], index: i, of: 3 } });
	const joined = joinPieces([ev(2), { stage: 'progress', message: 'x' }, ev(0), ev(1), { stage: 'complete' }]);
	assert.equal(Buffer.from(joined).toString(), bytes.toString());
	assert.equal(joinPieces([ev(0), ev(2)]), null);
	assert.equal(await sha256Hex(joined), require_sha(bytes));
});

import { createHash } from 'node:crypto';
function require_sha(b) { return createHash('sha256').update(b).digest('hex'); }

test('refreshes for a rename or a device going away, not for a reading', () => {
	const plug = { device_id: 'matter.a', name: 'Plug', available: true, room: null, attributes: { power_w: 10 } };
	const key = devicesKey([plug]);
	assert.equal(devicesKey([{ ...plug, attributes: { power_w: 12 } }]), key);
	assert.notEqual(devicesKey([{ ...plug, name_override: 'Kettle' }]), key);
	assert.notEqual(devicesKey([{ ...plug, available: false }]), key);
	assert.notEqual(devicesKey([]), key);
});

// ── The Devices tab's list ──────────────────────────────────────────────

const plug = { node_id: '5', name: 'Plug', available: true, devices: [{ id: 'matter.5_1', available: true }] };
const update = { id: 'plugin:plugin.matter:firmware_update:matter.5_1:5:12', device_id: 'matter.5_1' };

test('an update waits when the plugin raised its alert on one of the node\'s devices', () => {
	assert.equal(updateReady(plug, [update]), true);
	assert.equal(updateReady(plug, [{ ...update, device_id: 'matter.6_1' }]), false);
	assert.equal(updateReady(plug, [{ id: 'offline:matter.5_1', device_id: 'matter.5_1' }]), false);
	assert.equal(updateReady(plug, undefined), false);
});

test('ranks trouble first: silent, a silent device, an alert, an update, the rest', () => {
	assert.equal(nodeRank({ ...plug, available: false }, [update]), 0);
	assert.equal(nodeRank({ ...plug, devices: [{ id: 'matter.5_1', available: false }] }, []), 1);
	assert.equal(nodeRank(plug, [update, { id: 'low_battery:matter.5_1', device_id: 'matter.5_1' }]), 2);
	assert.equal(nodeRank(plug, [update]), 3);
	assert.equal(nodeRank(plug, undefined), 4);
});

test('a node was last heard when the latest of its devices was', () => {
	const two = { devices: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
	const live = (id) => ({ a: { last_seen: '2026-01-01T00:00:00Z' }, b: { last_seen: '2026-01-02T00:00:00Z' } })[id];
	assert.equal(nodeHeard(two, live), Date.parse('2026-01-02T00:00:00Z'));
	assert.equal(nodeHeard({ devices: [{ id: 'c' }] }, live), undefined);
});

test('says how long ago in words', () => {
	const now = 1_000_000_000;
	assert.equal(ago(now - 20_000, now), 'just now');
	assert.equal(ago(now - 5 * 60_000, now), '5 min ago');
	assert.equal(ago(now - 3 * 3_600_000, now), '3 h ago');
	assert.equal(ago(now - 2 * 86_400_000, now), '2 d ago');
	assert.equal(ago(undefined, now), '');
});

// ── A paired device and the homeCore devices it provides ────────────────

const bridge = {
	node_id: '7',
	name: 'Den Bridge',
	available: true,
	devices: [
		{ id: 'matter.7_2', name: 'Shelf', type: 'light', available: false },
		{ id: 'matter.7_3', name: 'Door', type: 'contact_sensor', available: true },
		{ id: 'matter.7_1', name: 'Lamp', type: 'light', available: true },
	],
};
const bare = { node_id: '8', name: 'Attic', available: true, devices: [] };

test('the list has a row for every device, for a node with none, and for a device no node gives', () => {
	const rows = deviceRows([bridge, bare], [{ device_id: 'matter.7_1' }, { device_id: 'matter.9_1' }]);
	assert.deepEqual(rows.map((r) => r.d?.id ?? r.live?.device_id ?? `node ${r.node.node_id}`), ['matter.7_2', 'matter.7_3', 'matter.7_1', 'node 8', 'matter.9_1']);
	assert.equal(rows[0].node, bridge);
	assert.equal(rows[4].node, undefined);
});

test('rows are drawn a group per node, its devices by kind then name, saying how many it has', () => {
	const rows = deviceRows([bridge, bare], [{ device_id: 'matter.9_1' }]);
	// Whatever order the tools gave them, a node comes where its first row came.
	const { groups, alone } = groupRows([rows[3], rows[2], rows[4], rows[1], rows[0]]);
	assert.deepEqual(groups.map((g) => [g.node.node_id, g.of, g.devices.map((d) => d.name)]), [['8', 0, []], ['7', 3, ['Door', 'Lamp', 'Shelf']]]);
	assert.deepEqual(alone, [{ device_id: 'matter.9_1' }]);
	// Only some matched: the node with those, and how many it has.
	const some = groupRows([rows[2]]).groups[0];
	assert.deepEqual([some.devices.map((d) => d.name), some.of], [['Lamp'], 3]);
});

test('a device says it is offline, or what it is set to, or that it is there', () => {
	const [shelf, door, lamp] = bridge.devices;
	assert.deepEqual(deviceNow(bridge, shelf, { attributes: { on: true } }), ['bad', 'Offline']);
	assert.deepEqual(deviceNow({ ...bridge, available: false }, lamp, { attributes: { on: true } }), ['bad', 'Offline']);
	assert.deepEqual(deviceNow(bridge, lamp, { attributes: { on: true, brightness_pct: 40 } }), ['on', 'On']);
	assert.deepEqual(deviceNow(bridge, door, { attributes: { open: false } }), ['off', 'Closed']);
	assert.deepEqual(deviceNow(bridge, door, { attributes: { locked: false } }), ['on', 'Unlocked']);
	assert.deepEqual(deviceNow(bridge, door, { attributes: { power_w: 3 } }), ['good', 'Online']);
	assert.deepEqual(deviceNow(bridge, door, undefined), ['good', 'Online']);
	// The app's own line for it, where the app gives one.
	const host = { devices: { state: () => ({ tone: 'on', line: 'Open for 5 min' }) } };
	assert.deepEqual(deviceNow(bridge, door, { attributes: { open: true } }, host), ['on', 'Open for 5 min']);
	assert.deepEqual(deviceNow(bridge, shelf, { attributes: { open: true } }, host), ['bad', 'Offline']);
});

test('a kind is said in words', () => {
	assert.equal(kindWords('contact_sensor'), 'Contact sensor');
	assert.equal(kindWords(''), 'Device');
});

test('what the lines say changes with on, open and locked, not with a reading', () => {
	const lamp = { device_id: 'matter.7_1', attributes: { on: true, power_w: 4 } };
	const key = saysKey([lamp]);
	assert.equal(saysKey([{ ...lamp, attributes: { on: true, power_w: 9 } }]), key);
	assert.notEqual(saysKey([{ ...lamp, attributes: { on: false } }]), key);
});

test('the Overview looks again until everything is up', () => {
	const up = { connected: true };
	assert.equal(waiting({ connected: false }, { enabled: false }), true);
	assert.equal(waiting(up, { error: 'no answer' }), true);
	assert.equal(waiting(up, { enabled: false }), false);
	assert.equal(waiting(up, { enabled: true, running: false }), true);
	assert.equal(waiting(up, { enabled: true, running: true, has_access: true, following_homecore: false }), true);
	assert.equal(waiting(up, { enabled: true, running: true, has_access: true, following_homecore: true }), false);
});

test('a lock that can not say is not shown as fine', () => {
	const node = { available: true };
	assert.deepEqual(deviceNow(node, { type: 'lock', available: true }, { attributes: { locked: null } }), ['off', 'Not known yet']);
	assert.deepEqual(deviceNow(node, { type: 'lock', available: true }, { attributes: { locked: true } }), ['off', 'Locked']);
});
