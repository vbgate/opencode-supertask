import { basename } from 'path';
import type { DashboardOverview } from '@core/services/task.service';
import type { getGatewayHealth } from '@gateway/health';
import { CSS_URL, i18nAssetUrl, JS_URL } from './assets';
import {
    esc,
    formatInterval,
    getLocaleDefinition,
    LOCALE_REGISTRY,
    t,
    type ActiveTab,
    type Locale,
    type MessageKey,
} from './i18n';
import { icon, iconSprite } from './icons';

export const LEGACY_PROJECT_FILTER = '__supertask_legacy__';

export interface SidebarContext {
    overview: DashboardOverview;
    activeProject: string;
    templateEnabledCount: number;
    maxConcurrency: number;
    health: ReturnType<typeof getGatewayHealth>;
}

export interface LayoutOptions {
    locale: Locale;
    activeTab: ActiveTab;
    title?: string;
    topbar: string;
    body: string;
    sidebar: SidebarContext;
}

const PAGE_TITLE_KEYS: Record<ActiveTab, MessageKey> = {
    tasks: 'page.tasks.title',
    templates: 'page.templates.title',
    runs: 'page.runs.title',
    system: 'page.system.title',
};

function projectLink(activeTab: ActiveTab, cwd: string): string {
    const base = activeTab === 'runs' ? '/runs' : '/';
    return cwd ? `${base}?cwd=${encodeURIComponent(cwd)}` : base;
}

function renderProjectSlots(
    running: number,
    pending: number,
    failed: number,
): string {
    return `<span class="proj-slot running${running === 0 ? ' is-zero' : ''}">${running}</span>`
        + `<span class="proj-slot pending${pending === 0 ? ' is-zero' : ''}">${pending}</span>`
        + `<span class="proj-slot failed${failed === 0 ? ' is-zero' : ''}">${failed}</span>`;
}

function renderSidebarProjects(locale: Locale, activeTab: ActiveTab, sidebar: SidebarContext): string {
    const { overview, activeProject } = sidebar;
    const globalIssues = overview.global.failed + overview.global.dead_letter;
    const allItem = `<a class="project-item${activeProject === '' ? ' active' : ''}" href="${projectLink(activeTab, '')}">`
        + `<div class="proj-top"><span class="proj-name">${t(locale, 'projects.all')}</span><span class="proj-total num">${overview.global.total}</span></div>`
        + `<div class="proj-metrics" title="${esc(t(locale, 'projects.counts', { running: overview.global.activeExecution, pending: overview.global.pending, failed: globalIssues }))}">${renderProjectSlots(overview.global.activeExecution, overview.global.pending, globalIssues)}</div></a>`;

    const legacyItem = overview.hasLegacyCwd
        ? `<a class="project-item${activeProject === LEGACY_PROJECT_FILTER ? ' active' : ''}" href="${projectLink(activeTab, LEGACY_PROJECT_FILTER)}">`
            + `<div class="proj-top"><span class="proj-name">${t(locale, 'projects.legacy')}</span><span class="proj-total num">${overview.legacyTaskCount}</span></div></a>`
        : '';

    const projectItems = overview.projects.map((project) => {
        const label = basename(project.cwd) || project.cwd;
        const total7d = project.done7d + project.failed7d;
        const rate7d = total7d >= 3 ? Math.round((project.done7d / total7d) * 100) : null;
        const rateHtml = rate7d !== null
            ? `<span class="proj-pill rate${rate7d < 80 ? ' warn' : ''}" title="${esc(`${t(locale, 'projects.rate7d')}: ${project.done7d}/${total7d}`)}">${rate7d}%</span>`
            : total7d > 0
                ? `<span class="proj-pill rate muted-rate" title="${esc(`${t(locale, 'projects.rate7d')}: ${project.done7d}/${total7d}`)}">${project.done7d}/${total7d}</span>`
                : '';
        return `<a class="project-item${activeProject === project.cwd ? ' active' : ''}" href="${esc(projectLink(activeTab, project.cwd))}" title="${esc(project.cwd)}">`
            + `<div class="proj-top"><span class="proj-name">${esc(label)}</span><span class="proj-total num">${project.total}</span></div>`
            + `<div class="proj-metrics" title="${esc(t(locale, 'projects.counts', { running: project.running, pending: project.pending, failed: project.failed }))}">${renderProjectSlots(project.running, project.pending, project.failed)}${rateHtml}</div></a>`;
    }).join('');

    return `${allItem}${legacyItem}${projectItems}`;
}

