import { createHash } from 'crypto';
import type { Context } from 'hono';
import { APP_CSS } from './assets/styles';
import { APP_JS } from './assets/client';

function hashContent(content: string): string {
    return createHash('sha256').update(content).digest('hex').slice(0, 12);
}

export const CSS_HASH = hashContent(APP_CSS);
export const JS_HASH = hashContent(APP_JS);
export const CSS_URL = `/assets/app.css?v=${CSS_HASH}`;
export const JS_URL = `/assets/app.js?v=${JS_HASH}`;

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
