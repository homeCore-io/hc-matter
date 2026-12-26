// What hc-matter's two screens share: escaping, and the styles the app's
// parts leave open.

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const STYLE = `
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
.provides { display: grid; gap: var(--space-1, 4px); }
.provides .hc-list { border: 1px solid var(--line); border-radius: var(--r-m); }
.line { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; }
.line .node-name { font-size: inherit; }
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
.hc-notice-text .hc-small { display: block; }
#notice:empty, #status:empty, #older:empty { display: none; }
#status { display: grid; gap: var(--space-3, 12px); }
.node-name { padding: 0; border: 0; background: none; color: inherit; font: inherit; font-size: var(--text-row); font-weight: 600; text-align: left; overflow-wrap: anywhere; cursor: pointer; }
.node-name:hover { text-decoration: underline; }
`;

/** Where the plugin's own Devices tab is, narrowed to a chip when one is given. */
export const devicesHref = (host, chip) =>
	`/settings/plugins/${encodeURIComponent(host.pluginId)}?tab=devices${chip ? `&show=${encodeURIComponent(chip)}` : ''}`;