export function renderLayout(options: LayoutOptions): string {
    const { locale, activeTab, topbar, body, sidebar } = options;
    const pageTitle = options.title || t(locale, PAGE_TITLE_KEYS[activeTab]);
    const language = getLocaleDefinition(locale).htmlLang;
    const runningCount = sidebar.overview.global.activeExecution;
    const issueCount = sidebar.overview.global.failed + sidebar.overview.global.dead_letter;
    const healthOk = sidebar.health.status === 'ok';
    const concurrencyPct = Math.min(
        100,
        Math.round((runningCount / Math.max(1, sidebar.maxConcurrency)) * 100),
    );

    const navItems = [
        {
            id: 'tasks' as const,
            href: '/',
            icon: 'tasks' as const,
            badges: `${runningCount > 0 ? `<span class="nav-badge blue">${runningCount}</span>` : ''}${issueCount > 0 ? `<span class="nav-badge red">${issueCount}</span>` : ''}`,
        },
        {
            id: 'templates' as const,
            href: '/templates',
            icon: 'templates' as const,
            badges: sidebar.templateEnabledCount > 0
                ? `<span class="nav-badge">${sidebar.templateEnabledCount}</span>`
                : '',
        },
        {
            id: 'runs' as const,
            href: '/runs',
            icon: 'runs' as const,
            badges: '',
        },
        {
            id: 'system' as const,
            href: '/system',
            icon: 'system' as const,
            badges: healthOk ? '' : '<span class="health-dot-inline degraded"></span>',
        },
    ];

    const bootPayload = JSON.stringify({
        locale,
        activeTab,
        activeProject: sidebar.activeProject,
    }).replace(/</g, '\\u003c');

    return `<!DOCTYPE html><html lang="${language}"><head>`
        + `<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">`
        + `<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#f6f7f9">`
        + `<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect x='2' y='2' width='20' height='20' rx='6' fill='%234f46e5'/%3E%3Cpath d='m7 12 3 3 7-7' fill='none' stroke='white' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">`
        + `<title>${esc(pageTitle)} · SuperTask</title>`
        + `<script>(function(){try{var p=localStorage.getItem('supertask-theme')||'system';var d=p==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):p;document.documentElement.dataset.theme=d;document.documentElement.dataset.themePreference=p}catch(e){}})();</script>`
        + `<link rel="stylesheet" href="${CSS_URL}"></head><body>`
        + `${iconSprite()}`
        + `<a class="skip-link" href="#main">${t(locale, 'a11y.skip')}</a>`
        + `<div id="sidebar-backdrop" class="sidebar-backdrop" onclick="toggleSidebar(false)"></div>`
        + `<div class="workspace"><aside id="sidebar" class="sidebar" aria-label="Sidebar">`
        + `<div class="sidebar-head"><a class="brand" href="/"><span class="brand-mark">${icon('brand')}</span><span>${t(locale, 'app.name')}</span></a>`
        + `<button type="button" class="icon-btn sidebar-close" onclick="toggleSidebar(false)" aria-label="${t(locale, 'action.close')}">${icon('close')}</button></div>`
        + `<nav id="sidebar-nav" class="sidebar-nav" aria-label="Primary">`
        + navItems.map((item) => `<a href="${item.href}" class="nav-item${activeTab === item.id ? ' active' : ''}"${activeTab === item.id ? ' aria-current="page"' : ''}>${icon(item.icon)}<span class="nav-label">${t(locale, `nav.${item.id}` as MessageKey)}</span><span class="nav-badges">${item.badges}</span></a>`).join('')
        + `</nav><div class="sidebar-section-head"><span>${t(locale, 'projects.title')}</span><span class="num">${sidebar.overview.projects.length}</span></div>`
        + `<div id="sidebar-projects" class="project-list">${renderSidebarProjects(locale, activeTab, sidebar)}</div>`
        + `<div class="sidebar-foot"><a id="gateway-pulse" class="pulse-box" href="/system">`
        + `<div class="pulse-row"><span class="pulse-status"><span class="pulse-dot${healthOk ? '' : ' degraded'}"></span>${t(locale, healthOk ? 'system.healthy' : 'system.degraded')}</span>`
        + `<span class="pulse-meta" title="${esc(t(locale, 'system.concurrency'))}">${runningCount} / ${sidebar.maxConcurrency}</span></div>`
        + `<div class="pulse-bar"><div class="pulse-bar-fill" style="width:${concurrencyPct}%"></div></div></a>`
        + `<div class="sidebar-controls"><label class="sidebar-select-wrap lang-select-wrap" aria-label="${t(locale, 'language.label')}">${icon('globe')}`
        + `<select id="lang-select" onchange="setLocale(this.value)" title="${t(locale, 'language.label')}">`
        + LOCALE_REGISTRY.map((entry) => `<option value="${esc(entry.code)}"${entry.code === locale ? ' selected' : ''}>${esc(entry.nativeLabel)}</option>`).join('')
        + `</select></label>`
        + `<label class="sidebar-select-wrap theme-select-wrap" aria-label="${t(locale, 'theme.label')}">${icon('sun')}`
        + `<select id="theme-select" onchange="setTheme(this.value)" title="${t(locale, 'theme.label')}">`
        + `<option value="system">${t(locale, 'theme.system')}</option>`
        + `<option value="light">${t(locale, 'theme.light')}</option>`
        + `<option value="dark">${t(locale, 'theme.dark')}</option></select></label></div></div></aside>`
        + `<div class="main-area"><header id="main-topbar" class="topbar"><div class="topbar-left">`
        + `<button type="button" class="icon-btn menu-btn" onclick="toggleSidebar(true)" aria-label="${t(locale, 'action.openMenu')}">${icon('menu')}</button>${topbar}</div></header>`
        + `<main id="main" tabindex="-1"><div id="page-content" class="content-body">${body}</div></main></div></div>`
        + `<div id="inspector-backdrop" class="inspector-backdrop" onclick="closeInspector()"></div>`
        + `<aside id="inspector-drawer" class="inspector" aria-label="${t(locale, 'details.title')}">`
        + `<div class="inspector-head"><div class="inspector-title-row"><div class="inspector-title-group">`
        + `<h2 id="inspector-title">${t(locale, 'details.title')}</h2><span id="inspector-badge" class="badge" hidden></span></div>`
        + `<button type="button" class="icon-btn" onclick="closeInspector()" aria-label="${t(locale, 'action.close')}">${icon('close')}</button></div>`
        + `<div id="inspector-actions" class="inspector-actions"></div></div>`
        + `<div id="inspector-tabs" class="inspector-tabs" hidden></div><div id="inspector-body" class="inspector-body"></div></aside>`
        + `<div id="global-row-menu" class="menu-dropdown menu-floating" role="menu" hidden></div>`
        + `<div id="toast-region" class="toast-region" popover="manual" role="status" aria-live="polite"></div>`
        + (activeTab === 'tasks' || activeTab === 'templates'
            ? `<dialog id="directory-dialog" class="directory-dialog"><div class="dialog-head"><h2>${t(locale, 'directory.title')}</h2>`
                + `<button type="button" class="icon-btn" onclick="document.getElementById('directory-dialog').close()" aria-label="${t(locale, 'action.close')}">${icon('close')}</button></div>`
                + `<div class="dialog-body"><div class="directory-toolbar">`
                + `<button id="directory-home" type="button" class="btn btn-xs">${t(locale, 'action.home')}</button>`
                + `<button id="directory-up" type="button" class="btn btn-xs">${t(locale, 'action.up')}</button>`
                + `<button id="directory-hidden" type="button" class="btn btn-xs">${t(locale, 'action.showHidden')}</button>`
                + `<div id="directory-path" class="directory-path mono"></div></div><div id="directory-list" class="directory-list"></div></div>`
                + `<div class="dialog-actions"><button type="button" class="btn" onclick="document.getElementById('directory-dialog').close()">${t(locale, 'action.cancel')}</button>`
                + `<button id="directory-choose" type="button" class="btn btn-primary">${icon('folder')}${t(locale, 'action.chooseThisFolder')}</button></div></dialog>`
            : '')
        + `<dialog id="copy-dialog"><div class="dialog-head"><div><h2>${t(locale, 'dialog.copyManualTitle')}</h2><p>${t(locale, 'dialog.copyManualBody')}</p></div>`
        + `<button type="button" class="icon-btn" onclick="document.getElementById('copy-dialog').close()" aria-label="${t(locale, 'action.close')}">${icon('close')}</button></div>`
        + `<div class="dialog-body"><textarea id="copy-manual" class="json-view copy-manual mono" readonly rows="4" spellcheck="false"></textarea></div>`
        + `<div class="dialog-actions"><button type="button" class="btn btn-primary" onclick="document.getElementById('copy-dialog').close()">${t(locale, 'action.close')}</button></div></dialog>`
        + `<dialog id="confirm-dialog"><div class="dialog-head"><h2 id="confirm-title"></h2>`
        + `<button type="button" class="icon-btn" onclick="document.getElementById('confirm-dialog').close('cancel')" aria-label="${t(locale, 'action.close')}">${icon('close')}</button></div>`
        + `<div class="dialog-body"><p id="confirm-body" class="confirm-copy"></p></div>`
        + `<div class="dialog-actions"><button type="button" class="btn" onclick="document.getElementById('confirm-dialog').close('cancel')">${t(locale, 'action.cancel')}</button>`
        + `<button id="confirm-ok" type="button" class="btn btn-primary" onclick="document.getElementById('confirm-dialog').close('confirm')">${t(locale, 'action.confirm')}</button></div></dialog>`
        + (activeTab === 'system'
            ? `<dialog id="danger-dialog"><div class="dialog-head"><h2>${t(locale, 'dialog.clearTitle')}</h2>`
                + `<button type="button" class="icon-btn" onclick="document.getElementById('danger-dialog').close('cancel')" aria-label="${t(locale, 'action.close')}">${icon('close')}</button></div>`
                + `<div class="dialog-body"><p class="confirm-copy"><strong>${t(locale, 'dialog.clearBody')}</strong>${t(locale, 'dialog.clearInstruction')}</p>`
                + `<input id="danger-confirmation" class="danger-input mono" autocomplete="off" spellcheck="false" placeholder="CLEAR" oninput="document.getElementById('danger-ok').disabled=this.value!=='CLEAR'"></div>`
                + `<div class="dialog-actions"><button type="button" class="btn" onclick="document.getElementById('danger-dialog').close('cancel')">${t(locale, 'action.cancel')}</button>`
                + `<button id="danger-ok" type="button" class="btn btn-danger" disabled onclick="document.getElementById('danger-dialog').close('confirm')">${t(locale, 'action.clearDatabase')}</button></div></dialog>`
            : '')
        + `<script type="application/json" id="supertask-boot">${bootPayload}</script>`
        + `<script defer src="${i18nAssetUrl(locale)}"></script>`
        + `<script defer src="${JS_URL}"></script></body></html>`;
}

