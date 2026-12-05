import { EN, type MessageKey, type Messages } from './en';
import { ES } from './es';
import { ZH_CN } from './zh-CN';

export type { MessageKey, Messages };

export interface LocaleDefinition<Code extends string = string> {
    readonly code: Code;
    readonly htmlLang: string;
    readonly intlLocale: string;
    readonly shortLabel: string;
    readonly nativeLabel: string;
    readonly aliases: readonly string[];
    readonly messages: Partial<Messages>;
}

/**
 * Declarative locale registry for the Web Dashboard.
 * To add a new language:
 *   1. Add `src/web/locales/<code>.ts` exporting `Partial<Messages>` (missing keys fall back to EN).
 *   2. Register a single entry below — routing, Accept-Language negotiation, /assets/i18n-<code>.js,
 *      Intl formatting, and the sidebar language selector all update automatically.
 */
export const LOCALE_REGISTRY = [
    {
        code: 'zh-CN',
        htmlLang: 'zh-CN',
        intlLocale: 'zh-CN',
        shortLabel: '中',
        nativeLabel: '中文',
        aliases: ['zh', 'zh-cn', 'zh-hans', 'zh-sg'],
        messages: ZH_CN,
    },
    {
        code: 'en',
        htmlLang: 'en',
        intlLocale: 'en-US',
        shortLabel: 'EN',
        nativeLabel: 'English',
        aliases: ['en', 'en-us', 'en-gb', 'en-au', 'en-ca'],
        messages: EN,
    },
    {
        code: 'es',
        htmlLang: 'es',
        intlLocale: 'es-ES',
        shortLabel: 'ES',
        nativeLabel: 'Español',
        aliases: ['es', 'es-es', 'es-mx', 'es-419', 'es-ar', 'es-co', 'es-cl'],
        messages: ES,
    },
] as const satisfies readonly LocaleDefinition[];

export type Locale = (typeof LOCALE_REGISTRY)[number]['code'];

export const DEFAULT_LOCALE: Locale = 'zh-CN';
export const FALLBACK_LOCALE: Locale = 'en';

export const SUPPORTED_LOCALES: readonly Locale[] = LOCALE_REGISTRY.map((entry) => entry.code);

const DEFINITIONS_BY_CODE = new Map<Locale, LocaleDefinition<Locale>>(
    LOCALE_REGISTRY.map((entry) => [entry.code, entry]),
);

const EXACT_ALIAS_MAP = new Map<string, Locale>();
const PRIMARY_SUBTAG_MAP = new Map<string, Locale>();

for (const entry of LOCALE_REGISTRY) {
    const codeKey = entry.code.toLowerCase();
    EXACT_ALIAS_MAP.set(codeKey, entry.code);
    for (const alias of entry.aliases) {
        EXACT_ALIAS_MAP.set(alias.toLowerCase(), entry.code);
    }
    const primary = codeKey.split('-')[0];
    if (primary && !PRIMARY_SUBTAG_MAP.has(primary)) {
        PRIMARY_SUBTAG_MAP.set(primary, entry.code);
    }
}

export function getLocaleDefinition(locale: Locale): LocaleDefinition<Locale> {
    return DEFINITIONS_BY_CODE.get(locale) ?? DEFINITIONS_BY_CODE.get(DEFAULT_LOCALE)!;
}

export function parseLocale(raw: string | null | undefined): Locale | null {
    if (!raw) return null;
    const normalized = raw.trim().replace(/_/g, '-').toLowerCase();
    if (!normalized) return null;
    const exact = EXACT_ALIAS_MAP.get(normalized);
    if (exact) return exact;
    const primary = normalized.split('-')[0];
    return primary ? (PRIMARY_SUBTAG_MAP.get(primary) ?? null) : null;
}

export function negotiateLocale(
    acceptLanguage: string | null | undefined,
    fallback: Locale = DEFAULT_LOCALE,
): Locale {
    if (!acceptLanguage) return fallback;
    const candidates = acceptLanguage
        .split(',')
        .map((part, index) => {
            const [tagPart, ...params] = part.trim().split(';');
            let weight = 1;
            for (const param of params) {
                const match = /^q=([0-9.]+)$/i.exec(param.trim());
                if (match) {
                    const parsed = Number(match[1]);
                    if (Number.isFinite(parsed)) weight = parsed;
                }
            }
            return { tag: tagPart?.trim() ?? '', weight, index };
        })
        .filter((item) => item.tag.length > 0 && item.weight > 0)
        .sort((left, right) => (right.weight - left.weight) || (left.index - right.index));

    for (const candidate of candidates) {
        const matched = parseLocale(candidate.tag);
        if (matched) return matched;
    }
    return fallback;
}

export function resolveMessage(locale: Locale, key: MessageKey): string {
    const def = getLocaleDefinition(locale);
    return def.messages[key] ?? EN[key];
}

export function isKnownMessageKey(key: string): key is MessageKey {
    return key in EN;
}

export const ALL_MESSAGE_KEYS: readonly MessageKey[] = Object.keys(EN) as MessageKey[];
