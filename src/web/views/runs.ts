import { basename } from 'path';
import type { TaskRunMeta } from '@core/services/task-run.service';
import {
    esc,
    formatDuration,
    formatRelative,
    runStatusText,
    t,
    type Locale,
} from '../i18n';
import { icon } from '../icons';
import { emptyState, LEGACY_PROJECT_FILTER, pagination } from '../layout';
import { isValidSessionId, maskSessionId } from '../log-presenter';

export interface RunListRow extends TaskRunMeta {
    taskName: string;
    taskAgent: string;
    taskCwd: string | null;
}

export interface RunsViewParams {
    locale: Locale;
    runs: RunListRow[];
    cwdFilter: string;
    statusFilter: string;
    search: string;
    page: number;
    totalPages: number;
    total: number;
    allTotal: number;
}

function buildRunsUrl(status: string, cwd: string, search: string): string {
    const qs = new URLSearchParams();
    if (status) qs.set('status', status);
    if (cwd) qs.set('cwd', cwd);
    if (search) qs.set('search', search);
    const q = qs.toString();
    return q ? `/runs?${q}` : '/runs';
}

export function renderRunsView(params: RunsViewParams): { topbar: string; body: string } {
    const { locale, runs, cwdFilter, statusFilter, search, page, totalPages, total, allTotal } = params;
    const viewTitle = cwdFilter === LEGACY_PROJECT_FILTER
        ? `${t(locale, 'page.runs.title')} · ${t(locale, 'projects.legacy')}`
        : cwdFilter
            ? `${t(locale, 'page.runs.title')} · ${basename(cwdFilter) || cwdFilter}`
            : t(locale, 'page.runs.title');

    const kpis: Array<{ status: string; label: string; dot?: string; count?: number }> = [
        { status: '', label: t(locale, 'filter.all'), count: allTotal },
        { status: 'running', label: t(locale, 'stats.pageRunning'), dot: 'blue' },
        { status: 'done', label: t(locale, 'stats.pageDone'), dot: 'green' },
        { status: 'failed', label: t(locale, 'stats.pageFailed'), dot: 'red' },
    ];

    const topbar = `
      <h1 class="view-title">${esc(viewTitle)}</h1>
      <div class="kpi-strip">
        ${kpis.map((item) => {
            const active = statusFilter === item.status;
            const zero = item.status !== '' && item.count === 0 && !active;
            return `<a href="${esc(buildRunsUrl(item.status, cwdFilter, search))}" class="kpi-pill${active ? ' active' : ''}${zero ? ' is-zero' : ''}">${item.dot ? `<span class="kpi-dot ${item.dot}"></span>` : ''}<span>${item.label}</span>${item.count !== undefined ? `<span class="kpi-count">${item.count}</span>` : ''}</a>`;
        }).join('')}
      </div>
    </div>
    <div class="topbar-right">
      <label class="search-wrap">
        ${icon('search')}
        <input id="task-search-input" type="search" value="${esc(search)}" placeholder="${t(locale, 'filter.searchRuns')}" aria-label="${t(locale, 'filter.searchRuns')}" oninput="onSearchInput(this.value)">
        <span class="kbd-hint">/</span>
      </label>`;

    const rows = runs.map((run) => {
        const status = ['running', 'done', 'failed'].includes(run.status ?? '') ? run.status! : 'unknown';
        const badgeCls = status === 'failed' ? 'rb-failed' : `b-${status}`;
        const resumable = isValidSessionId(run.sessionId);
        const showLogButton = run.hasLog || run.status === 'running';
        return `<tr class="run-summary-row" data-run-row data-run-id="${run.id}" onclick="openRunInspector(${run.id})">`
            + `<td class="col-id">#${run.id}</td>`
            + `<td><div class="task-name">${esc(run.taskName)} <span class="faint">#${run.taskId}</span></div>`
            + `${run.model || run.variant ? `<div class="task-meta">${run.model ? `<span class="tag">${esc(run.model)}</span>` : ''}${run.variant ? `<span class="tag">${esc(run.variant)}</span>` : ''}</div>` : ''}</td>`
            + `<td><span class="tag">${esc(run.taskAgent)}</span></td>`
            + `<td class="mono small muted">${esc(maskSessionId(run.sessionId))}</td>`
            + `<td><span class="badge ${badgeCls}">${runStatusText(locale, status)}</span></td>`
            + `<td data-num class="small">${formatDuration(run.startedAt, run.finishedAt)}</td>`
            + `<td class="small muted">${formatRelative(run.heartbeatAt, locale)}</td>`
            + `<td class="col-actions" onclick="event.stopPropagation()"><div class="row-actions run-actions">`
            + `<span class="action-slot-log">${showLogButton ? `<button type="button" class="btn btn-xs" aria-expanded="false" onclick="toggleRunLog(${run.id},this)">${t(locale, 'action.logs')}</button>` : ''}</span>`
            + `<span class="action-slot-icon">${resumable ? `<button type="button" class="icon-btn icon-btn-xs" onclick="copySessionCommand(${run.id})" aria-label="${esc(t(locale, 'action.continueSession'))}" title="${esc(t(locale, 'action.continueSession'))}">${icon('copy')}</button>` : ''}</span>`
            + `<button type="button" class="btn btn-xs" onclick="openRunInspector(${run.id})">${t(locale, 'action.details')}</button></div></td></tr>`
            + `${showLogButton ? `<tr id="log-${run.id}" class="run-log-row" hidden><td class="run-log-cell" colspan="8"><div id="log-body-${run.id}" class="inline-log-panel"></div></td></tr>` : ''}`;
    }).join('');

    const paginationParts: string[] = [];
    if (statusFilter) paginationParts.push(`status=${encodeURIComponent(statusFilter)}`);
    if (cwdFilter) paginationParts.push(`cwd=${encodeURIComponent(cwdFilter)}`);
    if (search) paginationParts.push(`search=${encodeURIComponent(search)}`);
    const suffix = paginationParts.length > 0 ? `&${paginationParts.join('&')}` : '';

    const scopeBadges: string[] = [];
    if (search) {
        scopeBadges.push(`<span class="scope-tag">“${esc(search)}”<a href="${esc(buildRunsUrl(statusFilter, cwdFilter, ''))}" aria-label="${t(locale, 'filter.clearFilter')}">×</a></span>`);
    }

    const body = `
      ${scopeBadges.length > 0 ? `<div class="scope-bar">${scopeBadges.join('')}</div>` : ''}
      <section class="panel">
        ${runs.length === 0
            ? emptyState(search || statusFilter ? t(locale, 'filter.noResultsRuns') : t(locale, 'empty.runs'))
            : `<div class="table-wrap"><table>
                <thead><tr>
                  <th>${t(locale, 'table.run')}</th>
                  <th>${t(locale, 'table.task')}</th>
                  <th>${t(locale, 'table.agent')}</th>
                  <th>${t(locale, 'table.session')}</th>
                  <th>${t(locale, 'table.status')}</th>
                  <th>${t(locale, 'table.duration')}</th>
                  <th>${t(locale, 'table.heartbeat')}</th>
                  <th class="col-actions">${t(locale, 'table.actions')}</th>
                </tr></thead>
                <tbody>${rows}</tbody>
              </table></div>`}
      </section>
      ${pagination(locale, '/runs', page, totalPages, total, suffix)}`;

    return { topbar, body };
}
