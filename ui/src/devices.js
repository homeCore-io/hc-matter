// hc-matter's Devices tab (plugin.devices): pair a device, and every paired
// device with what it is, sharing it to another app, its firmware, reading it
// again and removing it, and listed inside it the homeCore devices it
// provides, each a device in its own right. Found, narrowed and sorted with
// the app's list tools (<hc-list-tools>), which count and search those
// devices: a paired device shows when one of its devices matches, with the
// ones that do.
//
// Everything goes through the plugin's own actions (src/admin.ts in the
// plugin) via `host` (core/sdk/ui/index.d.ts): nothing here talks Matter.

import { STYLE, esc } from './common.js';
import { ago, deviceNow, deviceRows, devicesKey, formatManualCode, groupRows, kindWords, looksLikeCode, nodeHeard, nodeRank, pairingView, qrSvg, saysKey, timeLeft, updateReady, updateWords } from './lib.js';

const CHIPS = [
	{ id: 'bridges', label: 'Bridges' },
	{ id: 'update', label: 'Update ready' },
	{ id: 'silent', label: 'Offline', bad: true },
];
// Last heard is what homeCore knows from a node's devices; one it knows nothing of goes last.
const SORTS = [
	{ id: 'trouble', label: 'Trouble first' },
	{ id: 'name', label: 'Name' },
	{ id: 'heard', label: 'Last heard' },
];

class MatterDevices extends HTMLElement {
	#host;
	#stopDevices;
	#stopAlerts;
	#alerts;
	#devices = []; // homeCore's devices of this plugin, live
	#nodes = [];
	#loaded = false;
	#nodesError = null;
	#pair = null;
	#pairOpen = false;
	#share = new Map(); // node_id → { manual_code, qr_code, until }
	#fabrics = new Map(); // node_id → fabrics | 'loading' | { error }
	#notes = new Map(); // node_id → a line to show under it
	#ready = new Map(); // node_id → a firmware version found by "Check firmware" and not installed
	#busy = new Set();
	#tick;
	#refreshing = null;
	#again = null; // the next look while the plugin is still reading its devices
	#tools;

	constructor() {
		super();
		this.attachShadow({ mode: 'open' });
	}

