import { createHash } from 'crypto';
import type { Context } from 'hono';
import { APP_CSS } from './assets/styles';
import { APP_JS } from './assets/client';
import { clientMessages, SUPPORTED_LOCALES, type Locale } from './i18n';
import { icon } from './icons';

function hashContent(content: string): string {
    return createHash('sha256').update(content).digest('hex').slice(0, 12);
}

const CLIENT_ICONS = {
    check: icon('check'),
    alert: icon('alert'),
    copy: icon('copy'),
    folder: icon('folder'),
    more: icon('more'),
    trash: icon('trash'),
    terminal: icon('terminal'),
    edit: icon('edit'),
    clone: icon('clone'),
    refresh: icon('refresh'),
    close: icon('close'),
};

interface StaticBundle {
    body: string;
    hash: string;
    url: string;
}

function buildI18nBundle(locale: Locale): StaticBundle {
    const payload = JSON.stringify({
        locale,
        ui: clientMessages(locale),
        icons: CLIENT_ICONS,
    }).replace(/</g, '\\u003c');
    const body = `window.__SUPERTASK_I18N__=${payload};`;
    const hash = hashContent(body);
    return {
        body,
        hash,
        url: `/assets/i18n-${locale}.js?v=${hash}`,
    };
}

const I18N_BUNDLES = Object.fromEntries(
    SUPPORTED_LOCALES.map((locale) => [locale, buildI18nBundle(locale)]),
) as Record<Locale, StaticBundle>;

export const CSS_HASH = hashContent(APP_CSS);
export const JS_HASH = hashContent(APP_JS);
export const CSS_URL = `/assets/app.css?v=${CSS_HASH}`;
export const JS_URL = `/assets/app.js?v=${JS_HASH}`;

export function i18nAssetUrl(locale: Locale): string {
    return I18N_BUNDLES[locale].url;
}

function serveStaticAsset(
    c: Context,
    body: string,
    contentType: string,
    hash: string,
): Response {
    const etag = `"${hash}"`;
    const ifNoneMatch = c.req.header('If-None-Match');
    const cacheControl = c.req.query('v') === hash
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=3600';

    if (ifNoneMatch && ifNoneMatch.split(',').some((tag) => tag.trim() === etag || tag.trim() === `W/${etag}`)) {
        return new Response(null, {
            status: 304,
            headers: {
                ETag: etag,
                'Cache-Control': cacheControl,
            },
        });
    }

    return new Response(body, {
        status: 200,
        headers: {
            'Content-Type': contentType,
            ETag: etag,
            'Cache-Control': cacheControl,
        },
    });
}

export function serveAppCss(c: Context): Response {
    return serveStaticAsset(c, APP_CSS, 'text/css; charset=utf-8', CSS_HASH);
}

export function serveAppJs(c: Context): Response {
    return serveStaticAsset(c, APP_JS, 'application/javascript; charset=utf-8', JS_HASH);
}

export function serveI18nJs(c: Context, locale: Locale): Response {
    const bundle = I18N_BUNDLES[locale];
    return serveStaticAsset(c, bundle.body, 'application/javascript; charset=utf-8', bundle.hash);
}