export function emptyState(title: string, actionHtml = ''): string {
    const actions = actionHtml ? `<div class="empty-actions">${actionHtml}</div>` : '';
    return `<div class="empty-state"><div><div class="empty-icon">${icon('inbox')}</div><h3>${esc(title)}</h3>${actions}</div></div>`;
}

export function pagination(
    locale: Locale,
    basePath: string,
    page: number,
    pages: number,
    total: number,
    suffix = '',
): string {
    if (pages <= 1) return '';
    const previous = page > 1
        ? `<a class="btn btn-xs" href="${basePath}?page=${page - 1}${suffix}">${icon('chevronLeft')}${t(locale, 'pagination.previous')}</a>`
        : '';
    const next = page < pages
        ? `<a class="btn btn-xs" href="${basePath}?page=${page + 1}${suffix}">${t(locale, 'pagination.next')}${icon('chevronRight')}</a>`
        : '';
    return `<div class="pagination">${previous}<span class="summary">${t(locale, 'pagination.summary', { page, pages, total })}</span>${next}</div>`;
}

export function durationControl(
    locale: Locale,
    id: string,
    value: number | null,
    kind: 'interval' | 'retry' | 'timeout',
): string {
    const units = [
        { value: 's', label: t(locale, 'duration.seconds') },
        { value: 'min', label: t(locale, 'duration.minutes') },
        { value: 'h', label: t(locale, 'duration.hours') },
        { value: 'd', label: t(locale, 'duration.days') },
    ];
    const values = kind === 'interval'
        ? [300_000, 900_000, 1_800_000, 3_600_000, 21_600_000, 43_200_000, 86_400_000]
        : kind === 'retry'
            ? [0, 10_000, 30_000, 60_000, 300_000]
            : [300_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000];
    const presets: Array<{ value: string; label: string }> = [
        ...(kind === 'timeout' ? [{ value: '', label: t(locale, 'duration.systemDefault') }] : []),
        ...values.map((milliseconds) => ({
            value: String(milliseconds),
            label: milliseconds === 0
                ? t(locale, 'duration.immediate')
                : kind === 'interval'
                    ? t(locale, 'duration.every', { duration: formatInterval(milliseconds, locale) })
                    : formatInterval(milliseconds, locale),
        })),
        { value: 'custom', label: t(locale, 'duration.custom') },
    ];
    const selected = value === null ? '' : String(value);
    return `<div class="duration-picker"><select id="${id}-preset" onchange="updateDurationControl('${id}')">${presets.map((item) => `<option value="${item.value}" ${item.value === selected ? 'selected' : ''}>${item.label}</option>`).join('')}</select><div id="${id}-custom" class="duration-control" hidden><input id="${id}-value" type="number" min="0" step="any" inputmode="decimal"><select id="${id}-unit" aria-label="${t(locale, 'duration.unit')}">${units.map((item) => `<option value="${item.value}">${item.label}</option>`).join('')}</select></div></div>`;
}

export function segmentControl(id: string, defaultValue = 3): string {
    const buttons = [1, 2, 3, 4, 5].map((num) => (
        `<button type="button" class="seg-btn ${num === defaultValue ? 'active' : ''}" data-val="${num}" aria-pressed="${num === defaultValue}" onclick="setSegmentValue('${id}',${num})">${num}</button>`
    )).join('');
    return `<input id="${id}" type="hidden" value="${defaultValue}"><div class="seg-control" data-seg-for="${id}" role="group">${buttons}</div>`;
}
