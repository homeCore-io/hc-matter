// The screen's logic, on the built modules (npm run build first).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ago, devicesKey, formatManualCode, looksLikeCode, nodeHeard, nodeRank, pairingView, qrSvg, timeLeft, updateReady, updateWords } from '../dist/lib.js';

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
