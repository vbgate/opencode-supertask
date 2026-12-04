import { basename } from 'path';
import type { TaskStatus } from '@core/db/schema';
import type { DashboardOverview, TaskCompactRow } from '@core/services/task.service';
import type { TaskRunMeta } from '@core/services/task-run.service';
import {
    esc,
    formatCountdown,
    formatDuration,
    statusText,
    t,
    type Locale,
} from '../i18n';
import { icon } from '../icons';
import {
    durationControl,
    emptyState,
    LEGACY_PROJECT_FILTER,
    pagination,
    segmentControl,
} from '../layout';
import { extractFirstErrorSummary, isValidSessionId } from '../log-presenter';

export interface TasksViewParams {
    locale: Locale;
    tasks: TaskCompactRow[];
    latestRuns: Map<number, TaskRunMeta>;
    activeBatchIds: Set<string>;
    dependencyStatuses: Map<number, string | null>;
    overview: DashboardOverview;
    statusFilter: string;
    projectFilter: string;
    cwdFilter: string;
    legacyProjectFilter: boolean;
    search: string;
    agentFilter: string;
    batchFilter: string;
    templateIdFilter: number | null;
    availableAgents: string[];
    availableBatches: string[];
    page: number;
    totalPages: number;
    filteredTotal: number;
}

const TASK_STATUSES = new Set<TaskStatus>([
    'pending', 'running', 'done', 'failed', 'dead_letter', 'cancelled',
]);

function safeStatus(value: string | null): TaskStatus | 'unknown' {
    return value && TASK_STATUSES.has(value as TaskStatus) ? value as TaskStatus : 'unknown';
}

function buildTaskListUrl(params: {
    status?: string;
    cwd?: string;
    search?: string;
    agent?: string;
    batchId?: string;
    templateId?: number | null;
    page?: number;
}): string {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.cwd) qs.set('cwd', params.cwd);
    if (params.search) qs.set('search', params.search);
    if (params.agent) qs.set('agent', params.agent);
    if (params.batchId) qs.set('batchId', params.batchId);
    if (params.templateId) qs.set('templateId', String(params.templateId));
    if (params.page && params.page > 1) qs.set('page', String(params.page));
    const q = qs.toString();
    return q ? `/?${q}` : '/';
}