	set host(h) {
		if (this.#host === h) return;
		this.#host = h;
		const own = new CSSStyleSheet();
		own.replaceSync(STYLE);
		this.shadowRoot.adoptedStyleSheets = [h.theme.sheet, own];
		this.#skeleton();
		this.#follow();
		this.#refresh();
	}
	get host() {
		return this.#host;
	}

	/**
	 * A device's name, room or availability changed: the list shows them.
	 * Only those: a reading (a power-metering plug's, every few seconds)
	 * changes nothing here, and asking the plugin again on each one was a storm.
	 */
	#follow() {
		this.#stopDevices?.();
		let key = null;
		let says = null;
		this.#stopDevices = this.#host.devices.subscribe((list) => {
			this.#devices = (list ?? []).filter((d) => d.plugin_id === this.#host.pluginId);
			const next = devicesKey(list);
			const nextSays = saysKey(this.#devices);
			const first = key === null;
			const same = next === key;
			const said = nextSays === says;
			key = next;
			says = nextSays;
			// The first call is now, with what #refresh is about to read.
			if (!same && !first) this.#refreshSoon();
			// A device turned on or off, opened or locked: its line says so, with nothing to ask.
			else if (!said && !first) this.#drawNodes();
			// A reading moved: its words change where they are, and nothing else
			// is drawn again, so a button someone is on stays theirs.
			else if (!first) this.#sayAgain();
		});
		// homeCore's alerts on the devices: an update that waits, and trouble.
		this.#stopAlerts?.();
		this.#stopAlerts = this.#host.alerts?.subscribe((list) => {
			this.#alerts = list;
			this.#drawNodes();
		});
	}

	connectedCallback() {
		clearInterval(this.#tick);
		this.#tick = setInterval(() => this.#tickShares(), 1000);
		// Put back on the page after being taken off: follow the devices again,
		// and catch up on what changed meanwhile.
		if (this.#host && !this.#stopDevices) {
			this.#follow();
			this.#refresh();
		}
	}
	disconnectedCallback() {
		clearInterval(this.#tick);
		clearTimeout(this.#refreshing);
		this.#refreshing = null;
		clearTimeout(this.#again);
		this.#again = null;
		this.#stopDevices?.();
		this.#stopDevices = undefined;
		this.#stopAlerts?.();
		this.#stopAlerts = undefined;
	}

	// ── Data ─────────────────────────────────────────────────────────────

	async #refresh() {
		const nodes = await this.#host.action('nodes');
		if (nodes.ok) this.#nodes = nodes.data.nodes ?? [];
		// Kept as last read, and said: not a list that quietly stops changing.
		this.#nodesError = nodes.ok ? null : nodes.error;
		// An empty list from a plugin still reading it is not "nothing paired".
		const reading = nodes.ok && nodes.data.reading === true;
		this.#loaded = !reading;
		this.#drawNodes();
		clearTimeout(this.#again);
		this.#again = this.isConnected && (reading || !nodes.ok) ? setTimeout(() => this.#refresh(), 5000) : null;
	}

	#refreshSoon() {
		if (this.#refreshing) return;
		this.#refreshing = setTimeout(() => {
			this.#refreshing = null;
			this.#refresh();
		}, 400);
	}

	// ── Drawing ──────────────────────────────────────────────────────────

	#skeleton() {
		this.shadowRoot.innerHTML = `
			<div class="stack">
				<div id="notice"></div>
				<hc-list-tools placeholder="Find a device">
					<button class="hc-btn go" id="pair-open" aria-controls="pair-panel">Pair a device</button>
				</hc-list-tools>
				<section class="hc-panel" id="pair-panel" hidden>
					<div class="hc-panel-head"><h2>Pair a device</h2><button class="hc-btn small quiet" id="pair-close">Close</button></div>
					<div class="hc-panel-body">
						<p class="hc-small">Enter the device's setup code: the text under its QR code, or the code another app shows when you share the device from it (Apple Home: <em>Turn On Pairing Mode</em>; Google Home: <em>Linked Matter apps &amp; services</em>; Alexa: <em>Other assistants and apps</em>).</p>
						<form class="hc-row" id="pair-form">
							<label class="hc-field"><span class="hc-label">Setup code</span>
								<input class="hc-input" name="code" autocomplete="off" spellcheck="false" placeholder="3497-011-2332 or MT:" /></label>
							<button class="hc-btn go" type="submit">Pair</button>
						</form>
						<div id="pair" class="hc-panel-body" style="padding:0"></div>
					</div>
				</section>
				<section class="hc-panel" id="list">
					<div class="hc-panel-head"><h2>Paired devices</h2><span class="hc-small" id="count"></span></div>
					<div id="nodes"></div>
				</section>
				<section class="hc-panel" id="alone" hidden>
					<div class="hc-panel-head"><h2>Without a paired device</h2><span class="hc-small">Devices in homeCore that nothing paired provides now</span></div>
					<ul class="hc-list"></ul>
				</section>
			</div>`;
		const $ = (id) => this.shadowRoot.getElementById(id);
		this.#tools = this.shadowRoot.querySelector('hc-list-tools');
		this.#tools.chips = CHIPS;
		this.#tools.sorts = SORTS;
		this.#tools.addEventListener('change', (e) => {
			// Its own, not a field's inside this screen.
			if (e.target === this.#tools) this.#drawNodes();
		});
		$('pair-open').addEventListener('click', () => {
			this.#pairOpen = true;
			this.#drawPairPanel();
			this.shadowRoot.querySelector('#pair-form input').focus();
		});
		$('pair-close').addEventListener('click', () => {
			this.#pairOpen = false;
			// A finished run goes with it; one still going stays in view.
			if (this.#pair && !pairingView(this.#pair).running) this.#pair = null;
			this.#drawPair();
		});
		$('pair-form').addEventListener('submit', (e) => {
			e.preventDefault();
			this.#startPair(e.target.code.value);
		});
		$('nodes').addEventListener('click', (e) => this.#onNodeClick(e));
		$('alone').addEventListener('click', (e) => {
			const open = e.target.closest('[data-open]');
			if (open) this.#host.ui.openDevice(open.dataset.open);
		});
		$('pair').addEventListener('click', (e) => {
			const open = e.target.closest('[data-open]');
			if (open) this.#host.ui.openDevice(open.dataset.open);
		});
		this.#drawNodes();
	}

	/** The pairing form: asked for, while a run shows, and when nothing is paired yet. */
	#drawPairPanel() {
		const panel = this.shadowRoot.getElementById('pair-panel');
		if (!panel) return;
		const nothing = this.#loaded && !this.#nodesError && !this.#nodes.length;
		panel.hidden = !(this.#pairOpen || this.#pair || nothing);
		this.shadowRoot.getElementById('pair-close').hidden = nothing && !this.#pair;
	}

	#drawPair() {
		this.#drawPairPanel();
		const el = this.shadowRoot.getElementById('pair');
		const v = this.#pair && pairingView(this.#pair);
		this.shadowRoot.querySelector('#pair-form button').disabled = !!v?.running;
		if (!v) {
			el.innerHTML = '';
			return;
		}
		const devices = v.devices.map((d) => `<button class="hc-btn small" data-open="${esc(d.id)}">${esc(d.name)}</button>`).join('');
		el.innerHTML = `
			${v.running || v.done ? `<div class="bar"><span style="width:${v.percent}%"></span></div>` : ''}
			<p class="${v.error ? 'error' : 'hc-small'}" role="${v.error ? 'alert' : 'status'}">${esc(v.error ?? v.message)}</p>
			${devices ? `<div class="devices">${devices}</div>` : ''}`;
	}

	#live(id) {
		return this.#host.devices.get?.(id);
	}

	#deviceLabel(d) {
		const live = this.#live(d.id);
		return live ? this.#host.devices.label(live) : d.name;
	}

	#isReady(n) {
		return !updateWords(n) && (this.#ready.has(n.node_id) || updateReady(n, this.#alerts));
	}

	/**
	 * What to draw: the paired devices the list tools leave, in their order,
	 * each with its homeCore devices that matched, then the plugin's devices
	 * that no paired device gives. The tools are given a row per homeCore
	 * device (found by its own name, kind and room, and by what it is part
	 * of), so they count devices; a sort orders the paired devices.
	 */
	#groups() {
		const tools = this.#tools;
		const label = (d) => this.#deviceLabel(d);
		// Not before the plugin has answered: every device would look like one no node gives.
		const rows = deviceRows(this.#nodes, this.#loaded && !this.#nodesError ? this.#devices : []);
		const rank = (r) => (r.node ? nodeRank(r.node, this.#alerts) : r.live.available === false ? 0 : 4);
		const name = (r) => (r.node ? (r.node.name ?? '') : this.#host.devices.label(r.live));
		const draw = (found) => ({ ...groupRows(found, label), total: rows.length });
		// An app from before the list tools: the whole list, trouble first.
		if (typeof tools?.view !== 'function') return draw([...rows].sort((a, b) => rank(a) - rank(b) || name(a).localeCompare(name(b))));
		const found = tools.view(rows, {
			text: (r) => {
				if (!r.node) return [name(r), r.live.name, kindWords(r.live.device_type), r.live.room];
				const n = r.node;
				const of = [n.name, n.vendor, n.product, n.firmware, n.serial_number, n.is_bridge ? 'bridge' : ''];
				return r.d ? [...of, label(r.d), r.d.name, kindWords(r.d.type), this.#live(r.d.id)?.room, deviceNow(n, r.d, this.#live(r.d.id), this.#host)[1]] : of;
			},
			chips: {
				bridges: (r) => !!r.node?.is_bridge,
				update: (r) => !!r.node && this.#isReady(r.node),
				// A paired device that is not answering counts every device it provides.
				silent: (r) => (r.node ? !r.node.available || (!!r.d && !r.d.available) : r.live.available === false),
			},
			sorts: {
				trouble: rank,
				name,
				heard: (r) => {
					const at = r.node ? nodeHeard(r.node, (id) => this.#live(id)) : Date.parse(r.live.last_seen ?? '');
					return at === undefined || !Number.isFinite(at) ? undefined : -at;
				},
			},
			name,
		}).rows;
		return draw(found);
	}

	#drawNodes() {
		const el = this.shadowRoot.getElementById('nodes');
		if (!el) return;
		this.#drawPairPanel();
		const all = this.#nodes;
		// A read that failed: a notice with the reason, and the last list read.
		this.shadowRoot.getElementById('notice').innerHTML = this.#nodesError
			? `<div class="hc-notice bad" role="alert"><span class="hc-notice-text"><strong>Could not read the paired devices</strong><span class="hc-small">${esc(this.#nodesError)}${all.length ? ' This is the list as last read.' : ''} Trying again every 5 seconds.</span></span></div>`
			: '';
		// Asked even with nothing paired, so the tools show no "Nothing matches" from an older list.
		const { groups, alone, total } = this.#groups();
		const provided = all.reduce((n, x) => n + (x.devices ?? []).length, 0);
		this.shadowRoot.getElementById('count').textContent = all.length ? `${all.length} paired, ${provided} in homeCore` : '';
		const aloneEl = this.shadowRoot.getElementById('alone');
		aloneEl.hidden = !alone.length;
		aloneEl.querySelector('ul').innerHTML = alone.map((live) => this.#lineHtml(live.device_id, this.#host.devices.label(live), [kindWords(live.device_type), live.room], deviceNow({ available: true }, { type: live.device_type, available: true }, live, this.#host))).join('');
		if (!all.length) {
			// Nothing paired: said even when the search finds none of the devices left over.
			this.shadowRoot.getElementById('list').hidden = !!total && !alone.length;
			el.innerHTML = !this.#loaded
				? '<div class="hc-empty"><span>Asking the Matter server</span></div>'
				: this.#nodesError
					? ''
					: '<div class="hc-empty"><strong>Nothing paired yet</strong><span>Pair a device with its setup code above.</span></div>';
			return;
		}
		// Nothing drawn for an empty result: the tools say "Nothing matches".
		el.innerHTML = groups.map((g) => this.#nodeHtml(g.node, g.devices, g.of)).join('');
		this.shadowRoot.getElementById('list').hidden = !groups.length;
	}

	/** A homeCore device's line: its name (which opens it), its kind and room, and what it says now. */
	#lineHtml(id, name, facts, [tone, words]) {
		return `<li class="hc-item"><span class="hc-item-body line"><button class="node-name" data-open="${esc(id)}">${esc(name)}</button><span class="hc-small">${esc(facts.filter(Boolean).join(' · '))}</span></span><span data-says="${esc(id)}" class="${tone ? `hc-state ${tone}` : ''}">${esc(words)}</span></li>`;
	}

	/** What each device says now, in the lines already drawn. */
	#sayAgain() {
		for (const el of this.shadowRoot.querySelectorAll('[data-says]')) {
			const live = this.#live(el.dataset.says);
			if (!live) continue;
			const node = this.#nodes.find((n) => n.devices.some((d) => d.id === live.device_id));
			const d = node?.devices.find((x) => x.id === live.device_id) ?? { type: live.device_type, available: true };
			const [tone, words] = deviceNow(node ?? { available: true }, d, live, this.#host);
			if (el.textContent !== words) el.textContent = words;
			el.className = tone ? `hc-state ${tone}` : '';
		}
	}

	#nodeHtml(n, shown = n.devices, of = n.devices.length) {
		const id = esc(n.node_id);
		const busy = this.#busy.has(n.node_id);
		const heard = nodeHeard(n, (d) => this.#live(d));
		const what = [n.vendor, n.product !== n.name ? n.product : null, n.firmware ? `firmware ${n.firmware}` : null, heard !== undefined ? `heard ${ago(heard)}` : null]
			.filter(Boolean)
			.map(esc)
			.join(' · ');
		const devices = shown.map((d) => this.#lineHtml(d.id, this.#deviceLabel(d), [kindWords(d.type), this.#live(d.id)?.room], deviceNow(n, d, this.#live(d.id), this.#host))).join('');
		const provides = shown.length < of ? `${shown.length} of ${of} devices it provides` : 'Devices it provides';
		const share = this.#share.get(n.node_id);
		const fabrics = this.#fabrics.get(n.node_id);
		const update = updateWords(n);
		const note = this.#notes.get(n.node_id);
		// A node with one device opens it by its name; one with several, by their buttons.
		const name = n.devices.length === 1
			? `<button class="node-name" data-open="${esc(n.devices[0].id)}">${esc(n.name)}</button>`
			: `<strong>${esc(n.name)}</strong>`;
		return `<div class="node" data-node="${id}">
			<div class="node-head">
				${name}
				<span class="hc-state ${n.available ? 'good' : 'bad'}">${n.available ? 'Online' : 'Offline'}</span>
				${n.is_bridge ? '<span class="hc-state tag off">Bridge</span>' : ''}
				${update ? `<span class="hc-state tag on">${esc(update)}</span>` : ''}
				${this.#isReady(n) ? '<span class="hc-state tag on">Update ready</span>' : ''}
			</div>
			${what ? `<p class="hc-small">${what}</p>` : ''}
			${of ? `<div class="provides"><span class="hc-small">${provides}</span><ul class="hc-list" aria-label="Devices ${esc(n.name)} provides">${devices}</ul></div>` : '<p class="hc-small">It provides no homeCore device yet.</p>'}
			<div class="hc-row">
				<button class="hc-btn small" data-do="share" ${busy || !n.available ? 'disabled' : ''}>Share</button>
				<button class="hc-btn small" data-do="fabrics" ${busy || !n.available ? 'disabled' : ''}>Shared with</button>
				<button class="hc-btn small" data-do="update" ${busy || !n.available ? 'disabled' : ''}>Check firmware</button>
				<button class="hc-btn small" data-do="reinterview" ${busy || !n.available ? 'disabled' : ''}>Read again</button>
				<button class="hc-btn small quiet danger" data-do="remove" ${busy ? 'disabled' : ''}>Remove</button>
			</div>
			${note ? `<p class="${note.error ? 'error' : 'hc-small'}" role="${note.error ? 'alert' : 'status'}">${esc(note.text)}</p>` : ''}
			${share ? this.#shareHtml(n, share) : ''}
			${fabrics ? this.#fabricsHtml(n, fabrics) : ''}
		</div>`;
	}

	#shareHtml(n, s) {
		return `<div class="share" data-share="${esc(n.node_id)}">
			${qrSvg(s.qr_code, { size: 168 })}
			<div>
				<p><strong>Add ${esc(n.name)} in the other app</strong></p>
				<p class="hc-small">Choose to add a Matter device there and scan this code, or type:</p>
				<p class="code">${esc(formatManualCode(s.manual_code))}</p>
				<p class="mt">${esc(s.qr_code)}</p>
				<p class="hc-small">Open for <span data-left>${timeLeft(s.until)}</span>. It stays in homeCore either way.</p>
			</div>
		</div>`;
	}

	#fabricsHtml(n, f) {
		if (f === 'loading') return '<p class="hc-small">Asking the device</p>';
		if (f.error) return `<p class="error">${esc(f.error)}</p>`;
		const rows = f
			.map((x) => `<tr>
				<td>${esc(x.this_controller ? 'homeCore (this one)' : (x.vendor ?? x.label ?? `Controller ${x.vendor_id ?? ''}`))}</td>
				<td class="hc-small">${esc(x.label ?? '')}</td>
				<td>${x.this_controller ? '' : `<button class="hc-btn small quiet danger" data-do="unshare" data-fabric="${x.fabric_index}">Remove</button>`}</td>
			</tr>`)
			.join('');
		return `<table class="hc-data hc-table"><thead><tr><th scope="col">Paired with</th><th scope="col">Label</th><th scope="col" class="end">Change</th></tr></thead><tbody>${rows}</tbody></table>`;
	}

	#tickShares() {
		const now = Date.now();
		let expired = false;
		for (const [id, s] of this.#share) {
			if (s.until <= now) {
				this.#share.delete(id);
				expired = true;
				continue;
			}
			const left = this.shadowRoot.querySelector(`[data-share="${CSS.escape(id)}"] [data-left]`);
			if (left) left.textContent = timeLeft(s.until, now);
		}
		if (expired) this.#drawNodes();
	}

	// ── Doing ────────────────────────────────────────────────────────────

	#startPair(code) {
		const h = this.#host;
		if (!looksLikeCode(code)) {
			this.#pair = [{ stage: 'error', message: 'That is not a Matter setup code: the text of its QR code (starting MT:) or 11 or 21 digits.' }];
			return this.#drawPair();
		}
		if (typeof h.stream !== 'function') {
			this.#pair = [{ stage: 'error', message: 'Pairing here needs a newer homeCore app.' }];
			return this.#drawPair();
		}
		this.#pair = [{ stage: 'progress', percent: 2, message: 'Starting' }];
		this.#drawPair();
		const run = h.stream('pair', { code: code.trim() }, (e) => {
			this.#pair.push(e);
			this.#drawPair();
		});
		run.done.then((end) => {
			if (end.stage === 'complete') this.shadowRoot.querySelector('#pair-form').reset();
			this.#refresh();
		});
	}

	async #onNodeClick(e) {
		const open = e.target.closest('[data-open]');
		if (open) return this.#host.ui.openDevice(open.dataset.open);
		const btn = e.target.closest('[data-do]');
		const nodeEl = e.target.closest('[data-node]');
		if (!btn || !nodeEl) return;
		const nodeId = nodeEl.dataset.node;
		const n = this.#nodes.find((x) => x.node_id === nodeId);
		if (!n) return;
		const h = this.#host;
		const run = async (action, params, after) => {
			this.#busy.add(nodeId);
			this.#notes.delete(nodeId);
			this.#drawNodes();
			const r = await h.action(action, { node_id: nodeId, ...params });
			this.#busy.delete(nodeId);
			if (!r.ok) this.#notes.set(nodeId, { error: true, text: r.error });
			else await after?.(r.data);
			this.#drawNodes();
			return r;
		};
		switch (btn.dataset.do) {
			case 'share':
				if (this.#share.has(nodeId)) {
					this.#share.delete(nodeId);
					return this.#drawNodes();
				}
				return run('share_node', {}, (d) =>
					this.#share.set(nodeId, { ...d, until: Date.now() + (d.expires_in_secs ?? 900) * 1000 })
				);
			case 'fabrics':
				if (this.#fabrics.has(nodeId)) {
					this.#fabrics.delete(nodeId);
					return this.#drawNodes();
				}
				this.#fabrics.set(nodeId, 'loading');
				return run('fabrics', {}, (d) => this.#fabrics.set(nodeId, d.fabrics ?? [])).then((r) => {
					if (!r.ok) this.#fabrics.set(nodeId, { error: r.error });
					this.#drawNodes();
				});
			case 'unshare': {
				const fabric = Number(btn.dataset.fabric);
				const f = this.#fabrics.get(nodeId);
				const who = Array.isArray(f) ? f.find((x) => x.fabric_index === fabric) : null;
				const ok = await h.ui.confirm({
					title: `Unshare ${n.name}?`,
					body: `${who?.vendor ?? who?.label ?? 'That app'} will no longer be able to reach it. homeCore keeps it.`,
					go: 'Unshare',
					danger: true,
				});
				if (!ok) return;
				return run('remove_fabric', { fabric_index: fabric }, () => {
					this.#fabrics.delete(nodeId);
					this.#notes.set(nodeId, { text: 'Unshared.' });
				});
			}
			case 'update':
				return run('check_update', {}, async (d) => {
					if (!d.available) {
						this.#ready.delete(nodeId);
						return this.#notes.set(nodeId, { text: 'Its firmware is up to date.' });
					}
					this.#ready.set(nodeId, d.version_string);
					const ok = await h.ui.confirm({
						title: `Update ${n.name} to ${d.version_string}?`,
						body: 'It keeps working while the update downloads, and restarts at the end.',
						go: 'Update',
					});
					if (!ok) return this.#notes.set(nodeId, { text: `Firmware ${d.version_string} is available.` });
					const r = await h.action('update_firmware', { node_id: nodeId, version: d.version });
					if (r.ok) this.#ready.delete(nodeId);
					this.#notes.set(nodeId, r.ok ? { text: `Updating to ${d.version_string}.` } : { error: true, text: r.error });
				});
			case 'reinterview':
				return run('reinterview', {}, () => {
					this.#notes.set(nodeId, { text: 'Read again.' });
					this.#refresh();
				});
			case 'remove': {
				const ok = await h.ui.confirm({
					title: `Remove ${n.name}?`,
					body: 'It is taken out of homeCore and off this controller. Apps it is shared with keep it.',
					lost: n.devices.map((d) => this.#deviceLabel(d)),
					go: 'Remove',
					danger: true,
				});
				if (!ok) return;
				return run('remove_node', {}, () => {
					this.#share.delete(nodeId);
					this.#fabrics.delete(nodeId);
					this.#ready.delete(nodeId);
					this.#refresh();
				});
			}
		}
	}
}

if (!customElements.get('hc-matter-devices')) customElements.define('hc-matter-devices', MatterDevices);
