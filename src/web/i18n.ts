import {
    ALL_MESSAGE_KEYS,
    DEFAULT_LOCALE,
    FALLBACK_LOCALE,
    getLocaleDefinition,
    isKnownMessageKey,
    LOCALE_REGISTRY,
    negotiateLocale,
    parseLocale,
    resolveMessage,
    SUPPORTED_LOCALES,
    type Locale,
    type LocaleDefinition,
    type MessageKey,
    type Messages,
} from './locales';

export type { Locale, LocaleDefinition, MessageKey, Messages };
export {
    ALL_MESSAGE_KEYS,
    DEFAULT_LOCALE,
    FALLBACK_LOCALE,
    getLocaleDefinition,
    LOCALE_REGISTRY,
    negotiateLocale,
    parseLocale,
    SUPPORTED_LOCALES,
};

export type ActiveTab = 'tasks' | 'templates' | 'runs' | 'system';

export function t(
    locale: Locale,
    key: MessageKey,
    values: Record<string, string | number> = {},
): string {
    const template = resolveMessage(locale, key);
    return template.replace(/\{([a-zA-Z]+)\}/g, (_, name: string) => String(values[name] ?? `{${name}}`));
}

export function statusText(locale: Locale, status: string): string {
    const key = `status.${status}`;
    return isKnownMessageKey(key) ? t(locale, key) : t(locale, 'status.unknown');
}

export function runStatusText(locale: Locale, status: string): string {
    const key = `runStatus.${status}`;
    return isKnownMessageKey(key) ? t(locale, key) : t(locale, 'status.unknown');
}

export function resolveEditedRunAt(
    originalEpoch: number | null,
    originalLocal: string,
    currentLocal: string,
): number {
    if (originalEpoch !== null && originalLocal === currentLocal) return originalEpoch;
    return new Date(currentLocal).getTime();
}

export function formatRelative(timestamp: number | null, locale: Locale): string {
    if (!timestamp) return '—';
    const deltaMs = timestamp - Date.now();
    const abs = Math.abs(deltaMs);
    const { intlLocale } = getLocaleDefinition(locale);
    const formatter = new Intl.RelativeTimeFormat(intlLocale, { numeric: 'auto' });
    if (abs < 60_000) return formatter.format(Math.round(deltaMs / 1000), 'second');
    if (abs < 3_600_000) return formatter.format(Math.round(deltaMs / 60_000), 'minute');
    if (abs < 86_400_000) return formatter.format(Math.round(deltaMs / 3_600_000), 'hour');
    return formatter.format(Math.round(deltaMs / 86_400_000), 'day');
}

export function formatFuture(timestamp: number | null, locale: Locale): string {
    if (!timestamp) return '—';
    if (timestamp < Date.now()) return t(locale, 'schedule.overdue');
    return formatRelative(timestamp, locale);
}

export function formatDateTime(value: Date | number | null, locale: Locale): string {
    if (!value) return '—';
    const date = value instanceof Date ? value : new Date(value);
    const { intlLocale } = getLocaleDefinition(locale);
    return new Intl.DateTimeFormat(intlLocale, {
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    }).format(date);
}

export function formatInterval(milliseconds: number, locale: Locale): string {
    const { intlLocale } = getLocaleDefinition(locale);
    const formatter = new Intl.NumberFormat(intlLocale, {
        maximumFractionDigits: 1,
    });
    if (milliseconds < 60_000) {
        return t(locale, 'schedule.seconds', { count: formatter.format(milliseconds / 1_000) });
    }
    if (milliseconds < 3_600_000) {
        return t(locale, 'schedule.minutes', { count: formatter.format(milliseconds / 60_000) });
    }
    if (milliseconds < 86_400_000) {
        return t(locale, 'schedule.hours', { count: formatter.format(milliseconds / 3_600_000) });
    }
    return t(locale, 'schedule.days', { count: formatter.format(milliseconds / 86_400_000) });
}

export function formatDuration(startAt: Date | null, endAt: Date | null): string {
    if (!startAt) return '—';
    const start = new Date(startAt).getTime();
    const end = endAt ? new Date(endAt).getTime() : Date.now();
    const diffMs = end - start;
    if (diffMs < 1000) return '<1s';
    const seconds = Math.floor(diffMs / 1000);
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

export function formatCountdown(targetMs: number | null, locale: Locale): string | null {
    if (!targetMs) return null;
    const remaining = targetMs - Date.now();
    if (remaining <= 0) return null;
    return formatInterval(remaining, locale);
}

export function clientMessages(locale: Locale): Record<string, string> {
    return Object.fromEntries(
        ALL_MESSAGE_KEYS.map((key) => [key, t(locale, key)]),
    );
}

export function esc(value: string | null | undefined): string {
    if (!value) return '';
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