export function renderTasksView(params: TasksViewParams): { title: string; topbar: string; body: string } {
    const {
        locale,
        tasks,
        latestRuns,
        activeBatchIds,
        dependencyStatuses,
        overview,
        statusFilter,
        projectFilter,
        cwdFilter,
        legacyProjectFilter,
        search,
        agentFilter,
        batchFilter,
        templateIdFilter,
        availableAgents,
        availableBatches,
        page,
        totalPages,
        filteredTotal,
    } = params;

    const scoped = overview.scoped;
    const viewTitle = legacyProjectFilter
        ? t(locale, 'projects.legacy')
        : cwdFilter
            ? (basename(cwdFilter) || cwdFilter)
            : t(locale, 'page.tasks.title');

    const baseLink = (status: string) => buildTaskListUrl({
        status,
        cwd: projectFilter,
        search,
        agent: agentFilter,
        batchId: batchFilter,
        templateId: templateIdFilter,
    });

    const kpiPills: Array<{ status: string; label: string; count: number; dot?: string }> = [
        { status: '', label: t(locale, 'filter.all'), count: scoped.total },
        { status: 'running', label: statusText(locale, 'running'), count: scoped.activeExecution, dot: 'blue' },
        { status: 'pending', label: statusText(locale, 'pending'), count: scoped.pending },
        { status: 'done', label: statusText(locale, 'done'), count: scoped.done, dot: 'green' },
        { status: 'failed', label: statusText(locale, 'failed'), count: scoped.failed, dot: 'amber' },
        { status: 'dead_letter', label: statusText(locale, 'dead_letter'), count: scoped.dead_letter, dot: 'red' },
        { status: 'cancelled', label: statusText(locale, 'cancelled'), count: scoped.cancelled },
    ];

    const topbar = `
      <h1 class="view-title">${esc(viewTitle)}</h1>
    </div>
    <div class="topbar-right">
      <label class="search-wrap">
        ${icon('search')}
        <input id="task-search-input" type="search" value="${esc(search)}" placeholder="${t(locale, 'filter.searchTasks')}" aria-label="${t(locale, 'filter.searchTasks')}" oninput="onSearchInput(this.value)">
        <span class="kbd-hint">/</span>
      </label>
      <button type="button" class="btn btn-primary" onclick="openTaskCreator()">${icon('plus')}${t(locale, 'action.createTask')}</button>`;

    const statusToolbar = `<div class="status-toolbar">
      <div class="status-strip" role="navigation" aria-label="${t(locale, 'table.status')}">
        ${kpiPills.map((item) => {
            const active = statusFilter === item.status;
            const zero = item.status !== '' && item.count === 0 && !active;
            return `<a href="${esc(baseLink(item.status))}" class="kpi-pill${active ? ' active' : ''}${zero ? ' is-zero' : ''}">${item.dot ? `<span class="kpi-dot ${item.dot}"></span>` : ''}<span>${item.label}</span><span class="kpi-count">${item.count}</span></a>`;
        }).join('')}
      </div>
      ${availableAgents.length > 0 || availableBatches.length > 0 ? `<div class="toolbar-selects">
        ${availableAgents.length > 0 ? `<select class="compact-select" aria-label="${t(locale, 'table.agent')}" onchange="onAgentFilterChange(this.value)">
          <option value="">${t(locale, 'filter.allAgents')}</option>
          ${availableAgents.map((a) => `<option value="${esc(a)}" ${agentFilter === a ? 'selected' : ''}>${esc(a)}</option>`).join('')}
        </select>` : ''}
        ${availableBatches.length > 0 ? `<select class="compact-select" aria-label="${t(locale, 'template.batchId')}" onchange="onBatchFilterChange(this.value)">
          <option value="">${t(locale, 'filter.allBatches')}</option>
          ${availableBatches.map((b) => `<option value="${esc(b)}" ${batchFilter === b ? 'selected' : ''}>${esc(b)}</option>`).join('')}
        </select>` : ''}
      </div>` : ''}
    </div>`;

    const scopeBadges: string[] = [];
    if (templateIdFilter) {
        scopeBadges.push(`<span class="scope-tag">${t(locale, 'filter.templateScope', { id: templateIdFilter })}<a href="${esc(buildTaskListUrl({ status: statusFilter, cwd: projectFilter, search, agent: agentFilter, batchId: batchFilter }))}" aria-label="${t(locale, 'filter.clearFilter')}">×</a></span>`);
    }
    if (search) {
        scopeBadges.push(`<span class="scope-tag">“${esc(search)}”<a href="${esc(buildTaskListUrl({ status: statusFilter, cwd: projectFilter, agent: agentFilter, batchId: batchFilter, templateId: templateIdFilter }))}" aria-label="${t(locale, 'filter.clearFilter')}">×</a></span>`);
    }

    const rows = tasks.map((task) => {
        const status = safeStatus(task.status);
        const latestRun = latestRuns.get(task.id);
        const executionActive = latestRun?.status === 'running';
        const batchId = task.batchId?.trim() || null;
        const canEdit = Boolean(task.cwd?.trim() && ['pending', 'failed', 'dead_letter'].includes(task.status ?? ''));
        const canRetry = task.status === 'failed' || task.status === 'dead_letter';
        const canCancel = ['pending', 'running', 'failed'].includes(task.status ?? '');
        const canDelete = task.status !== 'running' && !executionActive;
        const resumable = isValidSessionId(latestRun?.sessionId);

        // Blocking / retry countdown indicators
        const depStatus = task.dependsOn ? dependencyStatuses.get(task.dependsOn) : undefined;
        const waitingDep = task.status === 'pending' && task.dependsOn && depStatus !== 'done';
        const batchBusy = task.status === 'pending' && batchId !== null && activeBatchIds.has(batchId);
        const retryCountdown = task.status === 'failed' ? formatCountdown(task.retryAfter, locale) : null;

        // First-line error summary for failed / dead_letter
        const errorSummary = (task.status === 'dead_letter' || task.status === 'failed')
            ? extractFirstErrorSummary(task.resultLogPreview ?? latestRun?.logPreview)
            : null;

        // Primary action (1-2 high-frequency buttons) + overflow menu (no duplicate items)
        const primaryButtons: string[] = [];
        let primaryAction: 'resume' | 'retry' | 'edit' | null = null;
        if (resumable && latestRun) {
            primaryAction = 'resume';
            primaryButtons.push(`<button type="button" class="btn btn-xs" onclick="copySessionCommand(${latestRun.id})">${icon('copy')}${t(locale, 'action.continueSession')}</button>`);
        } else if (canRetry) {
            primaryAction = 'retry';
            primaryButtons.push(`<button type="button" class="btn btn-xs btn-warning" onclick="retryTask(${task.id})">${t(locale, 'action.retry')}</button>`);
        } else if (canEdit) {
            primaryAction = 'edit';
            primaryButtons.push(`<button type="button" class="btn btn-xs" onclick="openTaskEditor(${task.id})">${t(locale, 'action.edit')}</button>`);
        }
        if (task.status === 'running' && latestRun) {
            primaryButtons.push(`<button type="button" class="btn btn-xs" onclick="openTaskInspector(${task.id},'output')">${t(locale, 'logs.live')}</button>`);
        }

        const menuItems: string[] = [];
        menuItems.push(`<button type="button" class="menu-item" onclick="openTaskInspector(${task.id},'overview')">${icon('terminal')}${t(locale, 'action.details')}</button>`);
        if (canEdit && primaryAction !== 'edit') {
            menuItems.push(`<button type="button" class="menu-item" onclick="openTaskEditor(${task.id})">${icon('edit')}${t(locale, 'action.edit')}</button>`);
        }
        menuItems.push(`<button type="button" class="menu-item" onclick="cloneTask(${task.id})">${icon('clone')}${t(locale, 'action.clone')}</button>`);
        if (resumable && latestRun && primaryAction !== 'resume') {
            menuItems.push(`<button type="button" class="menu-item" onclick="copySessionCommand(${latestRun.id})">${icon('copy')}${t(locale, 'action.continueSession')}</button>`);
        }
        if (canRetry && primaryAction !== 'retry') {
            menuItems.push(`<button type="button" class="menu-item" onclick="retryTask(${task.id})">${icon('refresh')}${t(locale, 'action.retry')}</button>`);
        }
        if (canCancel) {
            menuItems.push(`<button type="button" class="menu-item" onclick="cancelTask(${task.id})">${icon('close')}${t(locale, 'action.cancel')}</button>`);
        }
        if (canDelete) {
            menuItems.push(`<button type="button" class="menu-item danger" onclick="deleteTask(${task.id})">${icon('trash')}${t(locale, 'action.delete')}</button>`);
        }

        return `<tr data-task-row data-task-id="${task.id}" onclick="openTaskInspector(${task.id})">
          <td class="col-check" onclick="event.stopPropagation()"><input type="checkbox" data-task-check value="${task.id}" onchange="toggleTaskSelection(${task.id},this.checked)" aria-label="#${task.id}"></td>
          <td class="col-id">#${task.id}</td>
          <td>
            <div class="task-title-line"><span class="task-name">${esc(task.name)}</span></div>
            ${errorSummary
                ? `<div class="task-error-line" title="${esc(errorSummary)}">${esc(errorSummary)}</div>`
                : `<div class="task-prompt" title="${esc(task.prompt)}">${esc(task.prompt.slice(0, 140))}</div>`}
            <div class="task-meta">
              <span class="tag" title="${esc(task.cwd ?? '')}">${esc(task.cwd ? (basename(task.cwd) || task.cwd) : t(locale, 'projects.legacy'))}</span>
              ${batchId ? `<span class="tag">${esc(batchId)}</span>` : ''}
              ${waitingDep ? `<span class="tag dep">${icon('link')}${t(locale, 'status.waitingDep', { id: task.dependsOn! })}</span>` : ''}
              ${batchBusy ? `<span class="tag warn">${t(locale, 'status.batchBusy')}</span>` : ''}
            </div>
          </td>
          <td><span class="tag">${esc(task.agent)}</span></td>
          <td>
            <span class="badge b-${status}">${statusText(locale, status)}</span>
            ${retryCountdown ? `<div class="status-sub">${t(locale, 'status.retryIn', { duration: retryCountdown })}</div>` : ''}
            ${executionActive && status !== 'running' ? `<div class="status-sub">${t(locale, 'status.executionStillActive')}</div>` : ''}
          </td>
          <td data-num class="small ${executionActive || task.status === 'running' ? '' : 'muted'}">${formatDuration(task.startedAt, task.finishedAt)}</td>
          <td data-num class="small muted">${(task.retryCount ?? 0) > 0 ? `${task.retryCount}/${task.maxRetries ?? 0}` : '—'}</td>
          <td class="col-actions" onclick="event.stopPropagation()">
            <div class="row-actions">
              ${primaryButtons.join('')}
              <div class="menu-wrap">
                <button type="button" class="icon-btn" onclick="toggleRowMenu(this,event)" aria-label="${t(locale, 'action.more')}">${icon('more')}</button>
                <div class="menu-dropdown" hidden>${menuItems.join('')}</div>
              </div>
            </div>
          </td>
        </tr>`;
    }).join('');

    const paginationParts: string[] = [];
    if (statusFilter) paginationParts.push(`status=${encodeURIComponent(statusFilter)}`);
    if (projectFilter) paginationParts.push(`cwd=${encodeURIComponent(projectFilter)}`);
    if (search) paginationParts.push(`search=${encodeURIComponent(search)}`);
    if (agentFilter) paginationParts.push(`agent=${encodeURIComponent(agentFilter)}`);
    if (batchFilter) paginationParts.push(`batchId=${encodeURIComponent(batchFilter)}`);
    if (templateIdFilter) paginationParts.push(`templateId=${templateIdFilter}`);
    const suffix = paginationParts.length > 0 ? `&${paginationParts.join('&')}` : '';

    const projectData = JSON.stringify(
        Object.fromEntries(overview.projects.map((p) => [p.cwd, {
            total: p.total,
            pending: p.pending,
            running: p.running,
            failed: p.failed,
        }])),
    ).replace(/</g, '\\u003c');

    const tableHtml = tasks.length === 0
        ? emptyState(search ? t(locale, 'filter.noResults') : t(locale, 'empty.tasks'))
        : `<div class="table-wrap"><table>
            <thead><tr>
              <th class="col-check"><input id="select-all-tasks" type="checkbox" onchange="toggleSelectAll(this.checked)" aria-label="${t(locale, 'action.selectAll')}"></th>
              <th>ID</th>
              <th>${t(locale, 'table.task')}</th>
              <th>${t(locale, 'table.agent')}</th>
              <th>${t(locale, 'table.status')}</th>
              <th>${t(locale, 'table.duration')}</th>
              <th>${t(locale, 'table.retries')}</th>
              <th class="col-actions">${t(locale, 'table.actions')}</th>
            </tr></thead>
            <tbody>${rows}</tbody>
          </table></div>`;

    const body = `
      ${statusToolbar}
      ${scopeBadges.length > 0 ? `<div class="scope-bar">${scopeBadges.join('')}</div>` : ''}
      <section class="panel">${tableHtml}</section>
      ${pagination(locale, '/', page, totalPages, filteredTotal, suffix)}
      <div id="batch-bar" class="batch-bar" hidden>
        <span id="batch-count" class="batch-count"></span>
        <button type="button" class="btn btn-xs" onclick="batchRetrySelected()">${t(locale, 'batch.retry')}</button>
        <button type="button" class="btn btn-xs btn-warning" onclick="batchCancelSelected()">${t(locale, 'batch.cancel')}</button>
        <button type="button" class="btn btn-xs btn-danger" onclick="batchDeleteSelected()">${t(locale, 'batch.delete')}</button>
        <button type="button" class="btn btn-xs" onclick="clearSelection()">${t(locale, 'action.clearSelection')}</button>
      </div>
      <script type="application/json" id="task-project-data">${projectData}</script>
      <dialog id="task-dialog" class="template-dialog">
        <form id="task-form" data-default-cwd="${esc(cwdFilter)}" onsubmit="saveTask(event)">
          <input id="task-id" type="hidden">
          <div class="dialog-head">
            <h2 id="task-dialog-title">${t(locale, 'task.createTitle')}</h2>
            <button type="button" class="icon-btn" onclick="document.getElementById('task-dialog').close()" aria-label="${t(locale, 'action.close')}">${icon('close')}</button>
          </div>
          <div class="dialog-body">
            <div class="form-grid">
              <label class="form-field"><span>${t(locale, 'template.name')}</span><input id="task-name" required maxlength="200" autocomplete="off"></label>
              <label class="form-field"><span>${t(locale, 'template.cwd')}</span><div class="field-action"><input id="task-cwd" required autocomplete="off" list="task-cwd-options" placeholder="/path/to/project" oninput="updateTaskProjectStatus();scheduleCatalogLoad('task')"><button id="task-cwd-picker" type="button" class="btn" onclick="openDirectoryPicker('task-cwd')">${icon('folder')}${t(locale, 'action.chooseFolder')}</button></div></label>
              <datalist id="task-cwd-options">${overview.projects.map((p) => `<option value="${esc(p.cwd)}"></option>`).join('')}</datalist>
              <label class="form-field"><span>${t(locale, 'template.agent')}</span><select id="task-agent" required><option value="">${t(locale, 'catalog.chooseProject')}</option></select></label>
              <label class="form-field"><span>${t(locale, 'template.model')}</span><div class="model-selector"><select id="task-model-provider" aria-label="${t(locale, 'template.model')}" onchange="handleProviderChange('task')"><option value="">${t(locale, 'catalog.defaultProvider')}</option></select><select id="task-model" required aria-label="${t(locale, 'template.model')}" onchange="handleModelChange('task')" disabled><option value="default">${t(locale, 'catalog.defaultModel')}</option></select></div></label>
              <label class="form-field"><span>${t(locale, 'template.variant')}</span><select id="task-variant" onchange="handleVariantChange('task')" disabled><option value="">${t(locale, 'catalog.defaultVariant')}</option></select></label>
              <label class="form-field"><span>${t(locale, 'template.dependsOn')}</span><select id="task-depends-on"><option value="">${t(locale, 'template.dependsOnNone')}</option></select></label>
              <label class="form-field form-field-wide"><span>${t(locale, 'template.prompt')}</span><textarea id="task-prompt" rows="5" required></textarea></label>
            </div>
            <p id="task-project-status" class="form-note"></p>
            <p id="task-catalog-status" class="form-note catalog-status" role="status" aria-live="polite"></p>
            <details class="advanced-fields">
              <summary>${t(locale, 'template.advanced')}</summary>
              <div class="form-grid">
                <label class="form-field"><span>${t(locale, 'template.batchId')}</span><input id="task-batch" autocomplete="off"></label>
                <label class="form-field"><span>${t(locale, 'template.category')}</span><input id="task-category" autocomplete="off" value="general"></label>
                <div class="form-field"><span>${t(locale, 'template.importance')}</span>${segmentControl('task-importance', 3)}</div>
                <div class="form-field"><span>${t(locale, 'template.urgency')}</span>${segmentControl('task-urgency', 3)}</div>
                <label class="form-field"><span>${t(locale, 'template.maxRetries')}</span><input id="task-max-retries" type="number" min="0" max="1000" step="1" value="3" required></label>
                <label class="form-field"><span>${t(locale, 'template.retryBackoff')}</span>${durationControl(locale, 'task-retry-backoff', 30_000, 'retry')}</label>
                <label class="form-field"><span>${t(locale, 'template.timeout')}</span>${durationControl(locale, 'task-timeout', null, 'timeout')}</label>
              </div>
            </details>
          </div>
          <div class="dialog-actions">
            <button type="button" class="btn" onclick="document.getElementById('task-dialog').close()">${t(locale, 'action.cancel')}</button>
            <button id="task-save" type="submit" class="btn btn-primary">${t(locale, 'action.saveTask')}</button>
          </div>
        </form>
      </dialog>`;

    return {
        title: viewTitle,
        topbar,
        body,
    };
}
