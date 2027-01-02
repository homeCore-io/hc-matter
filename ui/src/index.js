// hc-matter's screens. Importing this defines the custom elements its
// manifest names: the page's Overview (plugin.page, here) and its Devices tab
// (plugin.devices, devices.js).
//
// Overview: is Matter working and what needs a look, sharing homeCore's
// devices with other apps through the bridge, the backup, and the networks
// for new devices. The paired devices, and pairing one, are on Devices.
//
// Everything goes through the plugin's own actions (src/admin.ts in the
// plugin) via `host` (core/sdk/ui/index.d.ts): nothing here talks Matter.

import './devices.js';
import { STYLE, devicesHref, esc } from './common.js';
import { devicesKey, filterCandidates, joinPieces, sha256Hex, formatManualCode, qrSvg, vendorName, waiting } from './lib.js';

class MatterPage extends HTMLElement {
	#host;
	#stopDevices;
	#nodes = [];
	#status = null;
	#refreshing = null;
	#again = null; // the next look while something is still starting
	#bridge = null;
	#candidates = [];
	#bridgeNote = null;
	#bridgeBusy = false;
	#nodesError = null;
	#nodesRead = false;
	#older = false; // an app without the Devices tab's own screen: the devices are drawn below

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
	 * A device's name, room or availability changed: the figures and the
	 * bridge's list show them. Only those: a reading (a power-metering plug's,
	 * every few seconds) changes nothing here, and asking the plugin again on
	 * each one was a storm.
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
		// Put back on the page after being taken off: follow the devices again,
		// and catch up on what changed meanwhile.
		if (this.#host && !this.#stopDevices) {
			this.#follow();
			this.#refresh();
		}
	}
	disconnectedCallback() {
		clearTimeout(this.#refreshing);
		this.#refreshing = null;
		clearTimeout(this.#again);
		this.#again = null;
		this.#stopDevices?.();
		this.#stopDevices = undefined;
	}

	// ── Data ─────────────────────────────────────────────────────────────

	async #refresh() {
		const h = this.#host;
		const [status, nodes] = await Promise.all([h.action('server_status'), h.action('nodes')]);
		this.#status = status.ok ? status.data : { connected: false, error: status.error };
		if (nodes.ok) this.#nodes = nodes.data.nodes ?? [];
		// An empty list from a plugin still reading it is not "nothing paired".
		if (nodes.ok) this.#nodesRead = nodes.data.reading !== true;
		// Kept as last read, and said: not a list that quietly stops changing.
		this.#nodesError = nodes.ok ? null : nodes.error;
		this.#drawStatus();
		await this.#refreshBridge();
		// Nothing tells the page when the Matter server or the bridge is up:
		// look again while one is not, or "starting" stays for good.
		clearTimeout(this.#again);
		this.#again = this.isConnected && waiting(this.#status, this.#bridge) ? setTimeout(() => this.#refresh(), 5000) : null;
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
				<div id="older"></div>
			</div>`;
		const $ = (id) => this.shadowRoot.getElementById(id);
		// TRANSITION(plugin-devices-tab): remove with the app-before-0.1.125 fallback.
		// An app from before the Devices tab took a plugin's own screen: pairing
		// and the paired devices would be nowhere, so they stay here.
		this.#older = !customElements.get('hc-list-tools');
		if (this.#older) {
			const devices = document.createElement('hc-matter-devices');
			devices.host = this.#host;
			$('older').append(devices);
		}
		$('status').addEventListener('click', (e) => {
			const go = e.target.closest('[data-go]');
			if (go) this.#host.ui.navigate(devicesHref(this.#host, go.dataset.go));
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
			stat('Paired devices', n || this.#nodesRead ? n : 'Reading', n ? (silent ? `${silent} not answering` : 'All answering') : this.#nodesRead ? 'Nothing paired yet' : 'From the Matter server', silent > 0),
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
		const out = [];
		if (!s?.connected) {
			const failing = s?.problem === 'failing';
			out.push(`<div class="hc-notice${failing ? ' bad' : ''}" role="status"><span class="hc-notice-text">
				<strong>${failing ? 'The Matter server keeps stopping' : 'The Matter server is starting'}</strong>
				<span class="hc-small">${esc(s?.error ?? (failing ? "See the plugin's log, and its notices above." : 'This takes a few seconds.'))}</span></span></div>`);
		} else if (s.allow_test_devices) {
			out.push('<div class="hc-notice" role="status"><span class="hc-notice-text"><strong>Test devices allowed</strong><span class="hc-small">Devices without a production certificate can be paired.</span></span></div>');
		}
		// Kept as last read, and said: not figures that quietly stop changing.
		if (this.#nodesError) {
			out.push(`<div class="hc-notice bad" role="alert"><span class="hc-notice-text"><strong>Could not read the paired devices</strong><span class="hc-small">${esc(this.#nodesError)} The figures above are as last read.</span></span></div>`);
		}
		// What needs a look, with the way to it. The devices themselves are on Devices.
		const silent = this.#nodes.filter((n) => !n.available);
		if (silent.length) {
			const names = silent.slice(0, 3).map((n) => n.name).join(', ');
			out.push(`<div class="hc-notice bad" role="status"><span class="hc-notice-text"><strong>${silent.length === 1 ? '1 paired device is not answering' : `${silent.length} paired devices are not answering`}</strong>
				<span class="hc-small">${esc(names)}${silent.length > 3 ? ` and ${silent.length - 3} more` : ''}</span></span>
				${this.#older ? '' : `<button class="hc-btn small" data-go="silent">${silent.length === 1 ? 'See it' : 'See them'}</button>`}</div>`);
		}
		if (this.#nodesRead && !this.#nodes.length) {
			out.push(`<div class="hc-notice" role="status"><span class="hc-notice-text"><strong>Nothing paired yet</strong>
				<span class="hc-small">Pair a device with its setup code ${this.#older ? 'below' : 'on Devices'}.</span></span>
				${this.#older ? '' : '<button class="hc-btn small go" data-go="">Pair a device</button>'}</div>`);
		}
		el.innerHTML = out.join('');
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

	// ── Doing ────────────────────────────────────────────────────────────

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
}

if (!customElements.get('hc-matter-page')) customElements.define('hc-matter-page', MatterPage);
