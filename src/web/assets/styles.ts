export const APP_CSS = `
:root {
  color-scheme: light;
  --bg: #f6f7f9;
  --surface: #ffffff;
  --surface-2: #f9fafb;
  --surface-3: #f1f3f6;
  --sidebar-bg: #fbfcfd;
  --text: #111827;
  --text-2: #4b5563;
  --text-3: #8b95a5;
  --border: #e5e7eb;
  --border-strong: #d1d5db;
  --primary: #4f46e5;
  --primary-hover: #4338ca;
  --primary-soft: rgba(79, 70, 229, 0.09);
  --green: #0f766e;
  --green-soft: rgba(15, 118, 110, 0.1);
  --blue: #2563eb;
  --blue-soft: rgba(37, 99, 235, 0.1);
  --amber: #b45309;
  --amber-soft: rgba(180, 83, 9, 0.11);
  --red: #dc2626;
  --red-soft: rgba(220, 38, 38, 0.09);
  --purple: #6d28d9;
  --purple-soft: rgba(109, 40, 217, 0.1);
  --radius: 10px;
  --radius-sm: 7px;
  --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.04);
  --shadow-md: 0 8px 24px rgba(15, 23, 42, 0.08);
  --shadow-lg: 0 20px 48px rgba(15, 23, 42, 0.16);
  --focus: 0 0 0 3px rgba(79, 70, 229, 0.18);
  --sidebar-w: 244px;
  --inspector-w: 580px;
}

:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0b0e14;
  --surface: #111620;
  --surface-2: #151c28;
  --surface-3: #1c2536;
  --sidebar-bg: #0e121b;
  --text: #f1f5f9;
  --text-2: #9aa6ba;
  --text-3: #64748b;
  --border: #1e293b;
  --border-strong: #334155;
  --primary: #818cf8;
  --primary-hover: #969ffa;
  --primary-soft: rgba(129, 140, 248, 0.14);
  --green: #34d399;
  --green-soft: rgba(52, 211, 153, 0.14);
  --blue: #60a5fa;
  --blue-soft: rgba(96, 165, 250, 0.14);
  --amber: #fbbf24;
  --amber-soft: rgba(251, 191, 36, 0.14);
  --red: #f87171;
  --red-soft: rgba(248, 113, 113, 0.14);
  --purple: #c084fc;
  --purple-soft: rgba(192, 132, 252, 0.14);
  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.3);
  --shadow-md: 0 10px 28px rgba(0, 0, 0, 0.42);
  --shadow-lg: 0 24px 60px rgba(0, 0, 0, 0.62);
  --focus: 0 0 0 3px rgba(129, 140, 248, 0.24);
}

* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; background: var(--bg); color: var(--text); }
body {
  font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 13px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
  font-feature-settings: "cv02", "cv03", "cv04", "cv11";
}
button, input, select, textarea { font: inherit; color: inherit; }
a { color: inherit; text-decoration: none; }
code, pre, .mono, .m {
  font-family: ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
}
.num, .kpi-count, .nav-badge, .proj-metrics, .pulse-meta, td[data-num], .stat-value {
  font-variant-numeric: tabular-nums;
}
.icon {
  width: 15px; height: 15px; flex: 0 0 auto;
  fill: none; stroke: currentColor; stroke-width: 1.75;
  stroke-linecap: round; stroke-linejoin: round;
}
[hidden] { display: none !important; }
:focus-visible { outline: none; box-shadow: var(--focus); }

.skip-link {
  position: fixed; left: 12px; top: -60px; z-index: 400;
  padding: 8px 12px; border-radius: var(--radius-sm);
  background: var(--primary); color: #fff; font-weight: 600;
}
.skip-link:focus { top: 12px; }

/* Workspace shell */
.workspace {
  display: grid;
  grid-template-columns: var(--sidebar-w) minmax(0, 1fr);
  min-height: 100vh;
}

/* Sidebar */
.sidebar {
  position: sticky;
  top: 0;
  height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--sidebar-bg);
  border-right: 1px solid var(--border);
  overflow: hidden;
  z-index: 60;
}
.sidebar-head {
  height: 52px;
  padding: 0 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.brand {
  display: flex;
  align-items: center;
  gap: 9px;
  font-weight: 700;
  font-size: 14px;
  letter-spacing: -0.02em;
}
.brand-mark {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  background: var(--primary);
  color: #fff;
}
.brand-mark .icon { width: 16px; height: 16px; }
.icon-btn.sidebar-close, .icon-btn.menu-btn { display: none; }

.sidebar-nav {
  padding: 10px 8px 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 0 0 auto;
}
.nav-item {
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  gap: 9px;
  color: var(--text-2);
  font-weight: 550;
  font-size: 13px;
  transition: background 0.12s ease, color 0.12s ease;
}
.nav-item .icon { width: 15px; height: 15px; color: var(--text-3); flex: 0 0 auto; }
.nav-item:hover { background: var(--surface-3); color: var(--text); }
.nav-item.active { background: var(--primary-soft); color: var(--primary); font-weight: 620; }
.nav-item.active .icon { color: var(--primary); }
.nav-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav-badges { display: inline-flex; align-items: center; gap: 4px; }
.nav-badge {
  min-width: 18px; height: 18px; padding: 0 5px;
  border-radius: 999px; font-size: 11px; font-weight: 650;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--surface-3); color: var(--text-2);
}
.nav-badge.blue { background: var(--blue-soft); color: var(--blue); }
.nav-badge.red { background: var(--red-soft); color: var(--red); }
.health-dot-inline {
  width: 7px; height: 7px; border-radius: 50%; background: var(--green); flex: 0 0 auto;
}
.health-dot-inline.degraded { background: var(--red); box-shadow: 0 0 0 3px var(--red-soft); }

.sidebar-section-head {
  padding: 10px 14px 5px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  font-weight: 650;
  color: var(--text-3);
  letter-spacing: 0.04em;
  text-transform: uppercase;
  flex: 0 0 auto;
}
.project-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 2px 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.project-item {
  padding: 6px 9px;
  border-radius: var(--radius-sm);
  display: flex;
  flex-direction: column;
  gap: 3px;
  color: var(--text-2);
  border: 1px solid transparent;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.project-item:hover { background: var(--surface-3); color: var(--text); }
.project-item.active {
  background: var(--surface);
  border-color: var(--border);
  color: var(--text);
  box-shadow: var(--shadow-sm);
}
.proj-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.proj-name {
  font-weight: 560;
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.proj-total { font-size: 11px; color: var(--text-3); flex: 0 0 auto; }
.proj-metrics {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--text-3);
}
.proj-slot {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 24px;
  font-weight: 560;
}
.proj-slot::before {
  content: "";
  width: 5.5px;
  height: 5.5px;
  border-radius: 50%;
  flex: 0 0 auto;
  background: var(--text-3);
}
.proj-slot.running { color: var(--blue); }
.proj-slot.running::before { background: var(--blue); }
.proj-slot.pending { color: var(--text-2); }
.proj-slot.pending::before { background: var(--text-3); }
.proj-slot.failed { color: var(--red); }
.proj-slot.failed::before { background: var(--red); }
.proj-slot.is-zero { opacity: 0.4; font-weight: 450; color: var(--text-3); }
.proj-pill { display: inline-flex; align-items: center; gap: 3px; }
.proj-pill.running { color: var(--blue); font-weight: 600; }
.proj-pill.failed { color: var(--red); font-weight: 600; }
.proj-pill.rate { margin-left: auto; color: var(--green); font-weight: 560; }
.proj-pill.rate.warn { color: var(--amber); }
.proj-pill.rate.muted-rate { color: var(--text-3); font-weight: 500; }

.sidebar-foot {
  flex: 0 0 auto;
  border-top: 1px solid var(--border);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 9px;
  background: var(--sidebar-bg);
}
.pulse-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
}
.pulse-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
}
.pulse-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  color: var(--text);
}
.pulse-dot {
  width: 7px; height: 7px; border-radius: 50%;
  background: var(--green);
  box-shadow: 0 0 0 3px var(--green-soft);
}
.pulse-dot.degraded { background: var(--red); box-shadow: 0 0 0 3px var(--red-soft); }
.pulse-dot.reconnecting { background: var(--amber); box-shadow: 0 0 0 3px var(--amber-soft); animation: pulse 1.2s ease-in-out infinite; }
.pulse-dot.offline { background: var(--text-3); box-shadow: none; }
.pulse-box.is-reconnecting { border-color: color-mix(in srgb, var(--amber) 45%, var(--border)); }
.pulse-meta { color: var(--text-2); font-weight: 600; }
.pulse-bar {
  height: 4px; border-radius: 999px;
  background: var(--surface-3); overflow: hidden;
}
.pulse-bar-fill {
  height: 100%; border-radius: 999px;
  background: var(--primary);
  transition: width 0.25s ease;
}

.sidebar-controls {
  display: flex;
  align-items: center;
  gap: 6px;
}
.sidebar-select-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
}
.sidebar-select-wrap .icon {
  position: absolute; left: 8px; width: 13px; height: 13px;
  color: var(--text-3); pointer-events: none;
}
.sidebar-select-wrap select {
  width: 100%; height: 28px;
  padding: 0 18px 0 25px;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface); color: var(--text-2);
  font-size: 11.5px; appearance: none; cursor: pointer;
  text-overflow: ellipsis;
}
.sidebar-select-wrap select:hover {
  border-color: var(--border-strong);
  color: var(--text);
}

/* Main area */
.main-area {
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  transition: padding-right 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}
.topbar {
  position: sticky;
  top: 0;
  z-index: 40;
  height: 52px;
  padding: 0 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: nowrap;
  background: color-mix(in srgb, var(--surface) 92%, transparent);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--border);
}
.topbar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
  overflow: hidden;
}
.topbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  margin-left: auto;
}
.status-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}
.status-strip {
  display: flex;
  align-items: center;
  gap: 5px;
  overflow-x: auto;
  flex-wrap: nowrap;
  scrollbar-width: none;
  padding: 2px 0;
  min-width: 0;
}
.status-strip::-webkit-scrollbar { display: none; }
.toolbar-selects {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.kpi-pill.is-zero { background: var(--surface-2); border-color: var(--border); color: var(--text-2); }
.kpi-pill.is-zero .kpi-dot { opacity: 0.55; }
.kpi-pill.is-zero:hover { background: var(--surface); border-color: var(--border-strong); color: var(--text); }
.menu-btn { display: none; }
.view-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.02em;
  white-space: nowrap;
}
.kpi-strip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.kpi-pill {
  height: 26px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 560;
  white-space: nowrap;
  flex: 0 0 auto;
  cursor: pointer;
  transition: border-color 0.12s ease, background 0.12s ease, color 0.12s ease, opacity 0.12s ease;
}
.kpi-pill:hover { border-color: var(--border-strong); color: var(--text); }
.kpi-pill.active {
  border-color: color-mix(in srgb, var(--primary) 45%, var(--border));
  background: var(--primary-soft);
  color: var(--primary);
}
.kpi-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--text-3); }
.kpi-dot.blue { background: var(--blue); }
.kpi-dot.green { background: var(--green); }
.kpi-dot.amber { background: var(--amber); }
.kpi-dot.red { background: var(--red); }
.kpi-count { font-weight: 680; font-size: 11.5px; }

.search-wrap {
  position: relative;
  width: 230px;
}
.search-wrap .icon {
  position: absolute; left: 9px; top: 50%; transform: translateY(-50%);
  width: 14px; height: 14px; color: var(--text-3); pointer-events: none;
}
.search-wrap input {
  width: 100%; height: 30px;
  padding: 0 28px 0 29px;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface-2); font-size: 12.5px; outline: none;
}
.search-wrap input:focus { border-color: var(--primary); background: var(--surface); box-shadow: var(--focus); }
.kbd-hint {
  position: absolute; right: 7px; top: 50%; transform: translateY(-50%);
  padding: 1px 5px; border: 1px solid var(--border); border-radius: 4px;
  font-size: 10px; color: var(--text-3); pointer-events: none;
}
.compact-select {
  height: 30px; padding: 0 8px;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface); color: var(--text-2);
  font-size: 12px; outline: none; cursor: pointer;
}
.compact-select:focus { border-color: var(--primary); box-shadow: var(--focus); }

.content-body {
  padding: 16px 20px 80px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

/* Active filter banner */
.scope-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--text-2);
}
.scope-tag {
  display: inline-flex; align-items: center; gap: 6px;
  height: 24px; padding: 0 8px; border-radius: 6px;
  background: var(--primary-soft); color: var(--primary); font-weight: 600;
}
.scope-tag a { opacity: 0.75; }
.scope-tag a:hover { opacity: 1; }

/* Buttons */
.btn {
  height: 30px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.btn:hover { background: var(--surface-3); border-color: var(--border-strong); color: var(--text); }
.btn:disabled { opacity: 0.48; cursor: not-allowed; }
.btn .icon { width: 13.5px; height: 13.5px; }
.btn-xs { height: 26px; padding: 0 8px; font-size: 11.5px; }
.btn-primary {
  background: var(--primary); border-color: var(--primary); color: #fff;
}
.btn-primary:hover { background: var(--primary-hover); border-color: var(--primary-hover); color: #fff; }
.btn-danger { color: var(--red); }
.btn-danger:hover { background: var(--red-soft); border-color: color-mix(in srgb, var(--red) 45%, var(--border)); color: var(--red); }
.btn-warning:hover { background: var(--amber-soft); border-color: color-mix(in srgb, var(--amber) 45%, var(--border)); color: var(--amber); }
.icon-btn {
  width: 30px; height: 30px; padding: 0;
  border-radius: var(--radius-sm); border: 1px solid var(--border);
  background: var(--surface); color: var(--text-2);
  display: grid; place-items: center; cursor: pointer;
}
.icon-btn-xs { width: 26px; height: 26px; }
.icon-btn-xs .icon { width: 13.5px; height: 13.5px; }
.link-btn {
  padding: 0; border: 0; background: transparent;
  color: var(--text); font-weight: 600; font-size: 12.5px;
  cursor: pointer; text-align: left;
}
.link-btn:hover { color: var(--primary); text-decoration: underline; }
.icon-btn:hover { background: var(--surface-3); color: var(--text); }
.icon-btn .icon { width: 15px; height: 15px; }
.icon-btn.refreshing .icon { animation: spin 0.7s linear infinite; }
.icon-btn.sidebar-close, .icon-btn.menu-btn { display: none; }

/* Panels & Tables */
.panel {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
}
.panel-head {
  min-height: 44px;
  padding: 0 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border-bottom: 1px solid var(--border);
}
.panel-head h2, .panel-head h3 { margin: 0; font-size: 13px; font-weight: 660; }
.table-wrap { width: 100%; overflow-x: auto; }
table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 12.5px; }
th {
  height: 36px; padding: 0 12px;
  text-align: left; font-size: 11px; font-weight: 650;
  color: var(--text-3); background: var(--surface-2);
  border-bottom: 1px solid var(--border);
  text-transform: uppercase; letter-spacing: 0.04em; white-space: nowrap;
}
:root[lang^="zh"] th,
:root[lang^="zh"] .sidebar-section-head,
:root[lang^="zh"] .detail-label {
  text-transform: none;
  letter-spacing: 0;
}
td {
  padding: 7px 11px;
  border-bottom: 1px solid var(--border);
  vertical-align: middle;
}
tbody tr:last-child td { border-bottom: 0; }
tbody tr[data-task-row], tbody tr[data-run-row], tbody tr[data-template-row] {
  cursor: pointer;
  transition: background 0.1s ease;
}
tbody tr[data-task-row]:hover, tbody tr[data-run-row]:hover, tbody tr[data-template-row]:hover {
  background: var(--surface-2);
}
tbody tr.row-focused { background: var(--surface-2); box-shadow: inset 2px 0 0 var(--text-3); }
tbody tr.row-selected { background: var(--primary-soft) !important; }
tbody tr.row-selected.row-focused { box-shadow: inset 2px 0 0 var(--primary); }
tbody tr.row-active {
  background: color-mix(in srgb, var(--primary-soft) 80%, var(--surface)) !important;
  box-shadow: inset 3px 0 0 var(--primary);
}
.col-check { width: 28px; padding-right: 2px; }
.col-check input { cursor: pointer; accent-color: var(--primary); }
.col-id { width: 52px; padding-left: 6px; color: var(--text-3); font-variant-numeric: tabular-nums; }
.col-actions { width: 1%; white-space: nowrap; text-align: right; }

.task-title-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.badge.mobile-status-badge { display: none; }
.task-name {
  font-weight: 620; color: var(--text);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 420px;
}
.task-prompt {
  margin-top: 2px; max-width: 520px;
  color: var(--text-2); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.task-error-line {
  margin-top: 3px; max-width: 520px;
  color: var(--red); font-size: 11.5px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.task-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; margin-top: 4px; }

.tag {
  display: inline-flex; align-items: center; gap: 4px;
  height: 20px; max-width: 170px; padding: 0 7px;
  border-radius: 5px; border: 1px solid var(--border);
  background: var(--surface-2); color: var(--text-2);
  font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.tag.warn { border-color: color-mix(in srgb, var(--amber) 35%, var(--border)); background: var(--amber-soft); color: var(--amber); }
.tag.dep { border-color: color-mix(in srgb, var(--primary) 30%, var(--border)); background: var(--primary-soft); color: var(--primary); }
.tag.t-cron { color: var(--purple); }
.tag.t-recurring { color: var(--blue); }
.tag.t-delayed { color: var(--amber); }

.badge {
  display: inline-flex; align-items: center; gap: 5px;
  height: 22px; padding: 0 8px; border-radius: 999px;
  font-size: 11px; font-weight: 650; white-space: nowrap;
}
.badge::before { content: ""; width: 5.5px; height: 5.5px; border-radius: 50%; background: currentColor; }
.b-pending { color: var(--text-2); background: var(--surface-3); }
.b-running { color: var(--blue); background: var(--blue-soft); }
.b-running::before { animation: pulse 1.6s ease-in-out infinite; }
.b-done { color: var(--green); background: var(--green-soft); }
.b-failed { color: var(--amber); background: var(--amber-soft); }
.rb-failed { color: var(--red); background: var(--red-soft); }
.b-dead_letter { color: var(--red); background: var(--red-soft); }
.b-cancelled, .b-unknown { color: var(--text-3); background: var(--surface-3); }
.status-sub { margin-top: 3px; font-size: 11px; color: var(--text-3); font-variant-numeric: tabular-nums; }

.muted { color: var(--text-2); }
.faint { color: var(--text-3); }
.small { font-size: 11.5px; }

/* Row actions + overflow menu */
.row-actions { display: inline-flex; align-items: center; justify-content: flex-end; gap: 4px; }
.run-actions .action-slot-log { display: inline-flex; min-width: 44px; justify-content: flex-end; }
.run-actions .action-slot-icon { display: inline-flex; width: 26px; justify-content: center; }
.menu-wrap { position: relative; }
.menu-dropdown {
  position: absolute; right: 0; top: calc(100% + 4px); z-index: 80;
  min-width: 136px; padding: 4px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--surface); box-shadow: var(--shadow-md);
  display: flex; flex-direction: column; gap: 1px;
}
.menu-dropdown.menu-floating {
  position: fixed; right: auto; top: 0; left: 0; z-index: 160;
  max-height: calc(100vh - 16px); overflow-y: auto;
}
.menu-item {
  height: 30px; padding: 0 9px; border: 0; border-radius: 6px;
  background: transparent; color: var(--text-2);
  display: flex; align-items: center; gap: 7px;
  font-size: 12px; font-weight: 540; cursor: pointer; text-align: left; width: 100%;
}
.menu-item:hover { background: var(--surface-3); color: var(--text); }
.menu-item.danger { color: var(--red); }
.menu-item.danger:hover { background: var(--red-soft); }
.menu-item .icon { width: 13.5px; height: 13.5px; }

/* Floating batch action bar */
.batch-bar {
  position: fixed;
  left: calc(var(--sidebar-w) + (100vw - var(--sidebar-w)) / 2);
  bottom: 20px;
  transform: translateX(-50%);
  z-index: 90;
  padding: 7px 10px 7px 14px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  display: flex;
  align-items: center;
  gap: 8px;
}
.batch-count { font-size: 12px; font-weight: 660; color: var(--text); padding-right: 4px; }

/* Pagination & Empty state */
.pagination {
  display: flex; align-items: center; justify-content: center; gap: 10px;
  padding: 4px 0;
}
.pagination .summary { font-size: 12px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.empty-state {
  min-height: 200px; padding: 32px;
  display: grid; place-items: center; text-align: center;
}
.empty-icon {
  width: 40px; height: 40px; margin: 0 auto 10px;
  border-radius: 10px; display: grid; place-items: center;
  background: var(--surface-3); color: var(--text-3);
}
.empty-icon .icon { width: 20px; height: 20px; }
.empty-state h3 { margin: 0; font-size: 13.5px; font-weight: 620; color: var(--text-2); }
.empty-actions { margin-top: 12px; display: flex; align-items: center; justify-content: center; gap: 8px; }

/* Right Inspector Drawer (Linear-style non-modal on desktop) */
.inspector-backdrop {
  position: fixed; inset: 0; z-index: 120;
  background: rgba(8, 12, 20, 0.32);
  opacity: 0; pointer-events: none; transition: opacity 0.16s ease;
}
.inspector-backdrop.open { opacity: 1; pointer-events: auto; }
@media (min-width: 861px) {
  .inspector-backdrop { display: none; }
}
@media (min-width: 1120px) {
  body.inspector-open .main-area { padding-right: var(--inspector-w); }
  body.inspector-open .batch-bar {
    left: calc(var(--sidebar-w) + (100vw - var(--sidebar-w) - var(--inspector-w)) / 2);
  }
}
.inspector {
  position: fixed; top: 0; right: 0; bottom: 0; z-index: 130;
  width: min(var(--inspector-w), 100vw);
  background: var(--surface);
  border-left: 1px solid var(--border);
  box-shadow: var(--shadow-lg);
  display: flex; flex-direction: column;
  transform: translateX(100%);
  transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}
.inspector.open { transform: translateX(0); }
.inspector-head {
  padding: 14px 16px 12px;
  border-bottom: 1px solid var(--border);
  display: flex; flex-direction: column; gap: 10px;
}
.inspector-title-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.inspector-title-group { display: flex; align-items: center; gap: 8px; min-width: 0; }
.inspector-title-group h2 {
  margin: 0; font-size: 14.5px; font-weight: 700;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.inspector-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; width: 100%; }
.inspector-actions .menu-wrap { margin-left: auto; }
.inspector-tabs {
  display: flex; gap: 2px; padding: 0 16px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
}
.inspector-tab {
  height: 36px; padding: 0 12px;
  border: 0; border-bottom: 2px solid transparent;
  background: transparent; color: var(--text-2);
  font-size: 12.5px; font-weight: 600; cursor: pointer;
  display: inline-flex; align-items: center; gap: 6px;
}
.inspector-tab:hover { color: var(--text); }
.inspector-tab.active { color: var(--primary); border-bottom-color: var(--primary); }
.live-pill {
  height: 18px; padding: 0 6px; border-radius: 999px;
  background: var(--blue-soft); color: var(--blue);
  font-size: 10px; font-weight: 700; display: inline-flex; align-items: center; gap: 4px;
}
.live-pill::before { content: ""; width: 5px; height: 5px; border-radius: 50%; background: currentColor; animation: pulse 1.4s infinite; }

.inspector-body {
  flex: 1; min-height: 0; overflow-y: auto;
  padding: 16px; display: flex; flex-direction: column; gap: 14px;
}
.detail-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.detail-item {
  min-width: 0; padding: 9px 11px;
  border: 1px solid var(--border); border-radius: 8px; background: var(--surface-2);
}
.detail-item.wide { grid-column: 1 / -1; }
.detail-label { font-size: 10.5px; font-weight: 650; color: var(--text-3); margin-bottom: 3px; text-transform: uppercase; letter-spacing: 0.03em; }
.detail-value { font-size: 12.5px; color: var(--text); overflow-wrap: anywhere; }
.detail-value.long { max-height: 220px; margin: 0; overflow: auto; white-space: pre-wrap; }
.inspector-skeleton { display: flex; flex-direction: column; gap: 10px; }
.skel-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.skel-block {
  height: 54px; border-radius: 8px; border: 1px solid var(--border);
  background: var(--surface-2); animation: pulse 1.2s ease-in-out infinite;
}
.skel-block.wide { grid-column: 1 / -1; height: 92px; }

/* Dependency strip */
.dep-strip {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-2);
}
.dep-node {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 4px 8px; border-radius: 6px;
  border: 1px solid var(--border); background: var(--surface);
  font-size: 11.5px; font-weight: 560; cursor: pointer;
}
.dep-node.current { border-color: var(--primary); background: var(--primary-soft); color: var(--primary); cursor: default; }
.dep-arrow { color: var(--text-3); font-size: 12px; }

/* Run log / metrics / tool timeline */
.log-metrics {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
}
.metric-chip {
  height: 24px; padding: 0 8px; border-radius: 6px;
  border: 1px solid var(--border); background: var(--surface-2);
  font-size: 11.5px; color: var(--text-2);
  display: inline-flex; align-items: center; gap: 5px;
  font-variant-numeric: tabular-nums;
}
.metric-chip strong { color: var(--text); font-weight: 660; }
.log-section { display: flex; flex-direction: column; gap: 6px; min-width: 0; max-width: 100%; }
.log-section-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  font-size: 11.5px; font-weight: 660; color: var(--text-2);
}
.log-pre {
  margin: 0; padding: 11px 12px;
  min-width: 0; max-width: 100%;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--surface-2); color: var(--text);
  font-size: 12px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere;
  max-height: 360px; overflow: auto;
}
.log-pre.mono { font-size: 11px; color: var(--text-2); }
.log-pre.command { white-space: pre; overflow-wrap: normal; word-break: normal; overflow-x: auto; max-width: 100%; }
.log-pre.error { color: var(--red); background: var(--red-soft); border-color: color-mix(in srgb, var(--red) 30%, var(--border)); }
.log-root-cause {
  min-width: 0; max-width: 100%;
  padding: 7px 11px; border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--red) 30%, var(--border));
  background: var(--red-soft); color: var(--red);
  font-size: 12px; font-weight: 560;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.log-stream-box {
  margin: 0; padding: 12px;
  min-width: 0; max-width: 100%;
  border-radius: 8px; background: #0c111b; color: #dbe5f3;
  font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
  font-size: 11.5px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere;
  max-height: 360px; overflow: auto;
}
.tool-timeline { display: flex; flex-direction: column; gap: 5px; min-width: 0; max-width: 100%; }
.tool-row {
  min-width: 0; max-width: 100%;
  padding: 7px 10px; border: 1px solid var(--border); border-radius: 7px;
  background: var(--surface-2); display: flex; flex-direction: column; gap: 3px;
}
.tool-row.error { border-color: color-mix(in srgb, var(--red) 35%, var(--border)); background: var(--red-soft); }
.tool-row-top { display: flex; align-items: center; gap: 7px; font-size: 12px; min-width: 0; }
.tool-name { font-weight: 650; }
.tool-summary { flex: 1; min-width: 0; color: var(--text-2); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tool-dur { color: var(--text-3); font-size: 11px; font-variant-numeric: tabular-nums; }
.tool-err { color: var(--red); font-size: 11.5px; }

.history-list { display: flex; flex-direction: column; gap: 6px; }
.history-item {
  padding: 9px 11px; border: 1px solid var(--border); border-radius: 8px;
  background: var(--surface-2); display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.history-item:hover { border-color: var(--border-strong); }
.detail-raw, .raw-log { border-top: 1px solid var(--border); padding-top: 10px; min-width: 0; max-width: 100%; }
.detail-raw summary, .raw-log summary {
  cursor: pointer; font-size: 12px; font-weight: 620; color: var(--text-2);
}
.json-view {
  margin: 8px 0 0; padding: 12px; max-height: 320px; overflow: auto;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--surface-2); color: var(--text-2);
  font-size: 11px; white-space: pre-wrap; overflow-wrap: anywhere;
}

/* Inline log row on /runs */
.run-log-row td { padding: 0 12px 12px; background: var(--surface-2); max-width: 0; }
.inline-log-panel {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  contain: inline-size;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--surface); padding: 12px;
  display: flex; flex-direction: column; gap: 10px;
}

/* System page */
.health-grid {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px;
}
.health-card {
  padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--radius);
  background: var(--surface); display: flex; flex-direction: column; gap: 6px;
}
.health-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.health-card-name { font-weight: 660; font-size: 13px; }
.health-card-meta { display: flex; justify-content: space-between; font-size: 11.5px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.health-card-err { font-size: 11px; color: var(--red); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.settings-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.settings-card {
  padding: 14px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface);
}
.settings-title {
  margin: 0 0 12px; display: flex; align-items: center; justify-content: space-between;
  gap: 8px; font-size: 13px; font-weight: 680;
}
.settings-title > span:first-child { display: inline-flex; align-items: center; gap: 7px; }
.settings-title .icon { width: 15px; height: 15px; color: var(--primary); }
.card-health {
  display: inline-flex; align-items: center; gap: 6px;
  font-size: 11px; font-weight: 500;
}
.card-health-time { color: var(--text-3); font-variant-numeric: tabular-nums; }
.health-fail-pill {
  padding: 1px 6px; border-radius: 999px;
  background: var(--red-soft); color: var(--red); font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.sub-health-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  margin: 12px 0 6px; padding-top: 10px; border-top: 1px solid var(--border);
}
.sub-health-label { font-size: 12px; font-weight: 640; color: var(--text); }
.input-unit.no-unit input { padding-right: 9px; }
.field {
  display: grid; grid-template-columns: minmax(0, 1fr) 114px; align-items: center;
  gap: 10px; margin: 9px 0;
}
.field label { color: var(--text-2); font-size: 12px; }
.runtime-diff { display: block; font-size: 10.5px; color: var(--amber); margin-top: 2px; font-variant-numeric: tabular-nums; }
.input-unit { position: relative; }
.input-unit input {
  width: 100%; height: 32px; padding: 0 38px 0 9px;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface-2); outline: none; font-variant-numeric: tabular-nums;
}
.input-unit input:focus { border-color: var(--primary); background: var(--surface); box-shadow: var(--focus); }
.input-unit span {
  position: absolute; right: 8px; top: 50%; transform: translateY(-50%);
  color: var(--text-3); font-size: 10.5px; pointer-events: none;
}
.switch-field {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; margin: 9px 0; color: var(--text-2); font-size: 12px;
}
.switch { position: relative; width: 38px; height: 22px; flex: 0 0 auto; }
.switch input { position: absolute; opacity: 0; }
.switch span {
  position: absolute; inset: 0; border-radius: 999px;
  background: var(--surface-3); border: 1px solid var(--border-strong); cursor: pointer; transition: 0.16s ease;
}
.switch span::after {
  content: ""; position: absolute; width: 16px; height: 16px; left: 2px; top: 2px;
  border-radius: 50%; background: var(--surface); box-shadow: 0 1px 2px rgba(0,0,0,0.2); transition: transform 0.16s ease;
}
.switch input:checked + span { background: var(--primary); border-color: var(--primary); }
.switch input:checked + span::after { transform: translateX(16px); }
.save-row {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  margin-top: 12px;
}
.info-list { padding: 2px 14px; }
.info-row {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  padding: 10px 0; border-bottom: 1px solid var(--border); font-size: 12.5px;
}
.info-row:last-child { border-bottom: 0; }
.danger-card {
  padding: 14px; border-radius: var(--radius);
  border: 1px solid color-mix(in srgb, var(--red) 35%, var(--border));
  background: color-mix(in srgb, var(--red-soft) 55%, var(--surface));
  display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap;
}
.danger-card h2 { margin: 0 0 3px; font-size: 13px; color: var(--red); display: flex; align-items: center; gap: 6px; }
.danger-card p { margin: 0; font-size: 12px; color: var(--text-2); }

/* Dialogs */
dialog {
  width: min(680px, calc(100% - 24px)); padding: 0;
  border: 1px solid var(--border); border-radius: 12px;
  background: var(--surface); color: var(--text); box-shadow: var(--shadow-lg);
}
dialog::backdrop { background: rgba(8, 12, 20, 0.56); backdrop-filter: blur(2px); }
.template-dialog { width: min(760px, calc(100% - 24px)); }
.directory-dialog { width: min(620px, calc(100% - 24px)); }
.dialog-head {
  padding: 14px 16px; border-bottom: 1px solid var(--border);
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.dialog-head h2 { margin: 0; font-size: 14.5px; font-weight: 680; }
.dialog-head p { margin: 3px 0 0; font-size: 12px; color: var(--text-2); }
.dialog-body { max-height: 72vh; overflow-y: auto; padding: 16px; }
.dialog-actions {
  padding: 12px 16px; border-top: 1px solid var(--border);
  display: flex; align-items: center; justify-content: flex-end; gap: 8px;
}

/* Forms */
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.form-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.form-field > span { font-size: 12px; font-weight: 600; color: var(--text-2); }
.form-field-wide { grid-column: 1 / -1; }
.form-field input, .form-field select, .form-field textarea {
  width: 100%; min-height: 34px; padding: 6px 9px;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface-2); outline: none; font-size: 12.5px;
}
.form-field textarea { resize: vertical; line-height: 1.5; }
.form-field input:focus, .form-field select:focus, .form-field textarea:focus {
  border-color: var(--primary); background: var(--surface); box-shadow: var(--focus);
}
.field-action { display: flex; gap: 6px; }
.field-action input { flex: 1; min-width: 0; }
.model-selector { display: grid; grid-template-columns: minmax(110px, 0.75fr) minmax(0, 1.25fr); gap: 6px; }
.duration-picker { display: grid; gap: 6px; }
.duration-control { display: grid; grid-template-columns: minmax(0, 1fr) 90px; gap: 6px; }
.seg-control {
  display: grid; grid-template-columns: repeat(5, 1fr); gap: 4px;
}
.seg-btn {
  height: 32px; border: 1px solid var(--border); border-radius: 6px;
  background: var(--surface-2); color: var(--text-2);
  font-size: 12px; font-weight: 620; cursor: pointer;
}
.seg-btn.active {
  border-color: var(--primary); background: var(--primary-soft); color: var(--primary);
}
.cron-presets { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.preset-chip {
  height: 22px; padding: 0 7px; border-radius: 5px;
  border: 1px solid var(--border); background: var(--surface-2);
  color: var(--text-2); font-size: 11px; cursor: pointer;
}
.preset-chip:hover { border-color: var(--primary); color: var(--primary); }
.advanced-fields { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border); }
.advanced-fields summary { cursor: pointer; font-size: 12px; font-weight: 650; color: var(--text-2); margin-bottom: 10px; }
.form-note { margin: 10px 0 0; font-size: 11.5px; color: var(--text-3); }
.catalog-status[data-state="loading"] { color: var(--blue); }
.catalog-status[data-state="ready"] { color: var(--green); }
.catalog-status[data-state="error"] { color: var(--red); }

/* Directory picker */
.directory-toolbar { display: flex; align-items: center; gap: 6px; margin-bottom: 10px; }
.directory-path {
  flex: 1; min-width: 0; padding: 6px 9px;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface-2); font-size: 11.5px; color: var(--text-2);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.directory-list { max-height: 44vh; min-height: 220px; overflow: auto; display: flex; flex-direction: column; gap: 2px; }
.directory-item {
  height: 34px; padding: 0 9px; border: 1px solid transparent; border-radius: 6px;
  background: transparent; color: var(--text-2);
  display: flex; align-items: center; gap: 8px; cursor: pointer; text-align: left;
}
.directory-item:hover { background: var(--surface-2); border-color: var(--border); color: var(--text); }
.directory-item .icon { width: 15px; height: 15px; color: var(--primary); }
.directory-empty { min-height: 180px; display: grid; place-items: center; color: var(--text-3); }

/* Confirm / Danger / Copy / Toast */
.confirm-copy { margin: 0; color: var(--text-2); font-size: 13px; }
.confirm-copy strong { display: block; margin-bottom: 4px; color: var(--text); }
.danger-input {
  width: 100%; height: 36px; margin-top: 12px; padding: 0 10px;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface-2); text-transform: uppercase; outline: none;
}
.danger-input:focus { border-color: var(--red); box-shadow: 0 0 0 3px var(--red-soft); }
.copy-manual { width: 100%; min-width: min(520px, 80vw); resize: vertical; word-break: break-all; }
.toast-region {
  position: fixed; inset: auto; top: 14px; right: 16px; z-index: 300;
  margin: 0; padding: 0; border: 0; background: transparent; color: inherit;
  overflow: visible; width: auto; height: auto; max-width: none; max-height: none;
  display: flex; flex-direction: column; gap: 6px; pointer-events: none;
}
.toast-region[popover]:not(:popover-open) { display: none; }
.toast {
  min-width: 240px; max-width: min(400px, calc(100vw - 32px));
  padding: 10px 12px; border-radius: 9px;
  border: 1px solid var(--border); background: var(--surface);
  box-shadow: var(--shadow-lg);
  display: flex; align-items: center; gap: 8px; font-size: 12.5px;
  pointer-events: auto;
  animation: toast-in 0.18s ease both;
}
.toast .icon { width: 16px; height: 16px; flex: 0 0 auto; }
.toast.ok .icon { color: var(--green); }
.toast.error .icon { color: var(--red); }
.toast.leaving { opacity: 0; transform: translateY(-4px); transition: opacity 0.16s ease, transform 0.16s ease; }

.sidebar-backdrop { display: none; }

@keyframes spin { to { transform: rotate(360deg); } }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
@keyframes toast-in { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }

@media (max-width: 1100px) {
  .health-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .settings-grid { grid-template-columns: 1fr; }
}
@media (max-width: 860px) {
  .workspace { grid-template-columns: minmax(0, 1fr); }
  .sidebar {
    position: fixed; left: 0; top: 0; bottom: 0; width: var(--sidebar-w);
    transform: translateX(-100%); transition: transform 0.2s ease; box-shadow: var(--shadow-lg);
  }
  .sidebar.open { transform: translateX(0); }
  .icon-btn.sidebar-close { display: grid; }
  .sidebar-backdrop.open {
    display: block; position: fixed; inset: 0; z-index: 55; background: rgba(8, 12, 20, 0.45);
  }
  .icon-btn.menu-btn { display: grid; }
  .topbar { height: auto; min-height: 48px; padding: 8px 12px; flex-wrap: wrap; }
  .status-toolbar { flex-wrap: wrap; }
  .content-body { padding: 12px 12px 84px; }
  .search-wrap { width: 100%; }
  .search-wrap input { padding-right: 10px; }
  .kbd-hint { display: none; }
  .task-title-line { max-width: calc(100vw - 130px); }
  .task-name { flex: 0 1 auto; min-width: 0; max-width: 100%; }
  .badge.mobile-status-badge {
    display: inline-flex; flex: 0 0 auto;
    height: 19px; padding: 0 6px; font-size: 10.5px;
  }
  .task-prompt, .task-error-line { max-width: calc(100vw - 130px); }
  .batch-bar { left: 50%; }
  .form-grid { grid-template-columns: 1fr; }
  .detail-grid { grid-template-columns: 1fr; }
  .health-grid { grid-template-columns: 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
}
`.trim();
