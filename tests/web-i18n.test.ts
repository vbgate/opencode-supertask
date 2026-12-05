import { describe, expect, test } from 'bun:test';
import {
    ALL_MESSAGE_KEYS,
    clientMessages,
    formatDateTime,
    formatInterval,
    formatRelative,
    getLocaleDefinition,
    LOCALE_REGISTRY,
    negotiateLocale,
    parseLocale,
    SUPPORTED_LOCALES,
    t,
} from '@web/i18n';

describe('Web i18n locale registry', () => {
    test('registers zh-CN, en, and es with complete non-empty translations', () => {
        expect(SUPPORTED_LOCALES).toEqual(['zh-CN', 'en', 'es']);

        for (const entry of LOCALE_REGISTRY) {
            expect(getLocaleDefinition(entry.code).code).toBe(entry.code);
            const bundle = clientMessages(entry.code);
            for (const key of ALL_MESSAGE_KEYS) {
                const value = bundle[key];
                expect(typeof value).toBe('string');
                expect(value.trim().length).toBeGreaterThan(0);
            }
        }
    });

    test('resolves exact codes, aliases, and regional subtags case-insensitively', () => {
        expect(parseLocale('zh')).toBe('zh-CN');
        expect(parseLocale('zh-Hans')).toBe('zh-CN');
        expect(parseLocale('zh_TW')).toBe('zh-CN');
        expect(parseLocale('EN-gb')).toBe('en');
        expect(parseLocale('es')).toBe('es');
        expect(parseLocale('es-MX')).toBe('es');
        expect(parseLocale('es_AR')).toBe('es');
        expect(parseLocale('fr-FR')).toBeNull();
        expect(parseLocale('')).toBeNull();
    });

    test('negotiates Accept-Language headers honoring q weights and fallback', () => {
        expect(negotiateLocale('es-ES,es;q=0.9,en;q=0.8')).toBe('es');
        expect(negotiateLocale('fr-FR,fr;q=0.9,es-MX;q=0.8,en;q=0.7')).toBe('es');
        expect(negotiateLocale('en;q=0.5,es;q=0.9')).toBe('es');
        expect(negotiateLocale('es;q=0,en;q=0.8')).toBe('en');
        expect(negotiateLocale('de-DE,fr;q=0.8')).toBe('zh-CN');
        expect(negotiateLocale(undefined)).toBe('zh-CN');
    });

    test('renders Spanish messages and Intl formatting via es-ES', () => {
        expect(t('es', 'page.tasks.title')).toBe('Cola de tareas');
        expect(t('es', 'feedback.taskCreated', { id: 42 })).toBe('Tarea #42 encolada');
        expect(formatInterval(120_000, 'es')).toBe('2 min');
        expect(formatDateTime(new Date('2026-12-05T09:30:00Z'), 'es').length).toBeGreaterThan(0);
        expect(formatRelative(Date.now() + 120_000, 'es').length).toBeGreaterThan(0);
    });
});
