import type { TaskRun } from '@core/db/schema';
import { CONFIG_BOUNDS, type GatewayConfig } from '@gateway/config';
import type { getGatewayHealth } from '@gateway/health';
import {
    esc,
    formatDateTime,
    formatDuration,
    formatInterval,
    formatRelative,
    t,
    type Locale,
} from '../i18n';
import { icon } from '../icons';
import { emptyState } from '../layout';
import { maskSessionId } from '../log-presenter';

export interface SystemViewParams {
    locale: Locale;
    config: GatewayConfig;
    runtimeConfig: GatewayConfig | null;
    activeConfig: GatewayConfig;
    configStateText: string;
    managedRestart: boolean;
    configPath: string;
    configExists: boolean;
    health: ReturnType<typeof getGatewayHealth>;
    runningRuns: TaskRun[];
    runningTaskNames: Map<number, string>;
    templateStats: { total: number; enabled: number; disabled: number };
}

export function renderSystemView(params: SystemViewParams): { topbar: string; body: string } {
    const {
        locale,
        config,
        runtimeConfig,
        activeConfig,
        configStateText,
        managedRestart,
        configPath,
        configExists,
        health,
        runningRuns,
        runningTaskNames,
        templateStats,
    } = params;

    const healthOk = health.status === 'ok';
    const topbar = `
      <h1 class="view-title">${t(locale, 'page.system.title')}</h1>
      <div class="kpi-strip">
        <span class="kpi-pill"><span class="kpi-dot ${healthOk ? 'green' : 'red'}"></span><span>${t(locale, healthOk ? 'system.healthy' : 'system.degraded')}</span></span>
        ${health.uptimeMs > 0 ? `<span class="kpi-pill"><span>${t(locale, 'system.uptime')}</span><span class="kpi-count">${formatInterval(health.uptimeMs, locale)}</span></span>` : ''}
      </div>
    </div>
    <div class="topbar-right">`;

    const renderHealthMeta = (key: 'worker' | 'scheduler' | 'watchdog' | 'watchdogCleanup') => {
        const comp = health.components[key];
        const badgeCls = !comp.enabled ? 'b-cancelled' : comp.healthy ? 'b-done' : 'b-dead_letter';
        const badgeLabel = !comp.enabled
            ? t(locale, 'system.disabled')
            : t(locale, comp.healthy ? 'system.healthy' : 'system.degraded');
        const activeStr = formatRelative(comp.lastActivityAt, locale);
        const failHtml = comp.consecutiveFailures > 0
            ? `<span class="health-fail-pill">${t(locale, 'system.failures')} ${comp.consecutiveFailures}</span>`
            : '';
        return {
            badge: `<span class="card-health" data-health-component="${key}">
              <span class="card-health-time" title="${esc(t(locale, 'system.lastActivity'))}">${esc(activeStr)}</span>
              ${failHtml}
              <span class="badge ${badgeCls}">${badgeLabel}</span>
            </span>`,
            error: comp.lastError
                ? `<div class="health-card-err" title="${esc(comp.lastError.message)}">${esc(comp.lastError.message)}</div>`
                : '',
        };
    };

    const hWorker = renderHealthMeta('worker');
    const hScheduler = renderHealthMeta('scheduler');
    const hWatchdog = renderHealthMeta('watchdog');
    const hCleanup = renderHealthMeta('watchdogCleanup');

    const unitInput = (
        name: string,
        savedValue: number,
        runtimeValue: number | null,
        bounds: readonly [number, number],
        factor: number,
        unit: string,
    ) => {
        const displaySaved = savedValue / factor;
        const displayRuntime = runtimeValue !== null ? runtimeValue / factor : null;
        const unitSuffix = unit ? ` ${unit}` : '';
        const diffHtml = displayRuntime !== null && runtimeValue !== savedValue
            ? `<span class="runtime-diff">${t(locale, 'system.runtimeValue')} ${displayRuntime}${unitSuffix}</span>`
            : '';
        return {
            input: `<div class="input-unit${unit ? '' : ' no-unit'}"><input id="${name}" type="number" name="${name}" value="${displaySaved}" min="${bounds[0] / factor}" max="${bounds[1] / factor}" step="${factor === 1 ? 1 : 'any'}">${unit ? `<span>${unit}</span>` : ''}</div>`,
            diffHtml,
        };
    };

    const fMc = unitInput('mc', config.worker.maxConcurrency, runtimeConfig?.worker.maxConcurrency ?? null, CONFIG_BOUNDS.maxConcurrency, 1, '');
    const fPi = unitInput('pi', config.worker.pollIntervalMs, runtimeConfig?.worker.pollIntervalMs ?? null, CONFIG_BOUNDS.pollIntervalMs, 1, t(locale, 'system.milliseconds'));
    const fHi = unitInput('hi', config.worker.heartbeatIntervalMs, runtimeConfig?.worker.heartbeatIntervalMs ?? null, CONFIG_BOUNDS.heartbeatIntervalMs, 1000, t(locale, 'system.seconds'));
    const fTo = unitInput('to', config.worker.taskTimeoutMs, runtimeConfig?.worker.taskTimeoutMs ?? null, CONFIG_BOUNDS.taskTimeoutMs, 60_000, t(locale, 'system.minutes'));
    const fSi = unitInput('si', config.scheduler.checkIntervalMs, runtimeConfig?.scheduler.checkIntervalMs ?? null, CONFIG_BOUNDS.schedulerCheckIntervalMs, 1, t(locale, 'system.milliseconds'));
    const fWt = unitInput('wt', config.watchdog.heartbeatTimeoutMs, runtimeConfig?.watchdog.heartbeatTimeoutMs ?? null, CONFIG_BOUNDS.heartbeatTimeoutMs, 1000, t(locale, 'system.seconds'));
    const fWci = unitInput('wci', config.watchdog.checkIntervalMs, runtimeConfig?.watchdog.checkIntervalMs ?? null, CONFIG_BOUNDS.watchdogCheckIntervalMs, 1000, t(locale, 'system.seconds'));
    const fWcl = unitInput('wcl', config.watchdog.cleanupIntervalMs, runtimeConfig?.watchdog.cleanupIntervalMs ?? null, CONFIG_BOUNDS.cleanupIntervalMs, 3_600_000, t(locale, 'system.hours'));
    const fRd = unitInput('rd', config.watchdog.retentionDays, runtimeConfig?.watchdog.retentionDays ?? null, CONFIG_BOUNDS.retentionDays, 1, t(locale, 'system.days'));

    const runRows = runningRuns.map((run) => {
        const taskName = runningTaskNames.get(run.taskId);
        return `<tr data-run-row data-run-id="${run.id}" onclick="openTaskInspector(${run.taskId},'output')">
      <td class="col-id">#${run.id}</td>
      <td><button type="button" class="link-btn" onclick="event.stopPropagation();openTaskInspector(${run.taskId},'output')">${taskName ? `${esc(taskName)} <span class="faint">#${run.taskId}</span>` : `#${run.taskId}`}</button></td>
      <td class="mono small">${esc(maskSessionId(run.sessionId))}</td>
      <td class="small">${esc(run.model) || '—'}${run.variant ? ` #${esc(run.variant)}` : ''}</td>
      <td class="small">${formatDateTime(run.startedAt, locale)}</td>
      <td class="small muted">${formatRelative(run.heartbeatAt, locale)}</td>
      <td class="mono small" title="${esc(t(locale, 'table.pidTooltip'))}">${run.workerPid ?? '—'} › ${run.childPid ?? '—'}</td>
      <td data-num class="small">${formatDuration(run.startedAt, null)}</td>
    </tr>`;
    }).join('');

    const body = `
      <form id="config-form" onsubmit="event.preventDefault();saveConfig()">
        <div class="settings-grid">
          <section class="settings-card">
            <h2 class="settings-title"><span>${icon('activity')}${t(locale, 'system.worker')}</span>${hWorker.badge}</h2>
            ${hWorker.error}
            <div class="field"><label for="mc">${t(locale, 'system.maxConcurrency')}${fMc.diffHtml}</label>${fMc.input}</div>
            <div class="field"><label for="pi">${t(locale, 'system.pollInterval')}${fPi.diffHtml}</label>${fPi.input}</div>
            <div class="field"><label for="hi">${t(locale, 'system.heartbeatInterval')}${fHi.diffHtml}</label>${fHi.input}</div>
            <div class="field"><label for="to">${t(locale, 'system.taskTimeout')}${fTo.diffHtml}</label>${fTo.input}</div>
          </section>
          <section class="settings-card">
            <h2 class="settings-title"><span>${icon('templates')}${t(locale, 'system.scheduler')}</span>${hScheduler.badge}</h2>
            ${hScheduler.error}
            <div class="switch-field"><label for="se">${t(locale, 'system.schedulerEnabled')}</label><label class="switch"><input id="se" type="checkbox" name="se" ${config.scheduler.enabled ? 'checked' : ''}><span></span></label></div>
            <div class="field"><label for="si">${t(locale, 'system.checkInterval')}${fSi.diffHtml}</label>${fSi.input}</div>
            <div class="info-row"><span class="muted">${t(locale, 'system.activeTemplates')}</span><strong class="num">${templateStats.enabled} / ${templateStats.total}</strong></div>
          </section>
          <section class="settings-card">
            <h2 class="settings-title"><span>${icon('system')}${t(locale, 'system.watchdog')}</span>${hWatchdog.badge}</h2>
            ${hWatchdog.error}
            <div class="field"><label for="wt">${t(locale, 'system.heartbeatTimeout')}${fWt.diffHtml}</label>${fWt.input}</div>
            <div class="field"><label for="wci">${t(locale, 'system.checkInterval')}${fWci.diffHtml}</label>${fWci.input}</div>
            <div class="sub-health-row">
              <span class="sub-health-label">${t(locale, 'system.watchdogCleanup')}</span>
              ${hCleanup.badge}
            </div>
            ${hCleanup.error}
            <div class="field"><label for="wcl">${t(locale, 'system.cleanupInterval')}${fWcl.diffHtml}</label>${fWcl.input}</div>
            <div class="field"><label for="rd">${t(locale, 'system.retentionDays')}${fRd.diffHtml}</label>${fRd.input}</div>
          </section>
        </div>
        <div class="save-row">
          <span class="muted small">${esc(configStateText)}</span>
          <div class="row-actions">
            <button type="submit" class="btn">${t(locale, 'action.save')}</button>
            ${managedRestart ? `<button type="button" class="btn btn-primary" onclick="saveConfig(true,${runningRuns.length})">${t(locale, 'action.saveAndRestart')}</button>` : ''}
          </div>
        </div>
      </form>
      <section class="panel">
        <div class="panel-head"><h2>${t(locale, 'system.runningTasks', { running: runningRuns.length, limit: activeConfig.worker.maxConcurrency })}</h2></div>
        ${runningRuns.length === 0
            ? emptyState(t(locale, 'empty.running'))
            : `<div class="table-wrap"><table>
                <thead><tr>
                  <th>${t(locale, 'table.run')}</th>
                  <th>${t(locale, 'table.task')}</th>
                  <th>${t(locale, 'table.session')}</th>
                  <th>${t(locale, 'table.model')}</th>
                  <th>${t(locale, 'table.startedAt')}</th>
                  <th>${t(locale, 'table.heartbeat')}</th>
                  <th>${t(locale, 'table.pid')}</th>
                  <th>${t(locale, 'table.duration')}</th>
                </tr></thead>
                <tbody>${runRows}</tbody>
              </table></div>`}
      </section>
      <section class="panel">
        <div class="panel-head"><h2>${t(locale, 'system.configFile')}</h2></div>
        <div class="info-list">
          <div class="info-row"><span class="muted">${t(locale, 'system.path')}</span><span class="mono small">${esc(configPath)}</span></div>
          <div class="info-row"><span class="muted">${t(locale, 'system.fileExists')}</span><span class="badge ${configExists ? 'b-done' : 'b-cancelled'}">${t(locale, configExists ? 'system.yes' : 'system.noDefault')}</span></div>
          <div class="info-row"><span class="muted">${t(locale, 'system.lock')}</span><span class="badge ${health.lock.healthy ? 'b-done' : 'b-cancelled'}">${health.lock.pid ? `PID ${health.lock.pid}` : '—'}</span></div>
        </div>
      </section>
      <section class="danger-card">
        <div>
          <h2>${icon('alert')}${t(locale, 'system.danger')}</h2>
          <p>${t(locale, 'system.dangerDescription')}</p>
        </div>
        <button type="button" class="btn btn-danger" onclick="clearDatabase()">${icon('database')}${t(locale, 'action.clearDatabase')}</button>
      </section>`;

    return { topbar, body };
}
