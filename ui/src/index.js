// hc-matter's page (plugin.page): pair a device, see what is paired, share a
// device to another app, and the rest of looking after Matter devices.
//
// Everything goes through the plugin's own actions (src/admin.ts in the
// plugin) via `host` (core/sdk/ui/index.d.ts): nothing here talks Matter.

import { devicesKey, filterCandidates, joinPieces, sha256Hex, formatManualCode, looksLikeCode, pairingView, qrSvg, timeLeft, updateWords, vendorName } from './lib.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `
:host { display: block; color: var(--ink); }
.stack { display: grid; gap: var(--space-4, 16px); }
.hc-panel-body { display: flex; flex-direction: column; gap: var(--space-3, 12px); }
p { margin: 0; }
.bar { height: 6px; border-radius: var(--r-pill, 999px); background: var(--line); overflow: hidden; }
.bar > span { display: block; height: 100%; background: var(--accent); transition: width .3s; }
.node { border-top: 1px solid var(--line); padding: var(--space-3, 12px) var(--space-4, 16px); display: grid; gap: var(--space-2, 8px); }
.node:first-of-type { border-top: none; }
.node-head { display: flex; gap: var(--space-2, 8px); align-items: center; flex-wrap: wrap; }
.node-head strong { font-size: var(--text-row); font-weight: 600; }
.devices { display: flex; flex-wrap: wrap; gap: var(--space-2, 8px); }
.share { display: flex; gap: var(--space-4, 16px); flex-wrap: wrap; align-items: center; padding: var(--space-3, 12px); border-radius: var(--r-m); background: var(--surface-2); }
.share svg { border-radius: var(--r-s); flex: none; }
.share > div { display: grid; gap: var(--space-1, 4px); min-width: 0; }
.code { font-family: var(--font-num, monospace); font-size: var(--text-section); letter-spacing: .04em; -webkit-user-select:all;user-select:all; }
.mt { font-family: var(--font-num, monospace); font-size: var(--text-small); overflow-wrap: anywhere; -webkit-user-select:all;user-select:all; }
.error { color: var(--state-bad, var(--alert)); font-size: var(--text-note); }
form.hc-row > .hc-field { flex: 1 1 220px; }
form.hc-row { align-items: flex-end; }
details summary { cursor: pointer; font-weight: 600; font-size: var(--text-body); }
details[open] summary { margin-bottom: var(--space-3, 12px); }
details > * + * { margin-top: var(--space-3, 12px); }
.pick { cursor: pointer; }
`;

class MatterPage extends HTMLElement {
	#host;
	#stopDevices;
	#nodes = [];
	#status = null;
	#pair = null;
	#share = new Map(); // node_id → { manual_code, qr_code, until }
	#fabrics = new Map(); // node_id → fabrics | 'loading' | { error }
	#notes = new Map(); // node_id → a line to show under it
	#busy = new Set();
	#tick;
	#refreshing = null;
	#bridge = null;
	#candidates = [];
	#bridgeNote = null;
	#bridgeBusy = false;
	#nodesError = null;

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
	 * A device's name, room or availability changed: the node list shows
	 * them. Only those: a reading (a power-metering plug's, every few seconds)
	 * changes nothing here, and asking the plugin again on each one was a storm.
	 */
	#follow() {
		this.#stopDevices?.();
		let key = null;
		this.#stopDevices = this.#host.devices.subscribe((list) => {
			const next = devicesKey(list);
			const first = key === null;
			if (next === key) return;
			key = next;
			// The first call is now, with what #refresh is about to read.
			if (!first) this.#refreshSoon();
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
		this.#stopDevices?.();
		this.#stopDevices = undefined;
	}

	// ── Data ─────────────────────────────────────────────────────────────

	async #refresh() {
		const h = this.#host;
		const [status, nodes] = await Promise.all([h.action('server_status'), h.action('nodes')]);
		this.#status = status.ok ? status.data : { connected: false, error: status.error };
		if (nodes.ok) this.#nodes = nodes.data.nodes ?? [];
		// Kept as last read, and said: not a list that quietly stops changing.
		this.#nodesError = nodes.ok ? null : nodes.error;
		this.#drawStatus();
		this.#drawNodes();
		await this.#refreshBridge();
	}

	async #refreshBridge() {
		const h = this.#host;
		const b = await h.action('bridge_status');
		this.#bridge = b.ok ? b.data : { error: b.error };
		if (this.#bridge?.enabled) {
			const c = await h.action('bridge_devices');
			if (c.ok) {
				this.#candidates = c.data.devices ?? [];
				this.#bridgeNote = c.data.note ?? null;
			} else {
				// Said, not an empty list that reads as nothing to share.
				this.#candidates = [];
				this.#bridgeNote = { error: true, text: `Could not list the devices: ${c.error}` };
			}
		} else {
			this.#candidates = [];
			this.#bridgeNote = null;
		}
		this.#drawBridge();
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
				<section class="hc-stats" id="stats" aria-label="Matter at a glance"></section>
				<div id="status"></div>
				<section class="hc-panel">
					<div class="hc-panel-head"><h2>Pair a device</h2></div>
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
				<section class="hc-panel">
					<div class="hc-panel-head"><h2>Paired devices</h2><span class="hc-small" id="count"></span></div>
					<div id="nodes"></div>
				</section>
				<section class="hc-panel">
					<div class="hc-panel-head"><h2>Share with other apps</h2><span class="hc-small">Only the devices you choose</span></div>
					<div class="hc-panel-body">
						<p class="hc-small">Show homeCore devices to Apple Home, Google Home, Alexa or another Matter app, through one bridge they pair.</p>
						<div id="bridge-head" class="hc-panel-body" style="padding:0"></div>
						<div id="bridge-list" class="hc-panel-body" style="padding:0" hidden>
							<label class="hc-field"><span class="hc-label">Find a device</span><input class="hc-input" id="bridge-find" autocomplete="off" placeholder="Name or kind" /></label>
							<div id="bridge-rows"></div>
						</div>
					</div>
				</section>
				<section class="hc-panel">
					<div class="hc-panel-head"><h2>Backup</h2><span class="hc-small">Kept on the runtime, not in homeCore's backup</span></div>
					<div class="hc-panel-body">
						<p class="hc-small">Every pairing (the devices paired here, and the apps the bridge is paired with) is in it. Keep a backup file somewhere safe: it restores them all. Matter pauses for a few seconds while it is made.</p>
						<div class="hc-row">
							<button class="hc-btn" id="backup">Download a backup</button>
							<label class="hc-btn pick" for="restore-file">Restore from a backup</label>
							<input id="restore-file" type="file" accept=".gz,application/gzip" hidden />
						</div>
						<p class="hc-small" id="backup-note"></p>
					</div>
				</section>
				<section class="hc-panel">
					<div class="hc-panel-body">
					<details>
						<summary>Networks for new devices</summary>
						<p class="hc-small">Only for a device that is not on your network yet. A device shared from another app, or already on Wi-Fi or Thread, needs neither.</p>
						<form class="hc-row" id="wifi-form">
							<label class="hc-field"><span class="hc-label">Wi-Fi network</span><input class="hc-input" name="ssid" autocomplete="off" /></label>
							<label class="hc-field"><span class="hc-label">Password</span><input class="hc-input" name="password" type="password" autocomplete="new-password" /></label>
							<button class="hc-btn" type="submit">Save Wi-Fi</button>
						</form>
						<form class="hc-row" id="thread-form">
							<label class="hc-field"><span class="hc-label">Thread dataset (hex, from your border router)</span><input class="hc-input" name="dataset" type="password" autocomplete="off" spellcheck="false" /></label>
							<button class="hc-btn" type="submit">Save Thread</button>
						</form>
						<p class="hc-small" id="net-note"></p>
					</details>
					</div>
				</section>
			</div>`;
		const $ = (id) => this.shadowRoot.getElementById(id);
		$('pair-form').addEventListener('submit', (e) => {
			e.preventDefault();
			this.#startPair(e.target.code.value);
		});
		$('wifi-form').addEventListener('submit', (e) => {
			e.preventDefault();
			const f = e.target;
			this.#saveNetwork('set_wifi', { ssid: f.ssid.value.trim(), password: f.password.value }, f, 'Wi-Fi saved.');
		});
		$('thread-form').addEventListener('submit', (e) => {
			e.preventDefault();
			const f = e.target;
			this.#saveNetwork('set_thread_dataset', { dataset: f.dataset.value.trim() }, f, 'Thread dataset saved.');
		});
		$('nodes').addEventListener('click', (e) => this.#onNodeClick(e));
		$('backup').addEventListener('click', () => this.#backup());
		$('restore-file').addEventListener('change', (e) => {
			const f = e.target.files?.[0];
			e.target.value = '';
			if (f) this.#restore(f);
		});
		$('bridge-head').addEventListener('click', (e) => this.#onBridgeClick(e));
		$('bridge-rows').addEventListener('click', (e) => this.#onBridgeClick(e));
		$('bridge-find').addEventListener('input', () => this.#drawBridgeRows());
	}

	#drawStats() {
		const el = this.shadowRoot.getElementById('stats');
		if (!el) return;
		const s = this.#status;
		const b = this.#bridge;
		const stat = (label, value, note, bad = false) =>
			`<div class="hc-stat${bad ? ' bad' : ''}"><span class="hc-eyebrow">${esc(label)}</span><span class="hc-stat-value">${esc(value)}</span><span class="hc-small">${esc(note)}</span></div>`;
		const n = this.#nodes.length;
		const silent = this.#nodes.filter((x) => !x.available).length;
		const failing = s?.problem === 'failing';
		const apps = (b?.fabrics ?? []).length;
		el.innerHTML = [
			stat('Paired devices', n, n ? (silent ? `${silent} not answering` : 'All answering') : 'Nothing paired yet', silent > 0),
			stat('Matter server', s?.connected ? 'Running' : failing ? 'Keeps stopping' : 'Starting', s?.connected ? `Version ${s.version ?? ''}` : failing ? "See the plugin's log" : 'This takes a few seconds', failing),
			stat('Networks', s?.connected ? `Wi-Fi ${s.wifi_credentials_set ? 'set' : 'not set'}` : 'Not read yet', s?.connected ? `Thread ${s.thread_credentials_set ? 'set' : 'not set'}` : 'For devices new to your network'),
			stat('Shared out', b?.enabled ? `${b.shared ?? 0} shared` : 'Off', b?.enabled ? (apps ? `Paired with ${apps} app${apps === 1 ? '' : 's'}` : 'Not paired with an app yet') : 'Other apps see nothing'),
		].join('');
	}

	#drawStatus() {
		this.#drawStats();
		const s = this.#status;
		const el = this.shadowRoot.getElementById('status');
		if (!el) return;
		if (!s?.connected) {
			const failing = s?.problem === 'failing';
			el.innerHTML = `<div class="hc-notice${failing ? ' bad' : ''}" role="status"><span class="hc-notice-text">
				<strong>${failing ? 'The Matter server keeps stopping' : 'The Matter server is starting'}</strong>
				<span>${esc(s?.error ?? (failing ? "See the plugin's log, and its notices above." : 'This takes a few seconds.'))}</span></span></div>`;
			return;
		}
		el.innerHTML = s.allow_test_devices
			? '<div class="hc-notice" role="status"><span class="hc-notice-text"><strong>Test devices allowed</strong><span>Devices without a production certificate can be paired.</span></span></div>'
			: '';
	}

	#drawPair() {
		const el = this.shadowRoot.getElementById('pair');
		const v = this.#pair && pairingView(this.#pair);
		if (!v) {
			el.innerHTML = '';
			return;
		}
		const devices = v.devices.map((d) => `<button class="hc-btn small" data-open="${esc(d.id)}">${esc(d.name)}</button>`).join('');
		el.innerHTML = `
			${v.running || v.done ? `<div class="bar"><span style="width:${v.percent}%"></span></div>` : ''}
			<p class="${v.error ? 'error' : 'hc-small'}">${esc(v.error ?? v.message)}</p>
			${devices ? `<div class="devices">${devices}</div>` : ''}`;
		el.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => this.#host.ui.openDevice(b.dataset.open)));
		this.shadowRoot.querySelector('#pair-form button').disabled = v.running;
	}

	#drawNodes() {
		const el = this.shadowRoot.getElementById('nodes');
		const count = this.shadowRoot.getElementById('count');
		if (!el) return;
		count.textContent = this.#nodes.length ? String(this.#nodes.length) : '';
		this.#drawStats();
		const err = this.#nodesError ? `<p class="error">Could not read the paired devices: ${esc(this.#nodesError)}</p>` : '';
		if (!this.#nodes.length) {
			el.innerHTML = (err ? `<div class="hc-panel-body">${err}</div>` : '') || '<div class="hc-empty"><strong>Nothing paired yet</strong><span>Pair a device with its setup code above.</span></div>';
			return;
		}
		el.innerHTML = (err ? `<div class="hc-panel-body">${err}</div>` : '') + this.#nodes.map((n) => this.#nodeHtml(n)).join('');
	}

	#nodeHtml(n) {
		const id = esc(n.node_id);
		const busy = this.#busy.has(n.node_id);
		const what = [n.vendor, n.product !== n.name ? n.product : null, n.firmware ? `firmware ${n.firmware}` : null].filter(Boolean).map(esc).join(' · ');
		const devices = n.devices
			.map((d) => `<button class="hc-btn small" data-open="${esc(d.id)}" title="${esc(d.type)}${d.available ? '' : ', not answering'}">${esc(this.#deviceLabel(d))}${d.available ? '' : ' <span class="hc-state bad">Offline</span>'}</button>`)
			.join('');
		const share = this.#share.get(n.node_id);
		const fabrics = this.#fabrics.get(n.node_id);
		const update = updateWords(n);
		const note = this.#notes.get(n.node_id);
		return `<div class="node" data-node="${id}">
			<div class="node-head">
				<strong>${esc(n.name)}</strong>
				<span class="hc-state ${n.available ? 'good' : 'bad'}">${n.available ? 'Answering' : 'Not answering'}</span>
				${n.is_bridge ? '<span class="hc-state tag off">Bridge</span>' : ''}
				${update ? `<span class="hc-state tag on">${esc(update)}</span>` : ''}
			</div>
			${what ? `<p class="hc-small">${what}</p>` : ''}
			${devices ? `<div class="devices">${devices}</div>` : ''}
			<div class="hc-row">
				<button class="hc-btn small" data-do="share" ${busy || !n.available ? 'disabled' : ''}>Share</button>
				<button class="hc-btn small" data-do="fabrics" ${busy || !n.available ? 'disabled' : ''}>Shared with</button>
				<button class="hc-btn small" data-do="update" ${busy || !n.available ? 'disabled' : ''}>Check firmware</button>
				<button class="hc-btn small" data-do="reinterview" ${busy || !n.available ? 'disabled' : ''}>Read again</button>
				<button class="hc-btn small quiet danger" data-do="remove" ${busy ? 'disabled' : ''}>Remove</button>
			</div>
			${note ? `<p class="${note.error ? 'error' : 'hc-small'}">${esc(note.text)}</p>` : ''}
			${share ? this.#shareHtml(n, share) : ''}
			${fabrics ? this.#fabricsHtml(n, fabrics) : ''}
		</div>`;
	}

	#deviceLabel(d) {
		const live = this.#host.devices.get?.(d.id);
		return live ? this.#host.devices.label(live) : d.name;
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

	#drawBridge() {
		const head = this.shadowRoot.getElementById('bridge-head');
		const list = this.shadowRoot.getElementById('bridge-list');
		if (!head) return;
		this.#drawStats();
		const b = this.#bridge;
		const busy = this.#bridgeBusy ? 'disabled' : '';
		// No answer at all (the request failed), as against a bridge reporting a problem.
		if (!b || b.enabled === undefined) {
			head.innerHTML = `<p class="error">${esc(b?.error ?? 'The bridge did not answer.')}</p>`;
			list.hidden = true;
			return;
		}
		const problem = b.error ? `<p class="error">${esc(b.error)}</p>` : '';
		if (!b.enabled) {
			head.innerHTML = `<div class="hc-row"><button class="hc-btn go" data-bridge="on" ${busy}>Turn on</button></div>`;
			list.hidden = true;
			return;
		}
		let pairing;
		if (!b.running) {
			pairing = b.error ? '' : '<p class="hc-small">Starting</p>';
		} else if (!b.commissioned && b.qr_code) {
			pairing = `<div class="share">${qrSvg(b.qr_code, { size: 168 })}<div>
				<p><strong>Pair homeCore in your other app</strong></p>
				<p class="hc-small">Add a Matter device there and scan this code, or type:</p>
				<p class="code">${esc(formatManualCode(b.manual_code))}</p>
				<p class="hc-small">It is not a certified Matter product, so the app may warn you before adding it.</p>
			</div></div>`;
		} else {
			const apps = (b.fabrics ?? []).map((f) => `<span class="hc-state tag good">${esc(vendorName(f.vendor_id, f.label))}</span>`).join(' ');
			pairing = `<div class="hc-row"><strong>Paired with</strong> ${apps || '<span class="hc-small">No app yet</span>'}</div>
				<p class="hc-small">To add it to another app too, share "homeCore" from the app it is in (as for any Matter device).</p>`;
		}
		const note = b.has_access && !b.following_homecore ? '<p class="hc-small">Connecting to homeCore</p>' : '';
		head.innerHTML = `${problem}${pairing}${note}
			<div class="hc-row">
				<span class="hc-small">${b.shared} shared</span>
				<button class="hc-btn small" data-bridge="off" ${busy}>Turn off</button>
				<button class="hc-btn small quiet danger" data-bridge="reset" ${busy}>Reset</button>
			</div>`;
		list.hidden = false;
		this.#drawBridgeRows();
	}

	#drawBridgeRows() {
		const rows = this.shadowRoot.getElementById('bridge-rows');
		if (!rows) return;
		if (this.#bridgeNote) {
			const n = this.#bridgeNote;
			rows.innerHTML = n.error ? `<p class="error">${esc(n.text)}</p>` : `<p class="hc-small">${esc(n)}</p>`;
			return;
		}
		const find = this.shadowRoot.getElementById('bridge-find').value;
		const all = filterCandidates(this.#candidates, find);
		const can = all.filter((c) => c.can_share);
		const cannot = all.filter((c) => !c.can_share);
		const row = (c) => `<tr>
			<td data-label="Device">${esc(c.name)}${c.available ? '' : ' <span class="hc-state bad">Offline</span>'}${c.needs_confirm ? ' <span class="hc-state tag on">Security</span>' : ''}</td>
			<td data-label="Shows as"><span class="hc-small">${esc(c.shows_as)}</span></td>
			<td class="end" data-label="Share"><button class="hc-btn small ${c.shared ? '' : 'go'}" data-share="${esc(c.device_id)}" data-on="${c.shared ? '0' : '1'}" ${this.#bridgeBusy ? 'disabled' : ''}>${c.shared ? 'Stop sharing' : 'Share'}</button></td>
		</tr>`;
		rows.innerHTML = `
			${can.length ? `<table class="hc-data hc-table"><thead><tr><th scope="col">Device</th><th scope="col">Shows as</th><th scope="col" class="end">Share</th></tr></thead><tbody>${can.map(row).join('')}</tbody></table>` : '<div class="hc-empty"><strong>No device matches</strong></div>'}
			${cannot.length ? `<details><summary>${cannot.length} can't be shared</summary><table class="hc-data hc-table"><tbody>${cannot.map((c) => `<tr><td>${esc(c.name)}</td><td class="hc-small">${esc(c.reason)}</td></tr>`).join('')}</tbody></table></details>` : ''}`;
	}

	async #onBridgeClick(e) {
		const h = this.#host;
		const act = e.target.closest('[data-bridge]')?.dataset.bridge;
		const shareBtn = e.target.closest('[data-share]');
		if (!act && !shareBtn) return;
		let action;
		let params = {};
		if (act === 'on' || act === 'off') {
			action = 'bridge_enable';
			params = { on: act === 'on' };
		} else if (act === 'reset') {
			const ok = await h.ui.confirm({
				title: 'Reset the bridge?',
				body: 'Every app it is paired with loses homeCore\'s devices, and it gets a new pairing code. The devices it shares stay chosen.',
				go: 'Reset',
				danger: true,
			});
			if (!ok) return;
			action = 'bridge_reset';
		} else {
			const id = shareBtn.dataset.share;
			const on = shareBtn.dataset.on === '1';
			const c = this.#candidates.find((x) => x.device_id === id);
			params = { device_id: id, shared: on };
			if (on && c?.needs_confirm) {
				const ok = await h.ui.confirm({
					title: `Share ${c.name} with other apps?`,
					body: 'Anyone who can use an app the bridge is paired with, and its voice assistant, could then unlock or open it, without homeCore asking.',
					go: 'Share it',
					danger: true,
				});
				if (!ok) return;
				params.confirm_security = true;
			}
			action = 'bridge_share';
		}
		this.#bridgeBusy = true;
		this.#drawBridge();
		const r = await h.action(action, params);
		this.#bridgeBusy = false;
		if (!r.ok) {
			this.#bridge = { ...this.#bridge };
			this.#drawBridge();
			this.shadowRoot.getElementById('bridge-head').insertAdjacentHTML('beforeend', `<p class="error">${esc(r.error)}</p>`);
			return;
		}
		await this.#refreshBridge();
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

	#backupNote(text, error = false) {
		const n = this.shadowRoot.getElementById('backup-note');
		n.textContent = text;
		n.className = error ? 'error' : 'hc-small';
	}

	async #backup() {
		const h = this.#host;
		if (typeof h.stream !== 'function') return this.#backupNote('Backups need a newer homeCore app.', true);
		const btn = this.shadowRoot.getElementById('backup');
		btn.disabled = true;
		const events = [];
		const run = h.stream('backup', {}, (e) => {
			events.push(e);
			if (e.stage === 'progress' && e.message) this.#backupNote(e.message);
		});
		const end = await run.done;
		btn.disabled = false;
		if (end.stage !== 'complete') return this.#backupNote(end.message || 'The backup failed.', true);
		const bytes = joinPieces(events);
		const info = end.data ?? {};
		if (!bytes) return this.#backupNote('Part of the backup went missing on the way; try again.', true);
		if (info.sha256 && globalThis.crypto?.subtle && (await sha256Hex(bytes)) !== info.sha256) return this.#backupNote('The backup arrived damaged; try again.', true);
		const url = URL.createObjectURL(new Blob([bytes], { type: 'application/gzip' }));
		const a = document.createElement('a');
		a.href = url;
		a.download = info.name || 'hc-matter-backup.json.gz';
		this.shadowRoot.appendChild(a);
		a.click();
		a.remove();
		setTimeout(() => URL.revokeObjectURL(url), 10_000);
		this.#backupNote(`Saved ${a.download} (${Math.ceil(bytes.length / 1024)} KB). Keep it somewhere other than this house's server.`);
		this.#refresh();
	}

	async #restore(file) {
		const h = this.#host;
		const ok = await h.ui.confirm({
			title: 'Restore the pairings from this backup?',
			body: `${file.name}: the Matter pairings are replaced by the ones in it, and the plugin restarts. What is there now is kept aside on the runtime, not deleted. Devices paired since the backup was made will need pairing again.`,
			go: 'Restore',
			danger: true,
		});
		if (!ok) return;
		this.#backupNote('Restoring');
		const r = await h.upload('restore_backup', file, {}, file.name);
		if (!r.ok) return this.#backupNote(r.error, true);
		this.#backupNote(`Restored the backup of ${r.data.restored}. The plugin is restarting; this page catches up in a few seconds.`);
		setTimeout(() => this.#refresh(), 15_000);
	}

	async #saveNetwork(action, params, form, said) {
		const note = this.shadowRoot.getElementById('net-note');
		const r = await this.#host.action(action, params);
		note.textContent = r.ok ? said : r.error;
		note.className = r.ok ? 'hc-small' : 'error';
		if (r.ok) {
			form.reset();
			this.#refresh();
		}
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
			else after?.(r.data);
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
					if (!d.available) return this.#notes.set(nodeId, { text: 'Its firmware is up to date.' });
					const ok = await h.ui.confirm({
						title: `Update ${n.name} to ${d.version_string}?`,
						body: 'It keeps working while the update downloads, and restarts at the end.',
						go: 'Update',
					});
					if (!ok) return this.#notes.set(nodeId, { text: `Firmware ${d.version_string} is available.` });
					const r = await h.action('update_firmware', { node_id: nodeId, version: d.version });
					this.#notes.set(nodeId, r.ok ? { text: `Updating to ${d.version_string}.` } : { error: true, text: r.error });
					this.#drawNodes();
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
					this.#refresh();
				});
			}
		}
	}
}

customElements.define('hc-matter-page', MatterPage);
