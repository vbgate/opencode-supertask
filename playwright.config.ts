import { defineConfig } from '@playwright/test';
import { existsSync, readdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

function hasPlaywrightChromium(): boolean {
    const cacheDirs = [
        process.env.PLAYWRIGHT_BROWSERS_PATH,
        join(homedir(), 'Library', 'Caches', 'ms-playwright'),
        join(homedir(), '.cache', 'ms-playwright'),
    ].filter((dir): dir is string => Boolean(dir));

    for (const dir of cacheDirs) {
        if (!existsSync(dir)) continue;
        try {
            const entries = readdirSync(dir);
            if (entries.some((name) => name.startsWith('chromium_headless_shell-') || name.startsWith('chromium-'))) {
                return true;
            }
        } catch {
            continue;
        }
    }
    return false;
}

function hasSystemChrome(): boolean {
    const candidates = process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : process.platform === 'win32'
            ? [
                'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
                'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            ]
            : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
    return candidates.some((candidate) => existsSync(candidate));
}

const useSystemChromeChannel = !hasPlaywrightChromium() && hasSystemChrome();

export default defineConfig({
    testDir: './tests/browser',
    testMatch: '*.browser.ts',
    timeout: 30_000,
    retries: 0,
    use: {
        baseURL: 'http://127.0.0.1:4780',
        browserName: 'chromium',
        ...(useSystemChromeChannel ? { channel: 'chrome' as const } : {}),
        headless: true,
    },
    webServer: {
        command: 'bun tests/browser/server.ts',
        url: 'http://127.0.0.1:4780/',
        reuseExistingServer: false,
        timeout: 30_000,
    },
});
