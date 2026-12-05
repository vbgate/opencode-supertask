import type { TaskTemplate } from '@core/db/schema';
import type { DashboardOverview } from '@core/services/task.service';
import {
    esc,
    formatDateTime,
    formatFuture,
    formatInterval,
    formatRelative,
    t,
    type Locale,
} from '../i18n';
import { icon } from '../icons';
import { durationControl, emptyState, pagination, segmentControl } from '../layout';

export interface TemplatesViewParams {
    locale: Locale;
    templates: TaskTemplate[];
    templateStats: { total: number; enabled: number; disabled: number };
    overview: DashboardOverview;
    cwdFilter: string;
    statusFilter: string;
    search: string;
    page: number;
    totalPages: number;
    filteredTotal: number;
}

function buildTemplatesUrl(params: {
    status?: string;
    cwd?: string;
    search?: string;
    page?: number;
}): string {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.cwd) qs.set('cwd', params.cwd);
    if (params.search) qs.set('search', params.search);
    if (params.page && params.page > 1) qs.set('page', String(params.page));
    const q = qs.toString();
    return q ? `/templates?${q}` : '/templates';
}

export function renderTemplatesView(params: TemplatesViewParams): { topbar: string; body: string } {
    const {
        locale,
        templates,
        templateStats,
        overview,
        cwdFilter,
        statusFilter,
        search,
        page,
        totalPages,
        filteredTotal,
    } = params;

    const kpiChips: Array<{ status: string; label: string; count: number; dot?: string }> = [
        { status: '', label: t(locale, 'filter.all'), count: templateStats.total },
        { status: 'enabled', label: t(locale, 'stats.enabled'), count: templateStats.enabled, dot: 'green' },
        { status: 'disabled', label: t(locale, 'stats.disabled'), count: templateStats.disabled },
    ];

    const topbar = `
      <h1 class="view-title">${t(locale, 'page.templates.title')}</h1>
      <div class="kpi-strip">
        ${kpiChips.map((item) => {
            const active = statusFilter === item.status;
            const zero = item.status !== '' && item.count === 0 && !active;
            return `<a href="${esc(buildTemplatesUrl({ status: item.status, cwd: cwdFilter, search }))}" class="kpi-pill${active ? ' active' : ''}${zero ? ' is-zero' : ''}">${item.dot ? `<span class="kpi-dot ${item.dot}"></span>` : ''}<span>${item.label}</span><span class="kpi-count">${item.count}</span></a>`;
        }).join('')}
      </div>
    </div>
    <div class="topbar-right">
      <label class="search-wrap">
        ${icon('search')}
        <input id="task-search-input" type="search" value="${esc(search)}" placeholder="${t(locale, 'filter.searchTemplates')}" aria-label="${t(locale, 'filter.searchTemplates')}" oninput="onSearchInput(this.value)">
        <span class="kbd-hint">/</span>
      </label>
      <button type="button" class="btn btn-primary" onclick="openTemplateCreator()">${icon('plus')}${t(locale, 'action.createTemplate')}</button>`;

    const rows = templates.map((template) => {
        const scheduleType = ['cron', 'recurring', 'delayed'].includes(template.scheduleType)
            ? template.scheduleType as 'cron' | 'recurring' | 'delayed'
            : 'unknown';
        const typeLabel = scheduleType === 'cron' ? t(locale, 'schedule.cron')
            : scheduleType === 'recurring' ? t(locale, 'schedule.recurring')
                : scheduleType === 'delayed' ? t(locale, 'schedule.delayed')
                    : t(locale, 'schedule.unknown');
        let rule = '—';
        if (template.scheduleType === 'cron') rule = template.cronExpr || '—';
        if (template.scheduleType === 'recurring' && template.intervalMs) rule = formatInterval(template.intervalMs, locale);
        if (template.scheduleType === 'delayed') rule = formatDateTime(template.runAt, locale);

        const promptTitle = template.prompt.length > 120 ? ` title="${esc(template.prompt.slice(0, 240))}"` : '';
        return `<tr data-template-row onclick="openTemplateInspector(${template.id})">`
            + `<td class="col-id">#${template.id}</td>`
            + `<td><div class="task-name">${esc(template.name)}</div>`
            + `<div class="task-prompt"${promptTitle}>${esc(template.prompt.slice(0, 120))}</div>`
            + `<div class="task-meta"><span class="tag">${esc(template.agent)}</span>`
            + `${template.model && template.model !== 'default' ? `<span class="tag">${esc(template.model)}</span>` : ''}`
            + `${template.variant ? `<span class="tag">${esc(template.variant)}</span>` : ''}</div></td>`
            + `<td><span class="tag t-${scheduleType}">${typeLabel}</span></td>`
            + `<td class="mono small">${esc(rule)}</td>`
            + `<td><span class="badge ${template.enabled ? 'b-done' : 'b-cancelled'}">${t(locale, template.enabled ? 'schedule.enabled' : 'schedule.disabled')}</span></td>`
            + `<td class="small muted">${formatRelative(template.lastRunAt, locale)}</td>`
            + `<td class="small">${formatFuture(template.nextRunAt, locale)}</td>`
            + `<td class="col-actions" onclick="event.stopPropagation()"><div class="row-actions">`
            + `<button type="button" class="btn btn-xs btn-primary" onclick="triggerTmpl(${template.id})">${t(locale, 'action.trigger')}</button>`
            + `<a class="btn btn-xs" href="/?templateId=${template.id}">${t(locale, 'action.viewTasks')}</a>`
            + `<button type="button" class="icon-btn" data-menu-template-id="${template.id}" data-menu-enabled="${template.enabled ? '1' : '0'}" onclick="toggleRowMenu(this,event)" aria-label="${t(locale, 'action.more')}">${icon('more')}</button>`
            + `</div></td></tr>`;
    }).join('');

    const cronPresets = [
        { expr: '0 * * * *', label: t(locale, 'schedule.cronPreset.hourly') },
        { expr: '0 9 * * *', label: t(locale, 'schedule.cronPreset.daily9') },
        { expr: '0 9 * * 1-5', label: t(locale, 'schedule.cronPreset.weekday9') },
        { expr: '0 9 * * 1', label: t(locale, 'schedule.cronPreset.weeklyMon') },
    ];

    const scopeBadges: string[] = [];
    if (search) {
        scopeBadges.push(`<span class="scope-tag">“${esc(search)}”<a href="${esc(buildTemplatesUrl({ status: statusFilter, cwd: cwdFilter }))}" aria-label="${t(locale, 'filter.clearFilter')}">×</a></span>`);
    }

    const paginationParts: string[] = [];
    if (statusFilter) paginationParts.push(`status=${encodeURIComponent(statusFilter)}`);
    if (cwdFilter) paginationParts.push(`cwd=${encodeURIComponent(cwdFilter)}`);
    if (search) paginationParts.push(`search=${encodeURIComponent(search)}`);
    const suffix = paginationParts.length > 0 ? `&${paginationParts.join('&')}` : '';

    const body = `
      ${scopeBadges.length > 0 ? `<div class="scope-bar">${scopeBadges.join('')}</div>` : ''}
      <section class="panel">
        ${templates.length === 0
            ? emptyState(search || statusFilter ? t(locale, 'filter.noResultsTemplates') : t(locale, 'empty.templates'))
            : `<div class="table-wrap"><table>
                <thead><tr>
                  <th>ID</th>
                  <th>${t(locale, 'table.name')}</th>
                  <th>${t(locale, 'table.type')}</th>
                  <th>${t(locale, 'table.rule')}</th>
                  <th>${t(locale, 'table.status')}</th>
                  <th>${t(locale, 'table.lastRun')}</th>
                  <th>${t(locale, 'table.nextRun')}</th>
                  <th class="col-actions">${t(locale, 'table.actions')}</th>
                </tr></thead>
                <tbody>${rows}</tbody>
              </table></div>`}
      </section>
      ${pagination(locale, '/templates', page, totalPages, filteredTotal, suffix)}
      <dialog id="template-dialog" class="template-dialog">
        <form id="template-form" data-default-cwd="${esc(cwdFilter)}" onsubmit="saveTemplate(event)">
          <input id="template-id" type="hidden">
          <div class="dialog-head">
            <h2 id="template-dialog-title">${t(locale, 'template.createTitle')}</h2>
            <button type="button" class="icon-btn" onclick="document.getElementById('template-dialog').close()" aria-label="${t(locale, 'action.close')}">${icon('close')}</button>
          </div>
          <div class="dialog-body">
            <div class="form-grid">
              <label class="form-field"><span>${t(locale, 'template.name')}</span><input id="template-name" required maxlength="200" autocomplete="off"></label>
              <label class="form-field"><span>${t(locale, 'template.cwd')}</span><div class="field-action"><input id="template-cwd" required autocomplete="off" list="template-cwd-options" placeholder="/path/to/project" oninput="scheduleCatalogLoad('template')"><button type="button" class="btn" onclick="openDirectoryPicker('template-cwd')">${icon('folder')}${t(locale, 'action.chooseFolder')}</button></div></label>
              <datalist id="template-cwd-options">${overview.projects.map((p) => `<option value="${esc(p.cwd)}"></option>`).join('')}</datalist>
              <label class="form-field"><span>${t(locale, 'template.agent')}</span><select id="template-agent" required><option value="">${t(locale, 'catalog.chooseProject')}</option></select></label>
              <label class="form-field"><span>${t(locale, 'template.model')}</span><div class="model-selector"><select id="template-model-provider" aria-label="${t(locale, 'template.model')}" onchange="handleProviderChange('template')"><option value="">${t(locale, 'catalog.defaultProvider')}</option></select><select id="template-model" required aria-label="${t(locale, 'template.model')}" onchange="handleModelChange('template')" disabled><option value="default">${t(locale, 'catalog.defaultModel')}</option></select></div></label>
              <label class="form-field"><span>${t(locale, 'template.variant')}</span><select id="template-variant" onchange="handleVariantChange('template')" disabled><option value="">${t(locale, 'catalog.defaultVariant')}</option></select></label>
              <label class="form-field"><span>${t(locale, 'template.scheduleType')}</span><select id="template-schedule-type" onchange="updateTemplateScheduleFields()"><option value="recurring">${t(locale, 'schedule.recurring')}</option><option value="delayed">${t(locale, 'schedule.delayed')}</option><option value="cron">${t(locale, 'schedule.cron')}</option></select></label>
              <div id="template-cron-field" class="form-field form-field-wide" hidden>
                <span>${t(locale, 'template.cronExpr')}</span>
                <input id="template-cron" autocomplete="off" placeholder="0 9 * * *">
                <div class="cron-presets">${cronPresets.map((p) => `<button type="button" class="preset-chip" onclick="setCronPreset('${p.expr}')">${p.label}</button>`).join('')}</div>
              </div>
              <label id="template-interval-field" class="form-field"><span>${t(locale, 'template.interval')}</span>${durationControl(locale, 'template-interval', 3_600_000, 'interval')}</label>
              <label id="template-run-at-field" class="form-field" hidden><span>${t(locale, 'template.runAt')}</span><input id="template-run-at" type="datetime-local" step="0.001"></label>
              <label class="form-field form-field-wide"><span>${t(locale, 'template.prompt')}</span><textarea id="template-prompt" rows="5" required></textarea></label>
            </div>
            <p id="template-catalog-status" class="form-note catalog-status" role="status" aria-live="polite"></p>
            <details class="advanced-fields">
              <summary>${t(locale, 'template.advanced')}</summary>
              <div class="form-grid">
                <label class="form-field"><span>${t(locale, 'template.batchId')}</span><input id="template-batch" autocomplete="off"></label>
                <label class="form-field"><span>${t(locale, 'template.category')}</span><input id="template-category" autocomplete="off" value="general"></label>
                <div class="form-field"><span>${t(locale, 'template.importance')}</span>${segmentControl('template-importance', 3)}</div>
                <div class="form-field"><span>${t(locale, 'template.urgency')}</span>${segmentControl('template-urgency', 3)}</div>
                <label class="form-field"><span>${t(locale, 'template.maxInstances')}</span><input id="template-max-instances" type="number" min="1" max="1000" step="1" value="1" required></label>
                <label class="form-field"><span>${t(locale, 'template.maxRetries')}</span><input id="template-max-retries" type="number" min="0" max="1000" step="1" value="3" required></label>
                <label class="form-field"><span>${t(locale, 'template.retryBackoff')}</span>${durationControl(locale, 'template-retry-backoff', 30_000, 'retry')}</label>
                <label class="form-field"><span>${t(locale, 'template.timeout')}</span>${durationControl(locale, 'template-timeout', null, 'timeout')}</label>
              </div>
            </details>
          </div>
          <div class="dialog-actions">
            <button type="button" class="btn" onclick="document.getElementById('template-dialog').close()">${t(locale, 'action.cancel')}</button>
            <button id="template-save" type="submit" class="btn btn-primary">${t(locale, 'action.saveTemplate')}</button>
          </div>
        </form>
      </dialog>`;

    return { topbar, body };
}
