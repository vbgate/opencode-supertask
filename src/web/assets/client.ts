import { resolveEditedRunAt } from '../i18n';

export const APP_JS = `
(function () {
  'use strict';

  const bootEl = document.getElementById('supertask-boot');
  const BOOT = bootEl ? JSON.parse(bootEl.textContent || '{}') : {};
  const I18N_BUNDLE = window.__SUPERTASK_I18N__ || {};
  const UI = I18N_BUNDLE.ui || BOOT.ui || {};
  const ICONS = I18N_BUNDLE.icons || BOOT.icons || {};

  function text(key, values) {
    const template = UI[key] || key;
    if (!values) return template;
    return template.replace(/\\{([a-zA-Z]+)\\}/g, function (_, name) {
      return String(values[name] !== undefined ? values[name] : '{' + name + '}');
    });
  }

  function escHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  ${resolveEditedRunAt.toString()}

  // Theme & Locale
  const themeMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function applyTheme(preference) {
    const resolved = preference === 'system'
      ? (themeMedia && themeMedia.matches ? 'dark' : 'light')
      : preference;
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themePreference = preference;
    const select = document.getElementById('theme-select');
    if (select) select.value = preference;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = resolved === 'dark' ? '#0b0e14' : '#f6f7f9';
  }
  function setTheme(preference) {
    try { localStorage.setItem('supertask-theme', preference); } catch (_) {}
    applyTheme(preference);
  }
  function setLocale(value) {
    document.cookie = 'supertask_locale=' + encodeURIComponent(value) + '; Path=/; Max-Age=31536000; SameSite=Lax';
    const url = new URL(location.href);
    url.searchParams.delete('lang');
    location.assign(url.toString());
  }
  if (themeMedia && themeMedia.addEventListener) {
    themeMedia.addEventListener('change', function () {
      if ((localStorage.getItem('supertask-theme') || 'system') === 'system') applyTheme('system');
    });
  }
  applyTheme((function () { try { return localStorage.getItem('supertask-theme') || 'system'; } catch (_) { return 'system'; } })());

  document.addEventListener('invalid', function (event) {
    const details = event.target && event.target.closest ? event.target.closest('details:not([open])') : null;
    if (details) details.open = true;
  }, true);

  // Mobile sidebar
  function toggleSidebar(force) {
    const sb = document.getElementById('sidebar');
    const bd = document.getElementById('sidebar-backdrop');
    if (!sb || !bd) return;
    const open = typeof force === 'boolean' ? force : !sb.classList.contains('open');
    sb.classList.toggle('open', open);
    bd.classList.toggle('open', open);
  }

  // Toast & Dialogs
  function findTopModalDialog() {
    try {
      const modals = document.querySelectorAll('dialog:modal');
      return modals.length > 0 ? modals[modals.length - 1] : null;
    } catch (_) {
      const openDialogs = document.querySelectorAll('dialog[open]');
      return openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : null;
    }
  }

  function bindToastReturnOnDialogClose(dialog, region) {
    if (!dialog || dialog.tagName !== 'DIALOG' || dialog.dataset.toastCloseBound === '1') return;
    dialog.dataset.toastCloseBound = '1';
    dialog.addEventListener('close', function () {
      delete dialog.dataset.toastCloseBound;
      const nextParent = findTopModalDialog() || document.body;
      if (region.parentElement !== nextParent) nextParent.appendChild(region);
      if (nextParent.tagName === 'DIALOG') {
        bindToastReturnOnDialogClose(nextParent, region);
      }
      if (region.childElementCount > 0 && typeof region.showPopover === 'function') {
        try {
          if (region.matches(':popover-open')) region.hidePopover();
          region.showPopover();
        } catch (_) {}
      }
    }, { once: true });
  }

  function promoteToastRegion(region) {
    const targetParent = findTopModalDialog() || document.body;
    if (region.parentElement !== targetParent) {
      targetParent.appendChild(region);
    }
    if (targetParent.tagName === 'DIALOG') {
      bindToastReturnOnDialogClose(targetParent, region);
    }
    if (typeof region.showPopover === 'function') {
      try {
        if (region.matches(':popover-open')) region.hidePopover();
        region.showPopover();
      } catch (_) {}
    }
  }

  function showToast(message, type) {
    const kind = type || 'ok';
    const region = document.getElementById('toast-region');
    if (!region) return;
    const node = document.createElement('div');
    node.className = 'toast ' + kind;
    node.innerHTML = (kind === 'error' ? (ICONS.alert || '') : (ICONS.check || '')) + '<span></span>';
    node.querySelector('span').textContent = message;
    region.appendChild(node);
    promoteToastRegion(region);
    setTimeout(function () {
      node.classList.add('leaving');
      setTimeout(function () {
        node.remove();
        if (region.childElementCount === 0 && typeof region.hidePopover === 'function') {
          try {
            if (region.matches(':popover-open')) region.hidePopover();
          } catch (_) {}
        }
      }, 200);
    }, 3400);
  }

  async function readJson(response) {
    const data = await response.json().catch(function () { return {}; });
    if (!response.ok) throw new Error(data.error || text('feedback.requestFailed'));
    return data;
  }

  function ask(title, body, danger) {
    const dialog = document.getElementById('confirm-dialog');
    document.getElementById('confirm-title').textContent = title;
    document.getElementById('confirm-body').textContent = body;
    document.getElementById('confirm-ok').className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
    return new Promise(function (resolve) {
      dialog.addEventListener('close', function () { resolve(dialog.returnValue === 'confirm'); }, { once: true });
      dialog.showModal();
    });
  }

  function askDanger() {
    const dialog = document.getElementById('danger-dialog');
    const input = document.getElementById('danger-confirmation');
    input.value = '';
    document.getElementById('danger-ok').disabled = true;
    return new Promise(function (resolve) {
      dialog.addEventListener('close', function () { resolve(dialog.returnValue === 'confirm'); }, { once: true });
      dialog.showModal();
      setTimeout(function () { input.focus(); }, 40);
    });
  }

  // Clipboard helpers
  function legacyCopy(value) {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:12pt';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, value.length);
    let copied = false;
    try { copied = document.execCommand('copy'); } catch (_) { copied = false; }
    area.remove();
    return copied;
  }

  async function copyText(value) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) return legacyCopy(value);
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch (_) {
      return legacyCopy(value);
    }
  }

  function showManualCopy(value) {
    const area = document.getElementById('copy-manual');
    area.value = value;
    document.getElementById('copy-dialog').showModal();
    area.focus();
    area.select();
  }

  async function copyOrShow(value, successMsg) {
    if (await copyText(value)) showToast(successMsg);
    else showManualCopy(value);
  }

  async function copySessionCommand(runId) {
    const commandPromise = fetch('/api/runs/' + runId + '/session-command')
      .then(readJson)
      .then(function (data) { return data.command; });
    commandPromise.catch(function () {});
    if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': commandPromise.then(function (value) { return new Blob([value], { type: 'text/plain' }); }),
          }),
        ]);
        showToast(text('feedback.sessionCommandCopied'));
        return;
      } catch (_) {}
    }
    let value;
    try { value = await commandPromise; }
    catch (error) { showToast(error.message || text('feedback.copyFailed'), 'error'); return; }
    await copyOrShow(value, text('feedback.sessionCommandCopied'));
  }

  function copyRunCommand(runId) {
    const el = document.getElementById('command-' + runId);
    if (el) copyOrShow(el.textContent || '', text('feedback.commandCopied'));
  }

  // Formatting helpers
  function fmtDate(value) {
    if (value === null || value === undefined || value === '') return text('details.none');
    const epoch = typeof value === 'number' && value < 1e11 ? value * 1000 : value;
    const d = new Date(epoch);
    return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString(document.documentElement.lang);
  }

  function fmtDurationMs(value) {
    if (value === null || value === undefined) return text('details.default');
    const ms = Number(value);
    if (!Number.isFinite(ms)) return String(value);
    if (ms === 0) return '0 ms';
    const units = [
      [86400000, text('duration.days')],
      [3600000, text('duration.hours')],
      [60000, text('duration.minutes')],
      [1000, text('duration.seconds')],
    ];
    for (let i = 0; i < units.length; i++) {
      const size = units[i][0];
      const label = units[i][1];
      if (ms >= size && ms % size === 0) return String(ms / size) + ' ' + label;
    }
    if (ms >= 1000) return (ms / 1000).toFixed(1) + 's';
    return String(Math.round(ms)) + ' ms';
  }

  function fmtStatus(type, value) {
    const prefix = type === 'run' ? 'runStatus.' : 'status.';
    const key = prefix + String(value || 'unknown');
    return Object.prototype.hasOwnProperty.call(UI, key) ? text(key) : text('status.unknown');
  }

  function fmtScheduleType(value) {
    const key = 'schedule.' + String(value || 'unknown');
    return Object.prototype.hasOwnProperty.call(UI, key) ? text(key) : text('schedule.unknown');
  }

  function fmtModel(value) {
    return !value || value === 'default' ? text('details.default') : String(value);
  }

  function fmtSession(value) {
    if (!value) return text('details.none');
    const s = String(value);
    return s.length <= 10 ? s : s.slice(0, 6) + '***' + s.slice(-4);
  }

  function fmtNumber(n) {
    return typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString() : '0';
  }

  // Partial seamless refresh (no location.reload!)
  const selectedTaskIds = new Set();
  let refreshTimer = null;
  let refreshInFlight = false;
  let refreshQueued = false;

  function syncBatchBar() {
    const bar = document.getElementById('batch-bar');
    if (!bar) return;
    const checkboxes = document.querySelectorAll('input[data-task-check]');
    const visibleIds = new Set();
    checkboxes.forEach(function (cb) {
      const id = Number(cb.value);
      visibleIds.add(id);
      cb.checked = selectedTaskIds.has(id);
      const row = cb.closest('tr');
      if (row) row.classList.toggle('row-selected', cb.checked);
    });
    for (const id of Array.from(selectedTaskIds)) {
      if (!visibleIds.has(id)) selectedTaskIds.delete(id);
    }
    const selectAll = document.getElementById('select-all-tasks');
    if (selectAll) {
      selectAll.checked = visibleIds.size > 0 && selectedTaskIds.size === visibleIds.size;
      selectAll.indeterminate = selectedTaskIds.size > 0 && selectedTaskIds.size < visibleIds.size;
    }
    bar.hidden = selectedTaskIds.size === 0;
    const countEl = document.getElementById('batch-count');
    if (countEl) countEl.textContent = text('batch.selected', { count: selectedTaskIds.size });
  }

  function toggleTaskSelection(id, checked) {
    if (checked) selectedTaskIds.add(id);
    else selectedTaskIds.delete(id);
    syncBatchBar();
  }

  function toggleSelectAll(checked) {
    document.querySelectorAll('input[data-task-check]').forEach(function (cb) {
      const id = Number(cb.value);
      if (checked) selectedTaskIds.add(id);
      else selectedTaskIds.delete(id);
    });
    syncBatchBar();
  }

  function clearSelection() {
    selectedTaskIds.clear();
    syncBatchBar();
  }

  let deferredBackgroundRefresh = false;
  let sseResyncPending = false;
  let sseResyncRetryTimer = null;

  function scheduleSseResyncRetry() {
    if (!sseResyncPending || pageUnloading) return;
    clearTimeout(sseResyncRetryTimer);
    sseResyncRetryTimer = setTimeout(function () {
      if (sseResyncPending) softRefresh();
    }, 2000);
  }

  document.addEventListener('close', function (event) {
    if (!deferredBackgroundRefresh) return;
    const target = event.target;
    if (!target || target.tagName !== 'DIALOG') return;
    if (!document.querySelector('dialog[open]')) {
      deferredBackgroundRefresh = false;
      scheduleSoftRefresh();
    }
  }, true);

  async function softRefresh(targetUrl) {
    if (refreshInFlight) {
      refreshQueued = true;
      return false;
    }
    const url = targetUrl || location.href;
    // Do not wipe open modal dialogs/unsaved drafts or dirty config form during background SSE
    if (!targetUrl) {
      if (document.querySelector('dialog[open]')) {
        deferredBackgroundRefresh = true;
        return false;
      }
      if (location.pathname === '/system') {
        const active = document.activeElement;
        if (active && active.closest && active.closest('#config-form')) {
          deferredBackgroundRefresh = true;
          return false;
        }
      }
    }
    deferredBackgroundRefresh = false;
    refreshInFlight = true;
    try {
      const response = await fetch(url, {
        headers: { 'X-SuperTask-Partial': '1' },
        cache: 'no-store',
      });
      if (!response.ok) {
        if (sseResyncPending) scheduleSseResyncRetry();
        return false;
      }
      const html = await response.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const swapIds = ['sidebar-nav', 'sidebar-projects', 'gateway-pulse', 'page-content', 'task-project-data'];
      const activeId = document.activeElement ? document.activeElement.id : '';
      const selStart = activeId === 'task-search-input' ? document.activeElement.selectionStart : null;
      const selEnd = activeId === 'task-search-input' ? document.activeElement.selectionEnd : null;

      closeAllMenus();
      for (let i = 0; i < swapIds.length; i++) {
        const id = swapIds[i];
        const nextNode = doc.getElementById(id);
        const curNode = document.getElementById(id);
        if (nextNode && curNode) {
          if (id === 'page-content') {
            closeAllInlineRunStreams();
            const toastRegion = document.getElementById('toast-region');
            if (toastRegion && curNode.contains(toastRegion)) {
              document.body.appendChild(toastRegion);
            }
          }
          curNode.innerHTML = nextNode.innerHTML;
        }
      }
      sseResyncPending = false;
      clearTimeout(sseResyncRetryTimer);
      applySsePulseState();
      const nextTopbar = doc.getElementById('main-topbar');
      const curTopbar = document.getElementById('main-topbar');
      if (nextTopbar && curTopbar) {
        const prevSearch = document.getElementById('task-search-input');
        const prevVal = prevSearch ? prevSearch.value : null;
        curTopbar.innerHTML = nextTopbar.innerHTML;
        const newSearch = document.getElementById('task-search-input');
        if (newSearch && activeId === 'task-search-input') {
          if (prevVal !== null && !targetUrl) newSearch.value = prevVal;
          newSearch.focus();
          if (selStart !== null && selEnd !== null) {
            try { newSearch.setSelectionRange(selStart, selEnd); } catch (_) {}
          }
        }
      }
      if (targetUrl && targetUrl !== location.href) {
        history.pushState({}, '', targetUrl);
      }
      focusedRowIndex = -1;
      syncBatchBar();
      syncActiveInspectorRow();
      if (inspectorState.open && inspectorState.type === 'task' && inspectorState.id) {
        refreshInspectorOverviewIfOpen();
      }
      return true;
    } catch (_) {
      if (sseResyncPending) scheduleSseResyncRetry();
      return false;
    } finally {
      refreshInFlight = false;
      if (refreshQueued) {
        refreshQueued = false;
        scheduleSoftRefresh();
      }
    }
  }

  function scheduleSoftRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () { softRefresh(); }, 180);
  }

  function refreshPage(button) {
    if (button) button.classList.add('refreshing');
    softRefresh().finally(function () {
      if (button) button.classList.remove('refreshing');
    });
  }

  window.addEventListener('popstate', function () {
    softRefresh(location.href);
  });

  // Global SSE subscription with disconnect status & reconnect resync
  let globalSse = null;
  let sseDisconnected = false;
  let sseReconnectTimer = null;
  let pageUnloading = false;
  window.addEventListener('beforeunload', function () { pageUnloading = true; });

  function applySsePulseState() {
    const pulse = document.getElementById('gateway-pulse');
    if (!pulse) return;
    pulse.classList.toggle('is-reconnecting', sseDisconnected);
    pulse.dataset.sseState = sseDisconnected ? 'reconnecting' : 'connected';
    const statusEl = pulse.querySelector('.pulse-status');
    if (!statusEl) return;
    if (sseDisconnected) {
      if (!statusEl.dataset.baseHtml) statusEl.dataset.baseHtml = statusEl.innerHTML;
      statusEl.innerHTML = '<span class="pulse-dot reconnecting"></span>' + escHtml(text('system.reconnecting'));
    } else if (statusEl.dataset.baseHtml) {
      statusEl.innerHTML = statusEl.dataset.baseHtml;
      delete statusEl.dataset.baseHtml;
    }
  }

  function connectGlobalEvents() {
    if (!window.EventSource) return;
    clearTimeout(sseReconnectTimer);
    if (globalSse) globalSse.close();
    globalSse = new EventSource('/api/events');
    globalSse.addEventListener('connected', function () {
      const shouldResync = sseDisconnected || sseResyncPending;
      sseDisconnected = false;
      if (shouldResync) sseResyncPending = true;
      applySsePulseState();
      if (shouldResync) scheduleSoftRefresh();
    });
    const events = ['task:changed', 'template:changed', 'run:started', 'run:finished', 'health:changed'];
    events.forEach(function (ev) {
      globalSse.addEventListener(ev, function () {
        scheduleSoftRefresh();
      });
    });
    globalSse.onerror = function () {
      if (pageUnloading) return;
      sseDisconnected = true;
      applySsePulseState();
      if (globalSse && globalSse.readyState === EventSource.CLOSED) {
        clearTimeout(sseReconnectTimer);
        sseReconnectTimer = setTimeout(connectGlobalEvents, 1500);
      }
    };
  }
  connectGlobalEvents();

  // Search & filter controls (server-side)
  let searchDebounce = null;
  function updateTaskQuery(updates) {
    const url = new URL(location.href);
    url.pathname = '/';
    url.searchParams.delete('page');
    Object.keys(updates).forEach(function (key) {
      const val = updates[key];
      if (val === null || val === undefined || val === '') url.searchParams.delete(key);
      else url.searchParams.set(key, String(val));
    });
    softRefresh(url.toString());
  }

  function onSearchInput(value) {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(function () {
      updateTaskQuery({ search: value.trim() });
    }, 240);
  }

  function onAgentFilterChange(value) {
    updateTaskQuery({ agent: value });
  }

  function onBatchFilterChange(value) {
    updateTaskQuery({ batchId: value });
  }

  // Shared floating row overflow menu + local .menu-wrap fallback
  let activeMenuTrigger = null;

  function closeAllMenus() {
    document.querySelectorAll('.menu-dropdown:not([hidden])').forEach(function (el) {
      el.hidden = true;
    });
    if (activeMenuTrigger) {
      activeMenuTrigger.setAttribute('aria-expanded', 'false');
      activeMenuTrigger = null;
    }
  }

  function buildMenuItemButton(iconKey, label, onClick, danger) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = danger ? 'menu-item danger' : 'menu-item';
    btn.setAttribute('role', 'menuitem');
    btn.innerHTML = (ICONS[iconKey] || '') + '<span></span>';
    btn.querySelector('span').textContent = label;
    btn.onclick = function (e) {
      e.stopPropagation();
      closeAllMenus();
      onClick();
    };
    return btn;
  }

  function populateFloatingRowMenu(menu, button) {
    menu.replaceChildren();
    if (button.dataset.menuTaskId) {
      const taskId = Number(button.dataset.menuTaskId);
      const acts = new Set((button.dataset.menuActs || '').split(',').filter(Boolean));
      const runId = button.dataset.menuRunId ? Number(button.dataset.menuRunId) : null;
      menu.appendChild(buildMenuItemButton('terminal', text('action.details'), function () { openTaskInspector(taskId, 'overview'); }));
      if (acts.has('edit')) {
        menu.appendChild(buildMenuItemButton('edit', text('action.edit'), function () { openTaskEditor(taskId); }));
      }
      menu.appendChild(buildMenuItemButton('clone', text('action.clone'), function () { cloneTask(taskId); }));
      if (acts.has('resume') && runId) {
        menu.appendChild(buildMenuItemButton('copy', text('action.continueSession'), function () { copySessionCommand(runId); }));
      }
      if (acts.has('retry')) {
        menu.appendChild(buildMenuItemButton('refresh', text('action.retry'), function () { retryTask(taskId); }));
      }
      if (acts.has('cancel')) {
        menu.appendChild(buildMenuItemButton('close', text('action.cancel'), function () { cancelTask(taskId); }));
      }
      if (acts.has('delete')) {
        menu.appendChild(buildMenuItemButton('trash', text('action.delete'), function () { deleteTask(taskId); }, true));
      }
      return true;
    }
    if (button.dataset.menuTemplateId) {
      const templateId = Number(button.dataset.menuTemplateId);
      const enabled = button.dataset.menuEnabled === '1';
      menu.appendChild(buildMenuItemButton('edit', text('action.edit'), function () { openTemplateEditor(templateId); }));
      menu.appendChild(buildMenuItemButton('terminal', text('action.details'), function () { openTemplateInspector(templateId); }));
      if (enabled) {
        menu.appendChild(buildMenuItemButton('close', text('action.disable'), function () { disableTmpl(templateId); }));
      } else {
        menu.appendChild(buildMenuItemButton('check', text('action.enable'), function () { enableTmpl(templateId); }));
      }
      menu.appendChild(buildMenuItemButton('trash', text('action.delete'), function () { deleteTmpl(templateId); }, true));
      return true;
    }
    return false;
  }

  function positionFloatingMenu(menu, button) {
    const rect = button.getBoundingClientRect();
    const menuW = menu.offsetWidth || 144;
    const menuH = menu.offsetHeight || 160;
    const margin = 8;
    const maxMenuH = Math.max(40, window.innerHeight - margin * 2);
    const effectiveH = Math.min(menuH, maxMenuH);
    const left = Math.max(margin, Math.min(window.innerWidth - menuW - margin, rect.right - menuW));
    let top = rect.bottom + 4;
    if (top + effectiveH > window.innerHeight - margin && rect.top - effectiveH - 4 >= margin) {
      top = rect.top - effectiveH - 4;
    }
    top = Math.max(margin, Math.min(top, window.innerHeight - effectiveH - margin));
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
  }

  function toggleRowMenu(button, event) {
    if (event) event.stopPropagation();
    if (button.dataset.menuTaskId || button.dataset.menuTemplateId) {
      const menu = document.getElementById('global-row-menu');
      if (!menu) return;
      const wasSameOpen = activeMenuTrigger === button && !menu.hidden;
      closeAllMenus();
      if (wasSameOpen) return;
      if (!populateFloatingRowMenu(menu, button)) return;
      menu.hidden = false;
      positionFloatingMenu(menu, button);
      activeMenuTrigger = button;
      button.setAttribute('aria-expanded', 'true');
      return;
    }
    const wrap = button.closest('.menu-wrap');
    if (!wrap) return;
    const menu = wrap.querySelector('.menu-dropdown');
    if (!menu) return;
    const wasHidden = menu.hidden;
    closeAllMenus();
    menu.hidden = !wasHidden;
    if (!menu.hidden) {
      activeMenuTrigger = button;
      button.setAttribute('aria-expanded', 'true');
    }
  }

  document.addEventListener('click', function (event) {
    const target = event.target;
    if (!target || !target.closest) { closeAllMenus(); return; }
    const menuBtn = target.closest('button[data-menu-task-id],button[data-menu-template-id]');
    if (menuBtn && !menuBtn.getAttribute('onclick')) {
      toggleRowMenu(menuBtn, event);
      return;
    }
    if (!target.closest('#global-row-menu') && !target.closest('.menu-wrap') && !target.closest('[data-menu-task-id],[data-menu-template-id]')) {
      closeAllMenus();
    }
    const emptyAction = target.closest('[data-empty-action]');
    if (emptyAction) {
      const action = emptyAction.dataset.emptyAction;
      if (action === 'create-task') { openTaskCreator(); return; }
      if (action === 'create-template') { openTemplateCreator(); return; }
    }
    const taskRow = target.closest('tr[data-task-row]');
    if (taskRow && !target.closest('.col-check,.col-actions,a,button,input,select,textarea,label')) {
      const taskId = Number(taskRow.dataset.taskId);
      if (taskId > 0) openTaskInspector(taskId);
    }
  });
  document.addEventListener('change', function (event) {
    const target = event.target;
    if (target && target.matches && target.matches('input[data-task-check]')) {
      toggleTaskSelection(Number(target.value), target.checked);
    }
  });
  window.addEventListener('resize', closeAllMenus);
  window.addEventListener('scroll', function (event) {
    if (!activeMenuTrigger) return;
    const target = event.target;
    if (target && (target.id === 'global-row-menu' || (target.closest && target.closest('#global-row-menu')))) {
      return;
    }
    closeAllMenus();
  }, true);

  // Task actions
  async function retryTask(id) {
    if (!await ask(text('dialog.retryTask', { id: id }), text('dialog.retryTaskBody'))) return;
    try {
      await readJson(await fetch('/api/tasks/' + id + '/retry', { method: 'POST' }));
      showToast(text('feedback.taskRetried', { id: id }));
      scheduleSoftRefresh();
    } catch (error) {
      showToast(text('feedback.retryFailed') + ': ' + error.message, 'error');
    }
  }

  async function cancelTask(id) {
    if (!await ask(text('dialog.cancelTask', { id: id }), text('dialog.cancelTaskBody'), true)) return;
    try {
      await readJson(await fetch('/api/tasks/' + id + '/cancel', { method: 'POST' }));
      showToast(text('feedback.taskCancelled', { id: id }));
      scheduleSoftRefresh();
    } catch (error) {
      showToast(text('feedback.cancelFailed') + ': ' + error.message, 'error');
    }
  }

  async function deleteTask(id) {
    if (!await ask(text('dialog.deleteTask', { id: id }), text('dialog.deleteTaskBody'), true)) return;
    try {
      await readJson(await fetch('/api/tasks/' + id, { method: 'DELETE' }));
      showToast(text('feedback.taskDeleted', { id: id }));
      if (inspectorState.open && inspectorState.type === 'task' && inspectorState.id === id) {
        closeInspector();
      }
      selectedTaskIds.delete(id);
      scheduleSoftRefresh();
    } catch (error) {
      showToast(text('feedback.deleteFailed') + ': ' + error.message, 'error');
    }
  }

  async function cloneTask(id) {
    try {
      const data = await readJson(await fetch('/api/tasks/' + id + '/clone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }));
      showToast(text('feedback.taskCloned', { id: data.task.id }));
      scheduleSoftRefresh();
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  // Batch actions
  async function batchRetrySelected() {
    const ids = Array.from(selectedTaskIds);
    if (ids.length === 0) return;
    if (!await ask(text('dialog.batchRetry', { count: ids.length }), text('dialog.batchRetryBody'))) return;
    try {
      const data = await readJson(await fetch('/api/tasks/batch/retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ids }),
      }));
      showToast(text('feedback.batchDone', { count: data.retriedCount || 0 }));
      clearSelection();
      scheduleSoftRefresh();
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  async function batchCancelSelected() {
    const ids = Array.from(selectedTaskIds);
    if (ids.length === 0) return;
    if (!await ask(text('dialog.batchCancel', { count: ids.length }), text('dialog.batchCancelBody'), true)) return;
    try {
      const data = await readJson(await fetch('/api/tasks/batch/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ids }),
      }));
      showToast(text('feedback.batchDone', { count: data.cancelledCount || 0 }));
      clearSelection();
      scheduleSoftRefresh();
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  async function batchDeleteSelected() {
    const ids = Array.from(selectedTaskIds);
    if (ids.length === 0) return;
    if (!await ask(text('dialog.batchDelete', { count: ids.length }), text('dialog.batchDeleteBody'), true)) return;
    try {
      const data = await readJson(await fetch('/api/tasks/batch/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ids }),
      }));
      showToast(text('feedback.batchDone', { count: data.deletedCount || 0 }));
      if (data.conflicts && data.conflicts.length > 0) {
        showToast(data.conflicts[0].reason, 'error');
      }
      clearSelection();
      scheduleSoftRefresh();
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  // Render structured run log presentation (shared by Inspector and /runs inline panel)
  function buildLogPresentationDom(runId, logData) {
    const frag = document.createDocumentFragment();
    const p = logData.presentation || { command: null, text: '', errors: [], tools: [], toolCalls: [], steps: 0, tokens: null, cost: null, finishReason: null };

    // Metrics strip (steps / tokens / cost)
    if (p.steps > 0 || p.tokens || p.cost !== null) {
      const metrics = document.createElement('div');
      metrics.className = 'log-metrics';
      if (p.steps > 0) {
        const chip = document.createElement('span');
        chip.className = 'metric-chip';
        chip.innerHTML = escHtml(text('logs.steps')) + ' <strong>' + escHtml(String(p.steps)) + '</strong>';
        metrics.appendChild(chip);
      }
      if (p.tokens) {
        const chip = document.createElement('span');
        chip.className = 'metric-chip';
        const parts = [
          text('logs.tokInput') + ' ' + fmtNumber(p.tokens.input),
          text('logs.tokOutput') + ' ' + fmtNumber(p.tokens.output),
        ];
        if (p.tokens.reasoning > 0) parts.push(text('logs.tokReasoning') + ' ' + fmtNumber(p.tokens.reasoning));
        if (p.tokens.cacheRead > 0 || p.tokens.cacheWrite > 0) {
          parts.push(
            text('logs.tokCache') + ' ' + text('logs.tokCacheRead') + ' ' + fmtNumber(p.tokens.cacheRead)
            + ' / ' + text('logs.tokCacheWrite') + ' ' + fmtNumber(p.tokens.cacheWrite),
          );
        }
        chip.innerHTML = escHtml(text('logs.tokens')) + ' <strong>' + escHtml(parts.join(' · ')) + '</strong>';
        metrics.appendChild(chip);
      }
      if (p.cost !== null && p.cost > 0) {
        const chip = document.createElement('span');
        chip.className = 'metric-chip';
        chip.innerHTML = escHtml(text('logs.cost')) + ' <strong>$' + escHtml(p.cost.toFixed(4)) + '</strong>';
        metrics.appendChild(chip);
      }
      frag.appendChild(metrics);
    }

    // Command metadata
    if (p.command) {
      const sec = document.createElement('div');
      sec.className = 'log-section';
      const head = document.createElement('div');
      head.className = 'log-section-head';
      const title = document.createElement('span');
      title.textContent = text('logs.command');
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-xs';
      copyBtn.innerHTML = (ICONS.copy || '') + escHtml(text('action.copyCommand'));
      copyBtn.onclick = function () { copyOrShow(p.command.command, text('feedback.commandCopied')); };
      head.append(title, copyBtn);
      const pre = document.createElement('pre');
      pre.className = 'log-pre mono command';
      pre.id = 'command-' + runId;
      pre.textContent = p.command.command;
      sec.append(head, pre);
      frag.appendChild(sec);
    }

    // Errors (deduplicate only against exact tool errors, preserving distinct top-level/provider errors)
    if (Array.isArray(p.errors) && p.errors.length > 0) {
      const toolErrorEntries = Array.isArray(p.toolCalls)
        ? p.toolCalls
            .filter(function (c) { return Boolean(c.error); })
            .map(function (c) {
              const rawErr = String(c.error);
              return { raw: rawErr, formatted: String(c.tool) + ': ' + rawErr };
            })
        : [];
      const nonToolErrors = p.errors.filter(function (err) {
        return !toolErrorEntries.some(function (te) { return err === te.raw || err === te.formatted; });
      });
      if (nonToolErrors.length === 0 && toolErrorEntries.length > 0) {
        const rootCause = document.createElement('div');
        rootCause.className = 'log-root-cause';
        rootCause.textContent = text('logs.rootCause') + ' · ' + p.errors[0];
        rootCause.title = p.errors[0];
        frag.appendChild(rootCause);
      } else {
        const sec = document.createElement('div');
        sec.className = 'log-section';
        const head = document.createElement('div');
        head.className = 'log-section-head';
        head.textContent = text('logs.error');
        const pre = document.createElement('pre');
        pre.className = 'log-pre error';
        pre.textContent = (nonToolErrors.length > 0 ? nonToolErrors : p.errors).join('\\n');
        sec.append(head, pre);
        frag.appendChild(sec);
      }
    }

    // Tool call timeline
    if (Array.isArray(p.toolCalls) && p.toolCalls.length > 0) {
      const sec = document.createElement('div');
      sec.className = 'log-section';
      const head = document.createElement('div');
      head.className = 'log-section-head';
      head.textContent = text('logs.tools') + ' (' + p.toolCalls.length + ')';
      const list = document.createElement('div');
      list.className = 'tool-timeline';
      p.toolCalls.forEach(function (call) {
        const row = document.createElement('div');
        row.className = 'tool-row' + (call.status === 'error' || call.error ? ' error' : '');
        const top = document.createElement('div');
        top.className = 'tool-row-top';
        const name = document.createElement('span');
        name.className = 'tool-name mono';
        name.textContent = call.tool;
        top.appendChild(name);
        if (call.inputSummary) {
          const sum = document.createElement('span');
          sum.className = 'tool-summary mono';
          sum.textContent = call.inputSummary;
          sum.title = call.inputSummary;
          top.appendChild(sum);
        }
        if (call.durationMs !== null && call.durationMs !== undefined) {
          const dur = document.createElement('span');
          dur.className = 'tool-dur';
          dur.textContent = fmtDurationMs(call.durationMs);
          top.appendChild(dur);
        }
        row.appendChild(top);
        if (call.error) {
          const errEl = document.createElement('div');
          errEl.className = 'tool-err';
          errEl.textContent = call.error;
          row.appendChild(errEl);
        }
        list.appendChild(row);
      });
      sec.append(head, list);
      frag.appendChild(sec);
    }

    // Text output (hide empty block when there is no text output)
    if (p.text && p.text.trim()) {
      const outSec = document.createElement('div');
      outSec.className = 'log-section';
      const outHead = document.createElement('div');
      outHead.className = 'log-section-head';
      outHead.textContent = text('logs.output');
      const outPre = document.createElement('pre');
      outPre.className = 'log-pre';
      outPre.textContent = p.text;
      outSec.append(outHead, outPre);
      frag.appendChild(outSec);
    }

    // Raw JSONL collapsible
    if (logData.raw) {
      const details = document.createElement('details');
      details.className = 'raw-log';
      const summary = document.createElement('summary');
      summary.textContent = text('logs.raw');
      const pre = document.createElement('pre');
      pre.className = 'log-stream-box';
      pre.textContent = logData.raw;
      details.append(summary, pre);
      frag.appendChild(details);
    }
    return frag;
  }

  // Inline /runs log expand (on-demand + SSE if running)
  const inlineRunStreams = {};
  function closeAllInlineRunStreams() {
    for (const key of Object.keys(inlineRunStreams)) {
      try { inlineRunStreams[key].close(); } catch (_) {}
      delete inlineRunStreams[key];
    }
  }
  async function toggleRunLog(runId, button) {
    const row = document.getElementById('log-' + runId);
    if (!row) return;
    const willOpen = row.hidden;
    row.hidden = !willOpen;
    if (button) {
      button.setAttribute('aria-expanded', String(willOpen));
      button.textContent = text(willOpen ? 'action.hideLogs' : 'action.logs');
    }
    if (!willOpen) {
      if (inlineRunStreams[runId]) {
        inlineRunStreams[runId].close();
        delete inlineRunStreams[runId];
      }
      return;
    }
    const container = document.getElementById('log-body-' + runId);
    if (!container) return;
    container.textContent = text('logs.loading');
    try {
      const logData = await readJson(await fetch('/api/runs/' + runId + '/log'));
      if (!row.isConnected || row.hidden || !container.isConnected) return;
      if (logData.status === 'running' && window.EventSource) {
        attachLiveStreamToContainer(runId, container, inlineRunStreams);
      } else {
        container.replaceChildren(buildLogPresentationDom(runId, logData));
      }
      requestAnimationFrame(function () { row.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); });
    } catch (error) {
      if (container.isConnected) container.textContent = error.message;
    }
  }

  function attachLiveStreamToContainer(runId, container, registry) {
    if (registry[runId]) {
      registry[runId].close();
      delete registry[runId];
    }
    container.replaceChildren();
    const head = document.createElement('div');
    head.className = 'log-section-head';
    head.innerHTML = '<span class="live-pill">' + escHtml(text('logs.live')) + '</span>';
    const box = document.createElement('pre');
    box.className = 'log-stream-box';
    container.append(head, box);

    const es = new EventSource('/api/runs/' + runId + '/stream');
    registry[runId] = es;
    const lines = [];

    function appendLine(line) {
      lines.push(line);
      if (lines.length > 2000) lines.shift();
      box.textContent = lines.join('\\n');
      box.scrollTop = box.scrollHeight;
    }

    es.addEventListener('log', function (ev) {
      try {
        const data = JSON.parse(ev.data);
        if (typeof data.line === 'string') appendLine(data.line);
      } catch (_) {}
    });

    es.addEventListener('snapshot', function (ev) {
      try {
        const data = JSON.parse(ev.data);
        if (typeof data.raw === 'string' && data.raw) {
          box.textContent = data.raw;
          box.scrollTop = box.scrollHeight;
        }
      } catch (_) {}
    });

    es.addEventListener('done', function (ev) {
      es.close();
      delete registry[runId];
      try {
        const data = JSON.parse(ev.data);
        if (data.presentation) {
          container.replaceChildren(buildLogPresentationDom(runId, data));
          return;
        }
      } catch (_) {}
      fetch('/api/runs/' + runId + '/log').then(readJson).then(function (logData) {
        container.replaceChildren(buildLogPresentationDom(runId, logData));
      }).catch(function () {});
    });

    es.onerror = function () {
      if (es.readyState === EventSource.CLOSED) {
        delete registry[runId];
      }
    };
  }

  // Right Inspector Drawer
  const inspectorState = {
    open: false,
    type: null,
    id: null,
    tab: 'overview',
    data: null,
    activeRunId: null,
    stream: null,
    reqSeq: 0,
  };

  function closeInspectorStream() {
    if (inspectorState.stream) {
      inspectorState.stream.close();
      inspectorState.stream = null;
    }
  }

  function syncActiveInspectorRow() {
    document.querySelectorAll('tr.row-active').forEach(function (el) { el.classList.remove('row-active'); });
    if (!inspectorState.open || !inspectorState.id) return;
    const selector = inspectorState.type === 'task'
      ? 'tr[data-task-id="' + inspectorState.id + '"]'
      : inspectorState.type === 'run'
        ? 'tr[data-run-id="' + inspectorState.id + '"]'
        : inspectorState.type === 'template'
          ? 'tr[data-template-id="' + inspectorState.id + '"]'
          : null;
    if (!selector) return;
    const row = document.querySelector(selector);
    if (row) row.classList.add('row-active');
  }

  function closeInspector() {
    inspectorState.reqSeq += 1;
    closeInspectorStream();
    inspectorState.open = false;
    document.body.classList.remove('inspector-open');
    const drawer = document.getElementById('inspector-drawer');
    const backdrop = document.getElementById('inspector-backdrop');
    if (drawer) drawer.classList.remove('open');
    if (backdrop) backdrop.classList.remove('open');
    syncActiveInspectorRow();
  }

  function openInspectorShell() {
    inspectorState.open = true;
    document.body.classList.add('inspector-open');
    const drawer = document.getElementById('inspector-drawer');
    const backdrop = document.getElementById('inspector-backdrop');
    if (drawer) drawer.classList.add('open');
    if (backdrop) backdrop.classList.add('open');
    syncActiveInspectorRow();
  }

  function getRowPreviewTitle(type, id) {
    if (type === 'task') {
      const rowName = document.querySelector('tr[data-task-id="' + id + '"] .task-name');
      const label = rowName && rowName.textContent ? rowName.textContent.trim() : '';
      return label ? ('#' + id + ' · ' + label) : text('details.taskTitle', { id: id });
    }
    if (type === 'template') {
      const rowName = document.querySelector('tr[data-template-id="' + id + '"] .task-name');
      const label = rowName && rowName.textContent ? rowName.textContent.trim() : '';
      return label ? ('#' + id + ' · ' + label) : text('details.templateTitle', { id: id });
    }
    return text('details.runTitle', { id: id });
  }

  function beginInspectorLoading(type, id) {
    inspectorState.type = type;
    inspectorState.id = id;
    inspectorState.data = null;
    inspectorState.activeRunId = null;
    const titleEl = document.getElementById('inspector-title');
    const badgeEl = document.getElementById('inspector-badge');
    const actionsEl = document.getElementById('inspector-actions');
    const tabsEl = document.getElementById('inspector-tabs');
    const bodyEl = document.getElementById('inspector-body');
    if (titleEl) titleEl.textContent = getRowPreviewTitle(type, id);
    if (badgeEl) {
      badgeEl.hidden = true;
      badgeEl.textContent = '';
    }
    if (actionsEl) actionsEl.replaceChildren();
    if (tabsEl) {
      tabsEl.replaceChildren();
      tabsEl.hidden = true;
    }
    if (bodyEl) {
      const skel = document.createElement('div');
      skel.className = 'inspector-skeleton';
      skel.setAttribute('aria-busy', 'true');
      const grid = document.createElement('div');
      grid.className = 'skel-grid';
      [true, false, false, false, false, true].forEach(function (wide) {
        const block = document.createElement('div');
        block.className = wide ? 'skel-block wide' : 'skel-block';
        grid.appendChild(block);
      });
      skel.appendChild(grid);
      bodyEl.replaceChildren(skel);
    }
    openInspectorShell();
  }

  function setInspectorTab(tab, runId) {
    inspectorState.reqSeq += 1;
    closeInspectorStream();
    inspectorState.tab = tab;
    if (runId !== undefined) inspectorState.activeRunId = runId;
    renderInspectorBody();
  }

  function makeDetailItem(label, value, opts) {
    const o = opts || {};
    const item = document.createElement('div');
    item.className = 'detail-item' + (o.wide ? ' wide' : '');
    const l = document.createElement('div');
    l.className = 'detail-label';
    l.textContent = label;
    const v = o.long ? document.createElement('pre') : document.createElement('div');
    v.className = 'detail-value' + (o.mono ? ' mono' : '') + (o.long ? ' long' : '');
    v.textContent = value === null || value === undefined || value === '' ? text('details.none') : String(value);
    item.append(l, v);
    return item;
  }

  function renderInspectorHeader() {
    const data = inspectorState.data;
    const type = inspectorState.type;
    const titleEl = document.getElementById('inspector-title');
    const badgeEl = document.getElementById('inspector-badge');
    const actionsEl = document.getElementById('inspector-actions');
    const tabsEl = document.getElementById('inspector-tabs');
    if (!data || !titleEl || !badgeEl || !actionsEl || !tabsEl) return;

    actionsEl.replaceChildren();
    if (type === 'task') {
      titleEl.textContent = '#' + data.id + ' · ' + data.name;
      badgeEl.className = 'badge b-' + (data.status || 'unknown');
      badgeEl.textContent = fmtStatus('task', data.status);
      badgeEl.hidden = false;

      const latestRun = Array.isArray(data._runs) && data._runs.length > 0 ? data._runs[0] : null;
      const execActive = latestRun && latestRun.status === 'running';
      const addBtn = function (label, cls, fn) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-xs ' + cls;
        b.textContent = label;
        b.onclick = fn;
        actionsEl.appendChild(b);
      };
      if (data.cwd && ['pending', 'failed', 'dead_letter'].includes(data.status)) {
        addBtn(text('action.edit'), '', function () { openTaskEditor(data.id); });
      }
      addBtn(text('action.clone'), '', function () { cloneTask(data.id); });
      if (data.status === 'failed' || data.status === 'dead_letter') {
        addBtn(text('action.retry'), 'btn-warning', function () { retryTask(data.id); });
      }
      if (['pending', 'running', 'failed'].includes(data.status)) {
        addBtn(text('action.cancel'), 'btn-warning', function () { cancelTask(data.id); });
      }
      if (latestRun && latestRun.resumable) {
        addBtn(text('action.continueSession'), data.status === 'done' ? 'btn-primary' : '', function () { copySessionCommand(latestRun.id); });
      }
      if (data.status !== 'running' && !execActive) {
        const menuWrap = document.createElement('div');
        menuWrap.className = 'menu-wrap';
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'icon-btn icon-btn-xs';
        moreBtn.setAttribute('aria-label', text('action.more'));
        moreBtn.innerHTML = ICONS.more || '···';
        moreBtn.onclick = function (e) { toggleRowMenu(moreBtn, e); };
        const dropdown = document.createElement('div');
        dropdown.className = 'menu-dropdown';
        dropdown.hidden = true;
        const delItem = document.createElement('button');
        delItem.type = 'button';
        delItem.className = 'menu-item danger';
        delItem.innerHTML = (ICONS.trash || '') + escHtml(text('action.delete'));
        delItem.onclick = function () { closeAllMenus(); deleteTask(data.id); };
        dropdown.appendChild(delItem);
        menuWrap.append(moreBtn, dropdown);
        actionsEl.appendChild(menuWrap);
      }

      tabsEl.hidden = false;
      tabsEl.replaceChildren();
      const tabList = [
        { id: 'overview', label: text('inspector.tab.overview') },
        { id: 'output', label: text('inspector.tab.output'), live: execActive },
        { id: 'history', label: text('inspector.tab.history') + ' (' + ((data._runs || []).length) + ')' },
      ];
      tabList.forEach(function (item) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'inspector-tab' + (inspectorState.tab === item.id ? ' active' : '');
        btn.textContent = item.label;
        if (item.live) {
          const pill = document.createElement('span');
          pill.className = 'live-pill';
          pill.textContent = text('logs.live');
          btn.appendChild(pill);
        }
        btn.onclick = function () { setInspectorTab(item.id); };
        tabsEl.appendChild(btn);
      });
    } else if (type === 'run') {
      titleEl.textContent = text('details.runTitle', { id: data.id });
      badgeEl.className = 'badge ' + (data.status === 'failed' ? 'rb-failed' : 'b-' + (data.status || 'unknown'));
      badgeEl.textContent = fmtStatus('run', data.status);
      badgeEl.hidden = false;
      if (data.resumable) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-xs btn-primary';
        b.textContent = text('action.continueSession');
        b.onclick = function () { copySessionCommand(data.id); };
        actionsEl.appendChild(b);
      }
      const openTaskBtn = document.createElement('button');
      openTaskBtn.type = 'button';
      openTaskBtn.className = 'btn btn-xs';
      openTaskBtn.textContent = text('details.taskTitle', { id: data.taskId });
      openTaskBtn.onclick = function () { openTaskInspector(data.taskId, 'overview'); };
      actionsEl.appendChild(openTaskBtn);
      tabsEl.hidden = false;
      tabsEl.replaceChildren();
      [
        { id: 'output', label: text('inspector.tab.output'), live: data.status === 'running' },
        { id: 'overview', label: text('inspector.tab.overview') },
      ].forEach(function (item) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'inspector-tab' + (inspectorState.tab === item.id ? ' active' : '');
        btn.textContent = item.label;
        btn.onclick = function () { setInspectorTab(item.id); };
        tabsEl.appendChild(btn);
      });
    } else if (type === 'template') {
      titleEl.textContent = '#' + data.id + ' · ' + data.name;
      badgeEl.className = 'badge ' + (data.enabled ? 'b-done' : 'b-cancelled');
      badgeEl.textContent = text(data.enabled ? 'schedule.enabled' : 'schedule.disabled');
      badgeEl.hidden = false;
      const mkBtn = function (label, cls, fn) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-xs ' + cls;
        b.textContent = label;
        b.onclick = fn;
        actionsEl.appendChild(b);
      };
      mkBtn(text('action.edit'), '', function () { openTemplateEditor(data.id); });
      mkBtn(text('action.trigger'), 'btn-primary', function () { triggerTmpl(data.id); });
      mkBtn(text('action.viewTasks'), '', function () { location.assign('/?templateId=' + data.id); });
      tabsEl.hidden = true;
    }
  }

  function renderInspectorBody() {
    renderInspectorHeader();
    const body = document.getElementById('inspector-body');
    const data = inspectorState.data;
    const type = inspectorState.type;
    if (!body || !data) return;
    body.replaceChildren();

    if (type === 'task') {
      if (inspectorState.tab === 'overview') {
        // Failure summary highlight
        if ((data.status === 'dead_letter' || data.status === 'failed') && data._resultPresentation && data._resultPresentation.errors && data._resultPresentation.errors.length > 0) {
          const sec = document.createElement('div');
          sec.className = 'log-section';
          const h = document.createElement('div');
          h.className = 'log-section-head';
          h.textContent = text('inspector.failureSummary');
          const pre = document.createElement('pre');
          pre.className = 'log-pre error';
          pre.textContent = data._resultPresentation.errors.join('\\n');
          sec.append(h, pre);
          body.appendChild(sec);
        }

        // Dependency strip
        const dep = data._dependency;
        if (dep && (dep.upstream || (dep.downstream && dep.downstream.length > 0))) {
          const depWrap = document.createElement('div');
          depWrap.className = 'log-section';
          const h = document.createElement('div');
          h.className = 'log-section-head';
          h.textContent = text('inspector.dependencies');
          const strip = document.createElement('div');
          strip.className = 'dep-strip';
          if (dep.upstream) {
            const up = document.createElement('button');
            up.type = 'button';
            up.className = 'dep-node';
            up.textContent = '#' + dep.upstream.id + ' ' + dep.upstream.name + ' · ' + fmtStatus('task', dep.upstream.status);
            up.onclick = function () { openTaskInspector(dep.upstream.id, 'overview'); };
            strip.appendChild(up);
            const arrow = document.createElement('span');
            arrow.className = 'dep-arrow';
            arrow.textContent = '→';
            strip.appendChild(arrow);
          }
          const cur = document.createElement('span');
          cur.className = 'dep-node current';
          cur.textContent = '#' + data.id + ' ' + data.name;
          strip.appendChild(cur);
          if (dep.downstream && dep.downstream.length > 0) {
            const arrow = document.createElement('span');
            arrow.className = 'dep-arrow';
            arrow.textContent = '→';
            strip.appendChild(arrow);
            dep.downstream.forEach(function (child) {
              const dn = document.createElement('button');
              dn.type = 'button';
              dn.className = 'dep-node';
              dn.textContent = '#' + child.id + ' ' + child.name + ' · ' + fmtStatus('task', child.status);
              dn.onclick = function () { openTaskInspector(child.id, 'overview'); };
              strip.appendChild(dn);
            });
          }
          depWrap.append(h, strip);
          body.appendChild(depWrap);
        }

        const grid = document.createElement('div');
        grid.className = 'detail-grid';
        [
          [text('details.project'), data.cwd, { wide: true, mono: true }],
          [text('table.agent'), data.agent],
          [text('table.model'), fmtModel(data.model) + (data.variant ? ' #' + data.variant : '')],
          [text('details.batch'), data.batchId],
          [text('details.category'), data.category],
          [text('details.importance') + ' / ' + text('details.urgency'), String(data.importance ?? 3) + ' / ' + String(data.urgency ?? 3)],
          [text('details.retryCount'), String(data.retryCount ?? 0) + ' / ' + String(data.maxRetries ?? 0)],
          [text('details.retryBackoff'), fmtDurationMs(data.retryBackoffMs)],
          [text('details.timeout'), fmtDurationMs(data.timeoutMs)],
          [text('details.createdAt'), fmtDate(data.createdAt)],
          [text('details.startedAt'), fmtDate(data.startedAt)],
          [text('details.finishedAt'), fmtDate(data.finishedAt)],
          [text('details.prompt'), data.prompt, { wide: true, long: true }],
        ].forEach(function (f) { grid.appendChild(makeDetailItem(f[0], f[1], f[2])); });
        body.appendChild(grid);
        appendRawJsonDetails(body, data);
      } else if (inspectorState.tab === 'output') {
        const runs = data._runs || [];
        const targetRun = inspectorState.activeRunId
          ? runs.find(function (r) { return r.id === inspectorState.activeRunId; }) || runs[0]
          : runs[0];
        if (!targetRun) {
          const empty = document.createElement('div');
          empty.className = 'empty-state';
          empty.innerHTML = '<h3>' + escHtml(text('details.noHistory')) + '</h3>';
          body.appendChild(empty);
          return;
        }
        loadInspectorRunOutput(body, targetRun.id, targetRun.status === 'running');
      } else if (inspectorState.tab === 'history') {
        const runs = data._runs || [];
        if (runs.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'empty-state';
          empty.innerHTML = '<h3>' + escHtml(text('details.noHistory')) + '</h3>';
          body.appendChild(empty);
          return;
        }
        const list = document.createElement('div');
        list.className = 'history-list';
        runs.forEach(function (run) {
          const row = document.createElement('div');
          row.className = 'history-item';
          const left = document.createElement('div');
          const runBadgeCls = run.status === 'failed' ? 'rb-failed' : 'b-' + (run.status || 'unknown');
          left.innerHTML = '<strong>Run #' + escHtml(String(run.id)) + '</strong> <span class="badge ' + escHtml(runBadgeCls) + '">' + escHtml(fmtStatus('run', run.status)) + '</span>'
            + '<div class="small muted" style="margin-top:3px">' + escHtml(fmtDate(run.startedAt)) + (run.model ? ' · ' + escHtml(fmtModel(run.model)) : '') + (run.variant ? ' #' + escHtml(run.variant) : '') + '</div>';
          const right = document.createElement('div');
          right.className = 'row-actions';
          const logBtn = document.createElement('button');
          logBtn.type = 'button';
          logBtn.className = 'btn btn-xs';
          logBtn.textContent = text('action.logs');
          logBtn.onclick = function () { setInspectorTab('output', run.id); };
          right.appendChild(logBtn);
          if (run.resumable) {
            const resumeBtn = document.createElement('button');
            resumeBtn.type = 'button';
            resumeBtn.className = 'btn btn-xs';
            resumeBtn.textContent = text('action.continueSession');
            resumeBtn.onclick = function () { copySessionCommand(run.id); };
            right.appendChild(resumeBtn);
          }
          row.append(left, right);
          list.appendChild(row);
        });
        body.appendChild(list);
      }
    } else if (type === 'run') {
      if (inspectorState.tab === 'output') {
        loadInspectorRunOutput(body, data.id, data.status === 'running');
      } else {
        const started = data.startedAt ? new Date(data.startedAt).getTime() : null;
        const finished = data.finishedAt ? new Date(data.finishedAt).getTime() : null;
        const grid = document.createElement('div');
        grid.className = 'detail-grid';
        [
          [text('details.id'), 'Run #' + data.id],
          [text('details.taskId'), '#' + data.taskId],
          [text('table.status'), fmtStatus('run', data.status)],
          [text('table.model'), fmtModel(data.model) + (data.variant ? ' #' + data.variant : '')],
          [text('details.session'), fmtSession(data.sessionId)],
          [text('table.duration'), started !== null ? fmtDurationMs((finished || Date.now()) - started) : text('details.none')],
          [text('details.startedAt'), fmtDate(data.startedAt)],
          [text('details.finishedAt'), fmtDate(data.finishedAt)],
          [text('details.heartbeat'), fmtDate(data.heartbeatAt)],
          [text('details.process'), 'W:' + String(data.workerPid ?? '—') + ' · C:' + String(data.childPid ?? '—'), { mono: true }],
        ].forEach(function (f) { grid.appendChild(makeDetailItem(f[0], f[1], f[2])); });
        body.appendChild(grid);
        appendRawJsonDetails(body, data);
      }
    } else if (type === 'template') {
      const rule = data.scheduleType === 'cron'
        ? data.cronExpr
        : data.scheduleType === 'recurring'
          ? fmtDurationMs(data.intervalMs)
          : fmtDate(data.runAt);
      const grid = document.createElement('div');
      grid.className = 'detail-grid';
      [
        [text('details.project'), data.cwd, { wide: true, mono: true }],
        [text('table.agent'), data.agent],
        [text('table.model'), fmtModel(data.model) + (data.variant ? ' #' + data.variant : '')],
        [text('template.scheduleType'), fmtScheduleType(data.scheduleType)],
        [text('details.scheduleRule'), rule],
        [text('details.maxInstances'), data.maxInstances],
        [text('details.maxRetries'), data.maxRetries ?? 0],
        [text('details.retryBackoff'), fmtDurationMs(data.retryBackoffMs)],
        [text('details.timeout'), fmtDurationMs(data.timeoutMs)],
        [text('details.lastRun'), fmtDate(data.lastRunAt)],
        [text('details.nextRun'), data.enabled ? fmtDate(data.nextRunAt) : text('details.none')],
        [text('details.prompt'), data.prompt, { wide: true, long: true }],
      ].forEach(function (f) { grid.appendChild(makeDetailItem(f[0], f[1], f[2])); });
      body.appendChild(grid);
      appendRawJsonDetails(body, data);
    }
  }

  function appendRawJsonDetails(container, data) {
    const details = document.createElement('details');
    details.className = 'detail-raw';
    const summary = document.createElement('summary');
    summary.textContent = text('details.raw');
    const pre = document.createElement('pre');
    pre.id = 'detail-raw';
    pre.className = 'json-view';
    pre.textContent = JSON.stringify(data, null, 2);
    details.append(summary, pre);
    container.appendChild(details);
  }

  async function loadInspectorRunOutput(container, runId, isRunning) {
    const reqSeq = inspectorState.reqSeq;
    closeInspectorStream();
    container.textContent = text('logs.loading');
    if (isRunning && window.EventSource) {
      const holder = {};
      attachLiveStreamToContainer(runId, container, holder);
      inspectorState.stream = holder[runId] || null;
      return;
    }
    try {
      const logData = await readJson(await fetch('/api/runs/' + runId + '/log'));
      if (reqSeq !== inspectorState.reqSeq || !container.isConnected) return;
      container.replaceChildren(buildLogPresentationDom(runId, logData));
    } catch (error) {
      if (reqSeq !== inspectorState.reqSeq || !container.isConnected) return;
      container.textContent = error.message;
    }
  }

  async function openTaskInspector(id, tab) {
    const reqSeq = ++inspectorState.reqSeq;
    closeInspectorStream();
    beginInspectorLoading('task', id);
    try {
      const data = await readJson(await fetch('/api/tasks/' + id));
      if (reqSeq !== inspectorState.reqSeq) return;
      inspectorState.type = 'task';
      inspectorState.id = id;
      inspectorState.data = data;
      const latestRun = Array.isArray(data._runs) && data._runs.length > 0 ? data._runs[0] : null;
      inspectorState.activeRunId = latestRun ? latestRun.id : null;
      inspectorState.tab = tab || (latestRun && latestRun.status === 'running' ? 'output' : 'overview');
      openInspectorShell();
      renderInspectorBody();
    } catch (error) {
      if (reqSeq !== inspectorState.reqSeq) return;
      closeInspector();
      showToast(error.message, 'error');
    }
  }

  async function refreshInspectorOverviewIfOpen() {
    if (!inspectorState.open || inspectorState.type !== 'task' || !inspectorState.id || !inspectorState.data) return;
    if (inspectorState.tab === 'output' && inspectorState.stream) return;
    const reqSeq = inspectorState.reqSeq;
    const targetId = inspectorState.id;
    try {
      const data = await readJson(await fetch('/api/tasks/' + targetId));
      if (reqSeq !== inspectorState.reqSeq || !inspectorState.open || inspectorState.type !== 'task' || inspectorState.id !== targetId) return;
      inspectorState.data = data;
      renderInspectorHeader();
      if (inspectorState.tab !== 'output') renderInspectorBody();
    } catch (_) {}
  }

  async function openRunInspector(id) {
    const reqSeq = ++inspectorState.reqSeq;
    closeInspectorStream();
    beginInspectorLoading('run', id);
    try {
      const data = await readJson(await fetch('/api/runs/' + id));
      if (reqSeq !== inspectorState.reqSeq) return;
      inspectorState.type = 'run';
      inspectorState.id = id;
      inspectorState.data = data;
      inspectorState.activeRunId = id;
      inspectorState.tab = 'output';
      openInspectorShell();
      renderInspectorBody();
    } catch (error) {
      if (reqSeq !== inspectorState.reqSeq) return;
      closeInspector();
      showToast(error.message, 'error');
    }
  }

  async function openTemplateInspector(id) {
    const reqSeq = ++inspectorState.reqSeq;
    closeInspectorStream();
    beginInspectorLoading('template', id);
    try {
      const data = await readJson(await fetch('/api/templates/' + id));
      if (reqSeq !== inspectorState.reqSeq) return;
      inspectorState.type = 'template';
      inspectorState.id = id;
      inspectorState.data = data;
      inspectorState.tab = 'overview';
      openInspectorShell();
      renderInspectorBody();
    } catch (error) {
      if (reqSeq !== inspectorState.reqSeq) return;
      closeInspector();
      showToast(error.message, 'error');
    }
  }

  const showDetail = function (id) { return openTaskInspector(id, 'overview'); };
  const showRunDetail = function (id) { return openRunInspector(id); };
  const showTemplateDetail = function (id) { return openTemplateInspector(id); };

  // Catalog loading with per-cwd cache (fixes duplicate /api/opencode/catalog fetches on model change!)
  const catalogTimers = {};
  const catalogRequests = {};
  const catalogModels = {};
  const catalogCache = {};

  function catalogField(prefix, name) { return document.getElementById(prefix + '-' + name); }
  function taskField(name) { return document.getElementById('task-' + name); }
  function templateField(name) { return document.getElementById('template-' + name); }

  function taskProjects() {
    const node = document.getElementById('task-project-data');
    if (!node) return {};
    try { return JSON.parse(node.textContent || '{}'); } catch (_) { return {}; }
  }

  function updateTaskProjectStatus() {
    const node = taskField('project-status');
    if (!node) return;
    const cwd = taskField('cwd').value.trim();
    if (!cwd) { node.textContent = ''; return; }
    const project = taskProjects()[cwd];
    node.textContent = project ? text('task.projectExisting', project) : text('task.projectNew');
  }

  function appendCurrentOption(select, value) {
    if (!value) return;
    for (let i = 0; i < select.options.length; i++) {
      if (select.options[i].value === value) return;
    }
    select.appendChild(new Option(value, value));
  }

  function resetCatalog(prefix) {
    const agent = catalogField(prefix, 'agent');
    const provider = catalogField(prefix, 'model-provider');
    const model = catalogField(prefix, 'model');
    const variant = catalogField(prefix, 'variant');
    if (!agent || !provider || !model || !variant) return;
    const preferredVariant = variant.dataset.preferred || '';
    catalogModels[prefix] = [];
    agent.replaceChildren(new Option(text('catalog.chooseProject'), ''));
    provider.replaceChildren(new Option(text('catalog.defaultProvider'), ''));
    model.replaceChildren(new Option(text('catalog.defaultModel'), 'default'));
    variant.replaceChildren(new Option(text('catalog.defaultVariant'), ''));
    if (preferredVariant) appendCurrentOption(variant, preferredVariant);
    variant.value = preferredVariant;
    agent.disabled = false;
    provider.disabled = true;
    model.disabled = true;
    variant.disabled = !preferredVariant;
    const st = catalogField(prefix, 'catalog-status');
    if (st) st.textContent = '';
  }

  function setPreferredVariant(prefix, modelValue, variantValue) {
    const variant = catalogField(prefix, 'variant');
    if (!variant) return;
    const preferred = variantValue || '';
    variant.dataset.preferred = preferred;
    variant.dataset.preferredModel = modelValue || 'default';
    variant.replaceChildren(new Option(text('catalog.defaultVariant'), ''));
    if (preferred) appendCurrentOption(variant, preferred);
    variant.value = preferred;
    variant.disabled = !preferred;
  }

  function invalidateCatalogRequests(prefix) {
    clearTimeout(catalogTimers[prefix]);
    catalogRequests[prefix] = (catalogRequests[prefix] || 0) + 1;
  }

  function clearVariantPreference(prefix) {
    const variant = catalogField(prefix, 'variant');
    if (!variant) return;
    variant.dataset.preferred = '';
    variant.dataset.preferredModel = '';
    variant.replaceChildren(new Option(text('catalog.defaultVariant'), ''));
    variant.value = '';
    variant.disabled = true;
  }

  function modelProvider(value) {
    const slash = value.indexOf('/');
    return slash > 0 ? value.slice(0, slash) : '';
  }

  function handleProviderChange(prefix) {
    clearVariantPreference(prefix);
    populateModelOptions(prefix);
  }

  function handleModelChange(prefix) {
    clearVariantPreference(prefix);
    populateVariantOptions(prefix);
  }

  function handleVariantChange(prefix) {
    const variant = catalogField(prefix, 'variant');
    if (!variant) return;
    variant.dataset.preferred = '';
    variant.dataset.preferredModel = '';
  }

  function populateModelOptions(prefix, preferredModel) {
    const provider = catalogField(prefix, 'model-provider');
    const model = catalogField(prefix, 'model');
    if (!provider || !model) return;
    const selectedProvider = provider.value;
    model.replaceChildren();
    if (!selectedProvider) {
      model.appendChild(new Option(text('catalog.defaultModel'), 'default'));
      model.disabled = true;
      populateVariantOptions(prefix);
      return;
    }
    const available = (catalogModels[prefix] || []).filter(function (v) { return modelProvider(v) === selectedProvider; });
    available.forEach(function (v) { model.appendChild(new Option(v, v)); });
    if (preferredModel && available.includes(preferredModel)) model.value = preferredModel;
    model.disabled = available.length === 0;
    populateVariantOptions(prefix);
  }

  function populateVariantOptions(prefix, preferredVariant) {
    const cwd = (catalogField(prefix, 'cwd') && catalogField(prefix, 'cwd').value.trim()) || '';
    const model = catalogField(prefix, 'model');
    const variant = catalogField(prefix, 'variant');
    if (!model || !variant) return;
    const selectedModel = model.value;
    const preferred = preferredVariant || (variant.dataset.preferredModel === selectedModel ? (variant.dataset.preferred || '') : '');
    variant.replaceChildren(new Option(text('catalog.defaultVariant'), ''));
    if (!cwd || !selectedModel || selectedModel === 'default') {
      if (preferred) appendCurrentOption(variant, preferred);
      variant.value = preferred;
      variant.dataset.preferred = '';
      variant.dataset.preferredModel = '';
      variant.disabled = !preferred;
      return;
    }
    const cached = catalogCache[cwd];
    const available = cached && cached.variantsByModel && Array.isArray(cached.variantsByModel[selectedModel])
      ? cached.variantsByModel[selectedModel]
      : [];
    available.forEach(function (v) { variant.appendChild(new Option(v, v)); });
    if (preferred) appendCurrentOption(variant, preferred);
    const hasPreferred = Array.from(variant.options).some(function (o) { return o.value === preferred; });
    variant.value = hasPreferred ? preferred : '';
    variant.dataset.preferred = '';
    variant.dataset.preferredModel = '';
    variant.disabled = available.length === 0 && !preferred;
  }

  async function loadCatalog(prefix, preferredAgent, preferredModel, preserveUnavailable) {
    const cwdEl = catalogField(prefix, 'cwd');
    const cwd = cwdEl ? cwdEl.value.trim() : '';
    const status = catalogField(prefix, 'catalog-status');
    const agent = catalogField(prefix, 'agent');
    const provider = catalogField(prefix, 'model-provider');
    const model = catalogField(prefix, 'model');
    if (!cwd || !status || !agent || !provider || !model) {
      if (!cwd) resetCatalog(prefix);
      return;
    }
    const request = (catalogRequests[prefix] || 0) + 1;
    catalogRequests[prefix] = request;
    if (preserveUnavailable && preferredAgent) {
      appendCurrentOption(agent, preferredAgent);
      agent.value = preferredAgent;
    }
    status.dataset.state = 'loading';
    status.textContent = text('catalog.loading');
    agent.disabled = true;
    provider.disabled = true;
    model.disabled = true;
    try {
      let data = catalogCache[cwd];
      if (!data) {
        data = await readJson(await fetch('/api/opencode/catalog?cwd=' + encodeURIComponent(cwd)));
        catalogCache[cwd] = data;
      }
      if (catalogRequests[prefix] !== request || cwdEl.value.trim() !== cwd) return;
      agent.replaceChildren();
      (data.agents || []).forEach(function (item) {
        const label = item.name + ' · ' + text('catalog.' + item.mode);
        agent.appendChild(new Option(label, item.name));
      });
      if (preserveUnavailable) appendCurrentOption(agent, preferredAgent);
      const defaultAgent = preferredAgent
        || (data.agents.find(function (i) { return i.name === 'build'; }) || {}).name
        || (data.agents.find(function (i) { return i.mode === 'primary'; }) || {}).name
        || (data.agents[0] && data.agents[0].name)
        || '';
      const hasDefault = Array.from(agent.options).some(function (o) { return o.value === defaultAgent; });
      agent.value = hasDefault ? defaultAgent : ((agent.options[0] && agent.options[0].value) || '');

      catalogModels[prefix] = (data.models || []).slice();
      if (preserveUnavailable && preferredModel && preferredModel !== 'default' && !catalogModels[prefix].includes(preferredModel)) {
        catalogModels[prefix].push(preferredModel);
      }
      provider.replaceChildren(new Option(text('catalog.defaultProvider'), ''));
      const providers = Array.from(new Set(catalogModels[prefix].map(modelProvider).filter(Boolean))).sort();
      providers.forEach(function (name) { provider.appendChild(new Option(name, name)); });
      const preferredProvider = preferredModel && preferredModel !== 'default' ? modelProvider(preferredModel) : '';
      const hasProvider = Array.from(provider.options).some(function (o) { return o.value === preferredProvider; });
      provider.value = hasProvider ? preferredProvider : '';
      populateModelOptions(prefix, preferredModel || 'default');
      status.dataset.state = 'ready';
      status.textContent = text('catalog.loaded', { agents: data.agents.length, models: data.models.length });
    } catch (error) {
      if (catalogRequests[prefix] !== request) return;
      resetCatalog(prefix);
      if (preserveUnavailable) {
        appendCurrentOption(agent, preferredAgent);
        if (preferredAgent) agent.value = preferredAgent;
        if (preferredModel && preferredModel !== 'default') {
          catalogModels[prefix] = [preferredModel];
          const p = modelProvider(preferredModel);
          appendCurrentOption(provider, p);
          provider.value = p;
          populateModelOptions(prefix, preferredModel);
        }
      }
      status.dataset.state = 'error';
      status.textContent = text('catalog.failed', { error: error.message });
    } finally {
      if (catalogRequests[prefix] === request) {
        agent.disabled = false;
        provider.disabled = false;
        if (provider.value) model.disabled = false;
      }
    }
  }

  function scheduleCatalogLoad(prefix) {
    invalidateCatalogRequests(prefix);
    resetCatalog(prefix);
    catalogTimers[prefix] = setTimeout(function () {
      loadCatalog(prefix);
      if (prefix === 'task') loadDependencyOptions();
    }, 380);
  }

  // Load same-cwd dependency candidates for New Task form
  async function loadDependencyOptions(selectedDepId) {
    const select = taskField('depends-on');
    const cwdEl = taskField('cwd');
    if (!select || !cwdEl) return;
    const cwd = cwdEl.value.trim();
    select.replaceChildren(new Option(text('template.dependsOnNone'), ''));
    if (!cwd) {
      if (selectedDepId) {
        appendCurrentOption(select, String(selectedDepId));
        select.value = String(selectedDepId);
      }
      return;
    }
    try {
      const data = await readJson(await fetch('/api/tasks?cwd=' + encodeURIComponent(cwd) + '&limit=50'));
      const tasks = data.tasks || [];
      tasks.forEach(function (t) {
        if (['pending', 'running', 'done', 'failed'].includes(t.status)) {
          select.appendChild(new Option('#' + t.id + ' · ' + t.name + ' (' + fmtStatus('task', t.status) + ')', String(t.id)));
        }
      });
      if (selectedDepId) {
        appendCurrentOption(select, String(selectedDepId));
        select.value = String(selectedDepId);
      }
    } catch (_) {}
  }

  // Segmented priority control helper
  function setSegmentValue(inputId, value) {
    const input = document.getElementById(inputId);
    if (!input) return;
    const v = String(value || 3);
    input.value = v;
    const group = document.querySelector('[data-seg-for="' + inputId + '"]');
    if (!group) return;
    group.querySelectorAll('.seg-btn').forEach(function (btn) {
      const active = btn.dataset.val === v;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  // Directory picker
  let directoryTargetId = '';
  let directoryCurrent = '';
  let directoryEntries = [];
  let directoryShowHidden = false;

  function renderDirectoryEntries() {
    const list = document.getElementById('directory-list');
    if (!list) return;
    list.replaceChildren();
    const entries = directoryEntries.filter(function (entry) { return directoryShowHidden || !entry.hidden; });
    const hiddenBtn = document.getElementById('directory-hidden');
    if (hiddenBtn) hiddenBtn.textContent = text(directoryShowHidden ? 'action.hideHidden' : 'action.showHidden');
    if (entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'directory-empty';
      empty.textContent = text('directory.empty');
      list.appendChild(empty);
      return;
    }
    entries.forEach(function (entry) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'directory-item';
      button.innerHTML = (ICONS.folder || '') + '<span></span>';
      button.querySelector('span').textContent = entry.name;
      button.onclick = function () { browseDirectory(entry.path); };
      list.appendChild(button);
    });
  }

  async function browseDirectory(path) {
    const choose = document.getElementById('directory-choose');
    if (choose) choose.disabled = true;
    try {
      const suffix = path ? '?path=' + encodeURIComponent(path) : '';
      const data = await readJson(await fetch('/api/filesystem/directories' + suffix));
      directoryCurrent = data.path;
      directoryEntries = data.directories || [];
      document.getElementById('directory-path').textContent = data.path;
      const upBtn = document.getElementById('directory-up');
      upBtn.disabled = data.parent === data.path;
      upBtn.onclick = function () { browseDirectory(data.parent); };
      document.getElementById('directory-home').onclick = function () { browseDirectory(data.home); };
      renderDirectoryEntries();
      if (choose) choose.disabled = false;
      return true;
    } catch (error) {
      directoryCurrent = '';
      directoryEntries = [];
      document.getElementById('directory-path').textContent = '';
      renderDirectoryEntries();
      showToast(error.message, 'error');
      return false;
    }
  }

  const dirHiddenBtn = document.getElementById('directory-hidden');
  if (dirHiddenBtn) {
    dirHiddenBtn.onclick = function () {
      directoryShowHidden = !directoryShowHidden;
      renderDirectoryEntries();
    };
  }

  async function openDirectoryPicker(targetId) {
    const input = document.getElementById(targetId);
    if (!input || input.readOnly) return;
    directoryTargetId = targetId;
    directoryShowHidden = false;
    document.getElementById('directory-dialog').showModal();
    if (!await browseDirectory(input.value.trim() || '')) await browseDirectory('');
  }

  const dirChooseBtn = document.getElementById('directory-choose');
  if (dirChooseBtn) {
    dirChooseBtn.onclick = function () {
      const input = document.getElementById(directoryTargetId);
      if (!input || !directoryCurrent) return;
      input.value = directoryCurrent;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('directory-dialog').close();
      const prefix = directoryTargetId.startsWith('task-') ? 'task' : 'template';
      loadCatalog(prefix);
      if (prefix === 'task') loadDependencyOptions();
    };
  }

  // Duration controls
  function updateDurationControl(id) {
    const preset = document.getElementById(id + '-preset');
    const custom = document.getElementById(id + '-custom');
    const input = document.getElementById(id + '-value');
    if (!preset || !custom || !input) return;
    const visible = preset.value === 'custom';
    custom.hidden = !visible;
    input.required = visible;
    if (visible && !input.value) input.value = '1';
  }

  function readDuration(id) {
    const presetEl = document.getElementById(id + '-preset');
    if (!presetEl) return '';
    const preset = presetEl.value;
    if (preset === '') return '';
    if (preset !== 'custom') return preset === '0' ? '0' : preset + 'ms';
    const value = document.getElementById(id + '-value').value.trim();
    return value === '' ? '' : value + document.getElementById(id + '-unit').value;
  }

  function setDuration(id, milliseconds) {
    const preset = document.getElementById(id + '-preset');
    if (!preset) return;
    const exact = milliseconds == null ? '' : String(milliseconds);
    if (Array.from(preset.options).some(function (o) { return o.value === exact; })) {
      preset.value = exact;
      updateDurationControl(id);
      return;
    }
    preset.value = 'custom';
    const input = document.getElementById(id + '-value');
    const unit = document.getElementById(id + '-unit');
    const units = [['d', 86400000], ['h', 3600000], ['min', 60000], ['s', 1000]];
    let matched = false;
    for (let i = 0; i < units.length; i++) {
      const name = units[i][0];
      const factor = units[i][1];
      if (milliseconds != null && (milliseconds === 0 || milliseconds % factor === 0)) {
        input.value = String(milliseconds / factor);
        unit.value = name;
        matched = true;
        break;
      }
    }
    if (!matched) {
      input.value = String((milliseconds ?? 60000) / 1000);
      unit.value = 's';
    }
    updateDurationControl(id);
  }

  // Task create / edit dialog
  function openTaskCreator() {
    const dialog = document.getElementById('task-dialog');
    if (!dialog) {
      location.assign('/?create=1');
      return;
    }
    invalidateCatalogRequests('task');
    const form = document.getElementById('task-form');
    form.reset();
    taskField('id').value = '';
    setPreferredVariant('task', 'default', '');
    taskField('cwd').readOnly = false;
    taskField('cwd-picker').hidden = false;
    taskField('cwd').value = form.dataset.defaultCwd || '';
    const depEl = taskField('depends-on');
    if (depEl) { depEl.disabled = false; depEl.value = ''; }
    setSegmentValue('task-importance', 3);
    setSegmentValue('task-urgency', 3);
    setDuration('task-retry-backoff', 30000);
    setDuration('task-timeout', null);
    taskField('dialog-title').textContent = text('task.createTitle');
    taskField('save').textContent = text('action.saveTask');
    updateTaskProjectStatus();
    resetCatalog('task');
    dialog.showModal();
    if (taskField('cwd').value) {
      loadCatalog('task');
      loadDependencyOptions();
    }
    setTimeout(function () { taskField('name').focus(); }, 40);
  }

  async function openTaskEditor(id) {
    const dialog = document.getElementById('task-dialog');
    if (!dialog) return;
    invalidateCatalogRequests('task');
    try {
      const data = await readJson(await fetch('/api/tasks/' + id));
      document.getElementById('task-form').reset();
      taskField('id').value = String(id);
      taskField('cwd').value = data.cwd || '';
      taskField('cwd').readOnly = true;
      taskField('cwd-picker').hidden = true;
      taskField('name').value = data.name || '';
      taskField('prompt').value = data.prompt || '';
      taskField('category').value = data.category || 'general';
      taskField('batch').value = data.batchId || '';
      const depEl = taskField('depends-on');
      if (depEl) {
        depEl.replaceChildren(new Option(data.dependsOn ? '#' + data.dependsOn : text('template.dependsOnNone'), data.dependsOn ? String(data.dependsOn) : ''));
        depEl.value = data.dependsOn ? String(data.dependsOn) : '';
        depEl.disabled = true;
      }
      setSegmentValue('task-importance', data.importance ?? 3);
      setSegmentValue('task-urgency', data.urgency ?? 3);
      taskField('max-retries').value = String(data.maxRetries ?? 3);
      setDuration('task-retry-backoff', data.retryBackoffMs ?? 30000);
      setDuration('task-timeout', data.timeoutMs);
      taskField('dialog-title').textContent = text('task.editTitle');
      taskField('save').textContent = text('action.updateTask');
      updateTaskProjectStatus();
      setPreferredVariant('task', data.model || 'default', data.variant || '');
      resetCatalog('task');
      dialog.showModal();
      loadCatalog('task', data.agent || '', data.model || 'default', true);
      setTimeout(function () { taskField('name').focus(); }, 40);
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  async function saveTask(event) {
    event.preventDefault();
    const form = document.getElementById('task-form');
    if (!form.reportValidity()) return;
    const id = taskField('id').value;
    const depEl = taskField('depends-on');
    const depRaw = depEl && !depEl.disabled ? depEl.value.trim() : '';
    const body = {
      name: taskField('name').value,
      cwd: taskField('cwd').value,
      agent: taskField('agent').value,
      model: taskField('model').value,
      variant: taskField('variant').value,
      prompt: taskField('prompt').value,
      category: taskField('category').value,
      batchId: taskField('batch').value,
      dependsOn: depRaw ? Number(depRaw) : null,
      importance: Number(taskField('importance').value),
      urgency: Number(taskField('urgency').value),
      maxRetries: Number(taskField('max-retries').value),
      retryBackoff: readDuration('task-retry-backoff'),
      timeout: readDuration('task-timeout'),
    };
    const button = taskField('save');
    button.disabled = true;
    try {
      const data = await readJson(await fetch(id ? '/api/tasks/' + id : '/api/tasks', {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }));
      showToast(text(id ? 'feedback.taskUpdated' : 'feedback.taskCreated', { id: data.task.id }));
      document.getElementById('task-dialog').close();
      if (id) {
        scheduleSoftRefresh();
      } else {
        const target = new URL('/?cwd=' + encodeURIComponent(data.task.cwd || ''), location.origin);
        softRefresh(target.toString());
      }
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  }

  // Templates create / edit / actions
  function localDateTime(milliseconds) {
    const date = new Date(milliseconds);
    const local = new Date(milliseconds - date.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 23);
  }

  function updateTemplateScheduleFields() {
    const type = templateField('schedule-type').value;
    const fields = {
      cron: templateField('cron-field'),
      recurring: templateField('interval-field'),
      delayed: templateField('run-at-field'),
    };
    Object.entries(fields).forEach(function (pair) {
      const name = pair[0];
      const node = pair[1];
      if (!node) return;
      node.hidden = name !== type;
      node.querySelectorAll('input,select').forEach(function (ctrl) { ctrl.required = false; });
      const required = name === 'recurring' ? node.querySelector('[id$="-preset"]') : node.querySelector('input');
      if (required) required.required = name === type;
      if (name === 'recurring' && name === type) updateDurationControl('template-interval');
    });
  }

  function setCronPreset(expr) {
    const input = templateField('cron');
    if (input) { input.value = expr; input.focus(); }
  }

  function setOriginalRunAt(epoch) {
    const input = templateField('run-at');
    const local = epoch ? localDateTime(epoch) : '';
    input.value = local;
    input.dataset.originalEpoch = epoch ? String(epoch) : '';
    input.dataset.originalLocal = local;
  }

  function selectedRunAt() {
    const input = templateField('run-at');
    return resolveEditedRunAt(
      input.dataset.originalEpoch ? Number(input.dataset.originalEpoch) : null,
      input.dataset.originalLocal || '',
      input.value,
    );
  }

  function openTemplateCreator() {
    const dialog = document.getElementById('template-dialog');
    if (!dialog) return;
    invalidateCatalogRequests('template');
    const form = document.getElementById('template-form');
    form.reset();
    templateField('id').value = '';
    setPreferredVariant('template', 'default', '');
    templateField('dialog-title').textContent = text('template.createTitle');
    templateField('cwd').value = form.dataset.defaultCwd || '';
    setDuration('template-interval', 3600000);
    setDuration('template-retry-backoff', 30000);
    setDuration('template-timeout', null);
    setOriginalRunAt(null);
    templateField('run-at').value = localDateTime(Date.now() + 3600000);
    setSegmentValue('template-importance', 3);
    setSegmentValue('template-urgency', 3);
    updateTemplateScheduleFields();
    resetCatalog('template');
    dialog.showModal();
    if (templateField('cwd').value) loadCatalog('template');
    setTimeout(function () { templateField('name').focus(); }, 40);
  }

  async function openTemplateEditor(id) {
    const dialog = document.getElementById('template-dialog');
    if (!dialog) return;
    invalidateCatalogRequests('template');
    try {
      const data = await readJson(await fetch('/api/templates/' + id));
      document.getElementById('template-form').reset();
      templateField('id').value = String(id);
      templateField('dialog-title').textContent = text('template.editTitle');
      templateField('name').value = data.name || '';
      templateField('cwd').value = data.cwd || '';
      templateField('prompt').value = data.prompt || '';
      templateField('schedule-type').value = data.scheduleType;
      templateField('cron').value = data.cronExpr || '';
      setDuration('template-interval', data.intervalMs);
      setOriginalRunAt(data.runAt || null);
      if (!data.runAt) templateField('run-at').value = localDateTime(Date.now() + 3600000);
      templateField('category').value = data.category || 'general';
      templateField('batch').value = data.batchId || '';
      setSegmentValue('template-importance', data.importance ?? 3);
      setSegmentValue('template-urgency', data.urgency ?? 3);
      templateField('max-instances').value = String(data.maxInstances ?? 1);
      templateField('max-retries').value = String(data.maxRetries ?? 3);
      setDuration('template-retry-backoff', data.retryBackoffMs ?? 30000);
      setDuration('template-timeout', data.timeoutMs);
      updateTemplateScheduleFields();
      setPreferredVariant('template', data.model || 'default', data.variant || '');
      resetCatalog('template');
      dialog.showModal();
      loadCatalog('template', data.agent || '', data.model || 'default', true);
      setTimeout(function () { templateField('name').focus(); }, 40);
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  async function saveTemplate(event) {
    event.preventDefault();
    const form = document.getElementById('template-form');
    if (!form.reportValidity()) return;
    const id = templateField('id').value;
    const type = templateField('schedule-type').value;
    const body = {
      name: templateField('name').value,
      cwd: templateField('cwd').value,
      agent: templateField('agent').value,
      model: templateField('model').value,
      variant: templateField('variant').value,
      prompt: templateField('prompt').value,
      scheduleType: type,
      cronExpr: templateField('cron').value,
      interval: readDuration('template-interval'),
      runAt: type === 'delayed' ? selectedRunAt() : null,
      category: templateField('category').value,
      batchId: templateField('batch').value,
      importance: Number(templateField('importance').value),
      urgency: Number(templateField('urgency').value),
      maxInstances: Number(templateField('max-instances').value),
      maxRetries: Number(templateField('max-retries').value),
      retryBackoff: readDuration('template-retry-backoff'),
      timeout: readDuration('template-timeout'),
    };
    const button = templateField('save');
    button.disabled = true;
    try {
      await readJson(await fetch(id ? '/api/templates/' + id : '/api/templates', {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }));
      showToast(text(id ? 'feedback.templateUpdated' : 'feedback.templateCreated'));
      document.getElementById('template-dialog').close();
      scheduleSoftRefresh();
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function enableTmpl(id) {
    try {
      await readJson(await fetch('/api/templates/' + id + '/enable', { method: 'POST' }));
      scheduleSoftRefresh();
    } catch (error) { showToast(error.message, 'error'); }
  }

  async function disableTmpl(id) {
    if (!await ask(text('dialog.disableTemplate'), text('dialog.disableTemplateBody'))) return;
    try {
      await readJson(await fetch('/api/templates/' + id + '/disable', { method: 'POST' }));
      scheduleSoftRefresh();
    } catch (error) { showToast(error.message, 'error'); }
  }

  async function deleteTmpl(id) {
    if (!await ask(text('dialog.deleteTemplate'), text('dialog.deleteTemplateBody'), true)) return;
    try {
      await readJson(await fetch('/api/templates/' + id, { method: 'DELETE' }));
      if (inspectorState.open && inspectorState.type === 'template' && inspectorState.id === id) closeInspector();
      scheduleSoftRefresh();
    } catch (error) { showToast(error.message, 'error'); }
  }

  async function triggerTmpl(id) {
    if (!await ask(text('dialog.triggerTemplate'), text('dialog.triggerTemplateBody'))) return;
    try {
      const data = await readJson(await fetch('/api/templates/' + id + '/trigger', { method: 'POST' }));
      showToast(text('feedback.triggered', { id: data.taskId }));
      scheduleSoftRefresh();
    } catch (error) { showToast(error.message, 'error'); }
  }

  // System config, restart, clear database
  async function clearDatabase() {
    if (!await askDanger()) return;
    try {
      const data = await readJson(await fetch('/api/database/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: 'CLEAR' }),
      }));
      showToast(text('feedback.databaseCleared', { path: data.backupPath }));
      scheduleSoftRefresh();
    } catch (error) { showToast(error.message, 'error'); }
  }

  async function confirmGatewayRestart(runningCount) {
    const body = (runningCount || 0) > 0
      ? text('dialog.restartGatewayRunningBody', { count: runningCount })
      : text('dialog.restartGatewayBody');
    return await ask(text('dialog.restartGateway'), body);
  }

  async function restartGateway() {
    try {
      const data = await readJson(await fetch('/api/gateway/restart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: 'RESTART' }),
      }));
      showToast(text('feedback.restarting'));
      for (let attempt = 0; attempt < 120; attempt++) {
        await new Promise(function (resolve) { setTimeout(resolve, 500); });
        try {
          const status = await readJson(await fetch('/api/gateway/status', { cache: 'no-store' }));
          if (status.pid !== data.previousPid && status.managed && status.ready && !status.restartRequired) {
            softRefresh(location.href);
            return true;
          }
        } catch (_) {}
      }
      showToast(text('feedback.restartTimeout'), 'error');
      return false;
    } catch (error) {
      showToast(error.message, 'error');
      return false;
    }
  }

  async function saveConfig(restartAfterSave, runningCount) {
    if (restartAfterSave && !await confirmGatewayRestart(runningCount || 0)) return;
    const form = document.getElementById('config-form');
    const ms = function (input, factor) { return Math.round(Number(input.value) * factor); };
    const data = {
      worker: {
        maxConcurrency: Number(form.mc.value),
        pollIntervalMs: ms(form.pi, 1),
        heartbeatIntervalMs: ms(form.hi, 1000),
        taskTimeoutMs: ms(form.to, 60000),
      },
      scheduler: {
        enabled: form.se.checked,
        checkIntervalMs: ms(form.si, 1),
      },
      watchdog: {
        heartbeatTimeoutMs: ms(form.wt, 1000),
        checkIntervalMs: ms(form.wci, 1000),
        cleanupIntervalMs: ms(form.wcl, 3600000),
        retentionDays: Number(form.rd.value),
      },
    };
    try {
      await readJson(await fetch('/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }));
      showToast(text('feedback.configSaved'));
      if (restartAfterSave) {
        const restarted = await restartGateway();
        if (!restarted) softRefresh(location.href);
      } else {
        softRefresh(location.href);
      }
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  // Keyboard shortcuts: /, N, J/K, Enter, Esc, Cmd/Ctrl+Enter
  let focusedRowIndex = -1;
  function getNavigableRows() {
    return Array.from(document.querySelectorAll('tr[data-task-row], tr[data-run-row], tr[data-template-row]'));
  }
  function getRowEntity(row) {
    if (!row) return null;
    if (row.dataset.taskId) return { type: 'task', id: Number(row.dataset.taskId) };
    if (row.dataset.runId) return { type: 'run', id: Number(row.dataset.runId) };
    if (row.dataset.templateId) return { type: 'template', id: Number(row.dataset.templateId) };
    return null;
  }
  function openRowInspector(row, preserveTab) {
    const entity = getRowEntity(row);
    if (!entity || !(entity.id > 0)) return;
    if (entity.type === 'task') {
      openTaskInspector(entity.id, preserveTab ? inspectorState.tab : undefined);
    } else if (entity.type === 'run') {
      openRunInspector(entity.id);
    } else if (entity.type === 'template') {
      openTemplateInspector(entity.id);
    }
  }

  document.addEventListener('keydown', function (event) {
    const target = event.target;
    const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
    const inputType = tag === 'input' ? String(target.type || 'text').toLowerCase() : '';
    const inInput = (tag === 'input' && inputType !== 'checkbox' && inputType !== 'radio')
      || tag === 'textarea' || tag === 'select' || (target && target.isContentEditable);
    const anyDialogOpen = Boolean(document.querySelector('dialog[open]'));

    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && target && target.closest) {
      const form = target.closest('#task-form, #template-form');
      const dialog = form ? form.closest('dialog[open]') : null;
      if (form && dialog) {
        const submitBtn = form.querySelector('button[type="submit"]');
        if (!submitBtn || !submitBtn.disabled) {
          event.preventDefault();
          form.requestSubmit();
        }
        return;
      }
    }

    if (event.key === 'Escape') {
      const active = document.activeElement;
      if (active && active.id === 'task-search-input') {
        event.preventDefault();
        if (active.value) {
          active.value = '';
          clearTimeout(searchDebounce);
          updateTaskQuery({ search: '' });
        } else {
          active.blur();
        }
        return;
      }
      closeAllMenus();
      if (inspectorState.open && !anyDialogOpen) {
        closeInspector();
      }
      return;
    }
    if (inInput || anyDialogOpen || event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === '/') {
      const search = document.getElementById('task-search-input');
      if (search) {
        event.preventDefault();
        search.focus();
        search.select();
      }
    } else if (event.key === 'n' || event.key === 'N') {
      if (document.getElementById('task-dialog')) {
        event.preventDefault();
        openTaskCreator();
      } else if (document.getElementById('template-dialog')) {
        event.preventDefault();
        openTemplateCreator();
      }
    } else if (event.key === 'j' || event.key === 'k') {
      const rows = getNavigableRows();
      if (rows.length === 0) return;
      event.preventDefault();
      if (focusedRowIndex < 0 && inspectorState.open && inspectorState.id) {
        focusedRowIndex = rows.findIndex(function (r) {
          const entity = getRowEntity(r);
          return entity && entity.type === inspectorState.type && entity.id === inspectorState.id;
        });
      }
      focusedRowIndex = event.key === 'j'
        ? Math.min(rows.length - 1, focusedRowIndex + 1)
        : Math.max(0, focusedRowIndex - 1);
      rows.forEach(function (r, idx) { r.classList.toggle('row-focused', idx === focusedRowIndex); });
      const activeRow = rows[focusedRowIndex];
      activeRow.scrollIntoView({ block: 'nearest' });
      if (inspectorState.open) {
        openRowInspector(activeRow, true);
      }
    } else if (event.key === 'Enter' && focusedRowIndex >= 0) {
      const rows = getNavigableRows();
      const row = rows[focusedRowIndex];
      if (row) {
        event.preventDefault();
        openRowInspector(row, false);
      }
    }
  });

  // Expose handlers to inline event attributes
  Object.assign(window, {
    setTheme: setTheme,
    setLocale: setLocale,
    toggleSidebar: toggleSidebar,
    refreshPage: refreshPage,
    onSearchInput: onSearchInput,
    onAgentFilterChange: onAgentFilterChange,
    onBatchFilterChange: onBatchFilterChange,
    toggleRowMenu: toggleRowMenu,
    toggleTaskSelection: toggleTaskSelection,
    toggleSelectAll: toggleSelectAll,
    clearSelection: clearSelection,
    batchRetrySelected: batchRetrySelected,
    batchCancelSelected: batchCancelSelected,
    batchDeleteSelected: batchDeleteSelected,
    retryTask: retryTask,
    cancelTask: cancelTask,
    deleteTask: deleteTask,
    cloneTask: cloneTask,
    copySessionCommand: copySessionCommand,
    copyRunCommand: copyRunCommand,
    toggleRunLog: toggleRunLog,
    openTaskInspector: openTaskInspector,
    openRunInspector: openRunInspector,
    openTemplateInspector: openTemplateInspector,
    closeInspector: closeInspector,
    showDetail: showDetail,
    showRunDetail: showRunDetail,
    showTemplateDetail: showTemplateDetail,
    openTaskCreator: openTaskCreator,
    openTaskEditor: openTaskEditor,
    saveTask: saveTask,
    openTemplateCreator: openTemplateCreator,
    openTemplateEditor: openTemplateEditor,
    saveTemplate: saveTemplate,
    enableTmpl: enableTmpl,
    disableTmpl: disableTmpl,
    deleteTmpl: deleteTmpl,
    triggerTmpl: triggerTmpl,
    updateTaskProjectStatus: updateTaskProjectStatus,
    scheduleCatalogLoad: scheduleCatalogLoad,
    handleProviderChange: handleProviderChange,
    handleModelChange: handleModelChange,
    handleVariantChange: handleVariantChange,
    openDirectoryPicker: openDirectoryPicker,
    updateDurationControl: updateDurationControl,
    updateTemplateScheduleFields: updateTemplateScheduleFields,
    setSegmentValue: setSegmentValue,
    setCronPreset: setCronPreset,
    clearDatabase: clearDatabase,
    saveConfig: saveConfig,
    restartGateway: restartGateway,
    resolveEditedRunAt: resolveEditedRunAt,
  });
})();
`.trim();
