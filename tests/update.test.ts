import { afterEach, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
    executeUpgrade,
    getGlobalCliDiagnostic,
    getOpenCodePluginDiagnostic,
    installLatestPlugin,
    installPluginVersion,
    isVersionConverged,
    mergeOpenCodeV2PluginConfig,
    pinPluginInGlobalConfig,
    resolveConfiguredPluginSpec,
    resolveInstalledPlugin,
    updateGlobalCli,
    type ExecuteUpgradeDeps,
    type UpgradeStage,
} from '../src/daemon/update';

const dirs: string[] = [];
const originalEnv = {
    bin: process.env.SUPERTASK_OPENCODE_BIN,
    bunBin: process.env.SUPERTASK_BUN_BIN,
    cliBin: process.env.SUPERTASK_CLI_BIN,
    npmBin: process.env.SUPERTASK_NPM_BIN,
    cache: process.env.SUPERTASK_OPENCODE_CACHE_DIR,
    packageDir: process.env.SUPERTASK_PLUGIN_PACKAGE_DIR,
    tmpDir: process.env.TMPDIR,
    fakeVersion: process.env.FAKE_OPENCODE_VERSION,
    configDir: process.env.OPENCODE_CONFIG_DIR,
};

function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    restoreEnv('SUPERTASK_OPENCODE_BIN', originalEnv.bin);
    restoreEnv('SUPERTASK_BUN_BIN', originalEnv.bunBin);
    restoreEnv('SUPERTASK_CLI_BIN', originalEnv.cliBin);
    restoreEnv('SUPERTASK_NPM_BIN', originalEnv.npmBin);
    restoreEnv('SUPERTASK_OPENCODE_CACHE_DIR', originalEnv.cache);
    restoreEnv('SUPERTASK_PLUGIN_PACKAGE_DIR', originalEnv.packageDir);
    restoreEnv('TMPDIR', originalEnv.tmpDir);
    restoreEnv('FAKE_OPENCODE_VERSION', originalEnv.fakeVersion);
    restoreEnv('OPENCODE_CONFIG_DIR', originalEnv.configDir);
});

function writePlugin(packageDir: string, version: string): void {
    mkdirSync(join(packageDir, 'dist/gateway'), { recursive: true });
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
        name: 'opencode-supertask',
        version,
    }));
    writeFileSync(join(packageDir, 'dist/gateway/index.js'), '');
}

describe('OpenCode 插件升级', () => {
    test('只有插件、缓存、CLI 和 Gateway 全部匹配时才判定无需升级', () => {
        const state = {
            packageVersion: '0.1.38',
            plugin: { ok: true, version: '0.1.38', cachedVersion: '0.1.38' },
            cli: { installed: true, version: '0.1.38' },
            gateway: {
                pm2Installed: true,
                processFound: true,
                status: 'online',
                ready: true,
                runningVersion: '0.1.38',
                gatewayPackageVersion: '0.1.38',
                scopeMatches: true,
            },
        };

        expect(isVersionConverged('0.1.38', state)).toBe(true);
        expect(isVersionConverged('0.1.38', {
            ...state,
            gateway: { ...state.gateway, runningVersion: '0.1.37' },
        })).toBe(false);
        expect(isVersionConverged('0.1.38', {
            ...state,
            plugin: { ...state.plugin, cachedVersion: '0.1.37' },
        })).toBe(false);
        expect(isVersionConverged('0.1.38', {
            ...state,
            cli: { installed: true, version: '0.1.37' },
        })).toBe(false);
    });

    test('最终配置必须只有一个精确版本的 SuperTask 声明', () => {
        expect(resolveConfiguredPluginSpec({
            plugin: ['other-plugin', 'opencode-supertask@0.1.31'],
        })).toEqual({ spec: 'opencode-supertask@0.1.31', version: '0.1.31', exact: true });
        expect(resolveConfiguredPluginSpec({ plugin: ['opencode-supertask@latest'] })).toEqual({
            spec: 'opencode-supertask@latest', version: null, exact: false,
        });
        expect(() => resolveConfiguredPluginSpec({
            plugin: ['opencode-supertask@0.1.30', 'opencode-supertask@0.1.31'],
        })).toThrow('包含多个');
    });

    test('诊断最终配置的精确版本并核对对应缓存包', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-doctor-plugin-'));
        dirs.push(dir);
        const packageDir = join(dir, 'package');
        const fakeOpencode = join(dir, 'opencode');
        writePlugin(packageDir, '0.1.31');
        writeFileSync(fakeOpencode, `#!/usr/bin/env bun
if (Bun.argv[2] === '--version') { console.log(process.env.FAKE_OPENCODE_VERSION ?? '1.18.32'); process.exit(0); }
if (Bun.argv.slice(2).join(' ') === 'debug config --pure') {
  console.log(JSON.stringify({ plugin: ['opencode-supertask@0.1.31'] }));
  process.exit(0);
}
process.exit(1);
`);
        chmodSync(fakeOpencode, 0o755);
        process.env.SUPERTASK_OPENCODE_BIN = fakeOpencode;
        process.env.SUPERTASK_PLUGIN_PACKAGE_DIR = packageDir;

        expect(getOpenCodePluginDiagnostic()).toMatchObject({
            ok: true,
            spec: 'opencode-supertask@0.1.31',
            version: '0.1.31',
            cachedVersion: '0.1.31',
            packageDir,
            error: null,
        });
    });

    test('通过私有临时文件读取超过管道缓冲区的最终配置并在完成后清理', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-doctor-large-config-'));
        dirs.push(dir);
        const packageDir = join(dir, 'package');
        const temporaryRoot = join(dir, 'tmp');
        const fakeOpencode = join(dir, 'opencode');
        const stdoutStatFile = join(dir, 'stdout-stat.json');
        writePlugin(packageDir, '0.1.31');
        mkdirSync(temporaryRoot);
        writeFileSync(fakeOpencode, `#!/usr/bin/env bun
if (Bun.argv[2] === '--version') { console.log(process.env.FAKE_OPENCODE_VERSION ?? '1.18.32'); process.exit(0); }
import { fstatSync, writeFileSync } from 'fs';
const config = JSON.stringify({
  plugin: ['opencode-supertask@0.1.31'],
  agent: { large: { prompt: 'x'.repeat(128 * 1024) } },
});
const stdout = fstatSync(1);
writeFileSync(${JSON.stringify(stdoutStatFile)}, JSON.stringify({
  isFile: stdout.isFile(),
  mode: stdout.mode & 0o777,
}));
process.stdout.write(stdout.isFile() ? config : config.slice(0, 64 * 1024));
`);
        chmodSync(fakeOpencode, 0o755);
        process.env.SUPERTASK_OPENCODE_BIN = fakeOpencode;
        process.env.SUPERTASK_PLUGIN_PACKAGE_DIR = packageDir;
        process.env.TMPDIR = temporaryRoot;

        expect(getOpenCodePluginDiagnostic()).toMatchObject({
            ok: true,
            spec: 'opencode-supertask@0.1.31',
            version: '0.1.31',
        });
        expect(JSON.parse(readFileSync(stdoutStatFile, 'utf8'))).toEqual({
            isFile: true,
            mode: 0o600,
        });
        expect(readdirSync(temporaryRoot)).toEqual([]);
    });

    test('诊断拒绝 latest，即使旧缓存目录仍可读取', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-doctor-latest-'));
        dirs.push(dir);
        const packageDir = join(dir, 'package');
        const fakeOpencode = join(dir, 'opencode');
        writePlugin(packageDir, '0.1.5');
        writeFileSync(fakeOpencode, '#!/usr/bin/env bun\nif (Bun.argv[2] === "--version") { console.log(process.env.FAKE_OPENCODE_VERSION ?? "1.18.32"); process.exit(0); }\nconsole.log(JSON.stringify({ plugin: ["opencode-supertask@latest"] }));\n');
        chmodSync(fakeOpencode, 0o755);
        process.env.SUPERTASK_OPENCODE_BIN = fakeOpencode;
        process.env.SUPERTASK_PLUGIN_PACKAGE_DIR = packageDir;

        expect(getOpenCodePluginDiagnostic()).toMatchObject({
            ok: false,
            spec: 'opencode-supertask@latest',
            version: null,
            exact: false,
            cachedVersion: null,
        });
        expect(getOpenCodePluginDiagnostic().error).toContain('必须固定精确版本');
    });

    test('从多个缓存键中选择版本最高且包含 Gateway 的安装包', () => {
        const root = mkdtempSync(join(tmpdir(), 'supertask-cache-'));
        dirs.push(root);
        const oldPackage = join(root, 'opencode-supertask@latest/node_modules/opencode-supertask');
        const newPackage = join(root, 'opencode-supertask/node_modules/opencode-supertask');
        writePlugin(oldPackage, '0.1.5');
        writePlugin(newPackage, '0.1.21');
        process.env.SUPERTASK_OPENCODE_CACHE_DIR = root;
        delete process.env.SUPERTASK_PLUGIN_PACKAGE_DIR;

        expect(resolveInstalledPlugin()).toEqual({
            packageDir: newPackage,
            gatewayEntry: join(newPackage, 'dist/gateway/index.js'),
            version: '0.1.21',
        });
    });

    test('稳定版高于同核心版本的预发布缓存', () => {
        const root = mkdtempSync(join(tmpdir(), 'supertask-prerelease-cache-'));
        dirs.push(root);
        const prereleasePackage = join(root, 'opencode-supertask@next/node_modules/opencode-supertask');
        const stablePackage = join(root, 'opencode-supertask/node_modules/opencode-supertask');
        writePlugin(prereleasePackage, '0.2.0-beta.9');
        writePlugin(stablePackage, '0.2.0');
        process.env.SUPERTASK_OPENCODE_CACHE_DIR = root;
        delete process.env.SUPERTASK_PLUGIN_PACKAGE_DIR;

        expect(resolveInstalledPlugin().version).toBe('0.2.0');
    });

    test('先解析 npm latest 的精确版本，再用 OpenCode 官方命令安装并校验缓存', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-update-'));
        dirs.push(dir);
        const packageDir = join(dir, 'package');
        const argsLog = join(dir, 'args.json');
        const fakeOpencode = join(dir, 'opencode');
        const fakeNpm = join(dir, 'npm');
        writePlugin(packageDir, '0.1.23');
        writeFileSync(fakeOpencode, `#!/usr/bin/env bun
if (Bun.argv[2] === '--version') { console.log(process.env.FAKE_OPENCODE_VERSION ?? '1.18.32'); process.exit(0); }
await Bun.write(${JSON.stringify(argsLog)}, JSON.stringify(Bun.argv.slice(2)));
`);
        // npm 12 在部分 registry 响应中会把单个 dist-tag 包成数组。
        writeFileSync(fakeNpm, '#!/usr/bin/env bun\nconsole.log(JSON.stringify(["0.1.23"]));\n');
        chmodSync(fakeOpencode, 0o755);
        chmodSync(fakeNpm, 0o755);
        process.env.SUPERTASK_OPENCODE_BIN = fakeOpencode;
        process.env.SUPERTASK_NPM_BIN = fakeNpm;
        process.env.SUPERTASK_PLUGIN_PACKAGE_DIR = packageDir;

        expect(installLatestPlugin().version).toBe('0.1.23');
        expect(JSON.parse(readFileSync(argsLog, 'utf8'))).toEqual([
            'plugin', 'opencode-supertask@0.1.23', '--global', '--force',
        ]);
    });

    test('OpenCode 返回成功但缓存仍是旧版本时拒绝重启 Gateway', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-stale-update-'));
        dirs.push(dir);
        const packageDir = join(dir, 'package');
        const fakeOpencode = join(dir, 'opencode');
        const fakeNpm = join(dir, 'npm');
        writePlugin(packageDir, '0.1.22');
        writeFileSync(fakeOpencode, '#!/usr/bin/env bun\nif (Bun.argv[2] === "--version") { console.log(process.env.FAKE_OPENCODE_VERSION ?? "1.18.32"); process.exit(0); }\nprocess.exit(0);\n');
        writeFileSync(fakeNpm, '#!/usr/bin/env bun\nconsole.log(JSON.stringify("0.1.23"));\n');
        chmodSync(fakeOpencode, 0o755);
        chmodSync(fakeNpm, 0o755);
        process.env.SUPERTASK_OPENCODE_BIN = fakeOpencode;
        process.env.SUPERTASK_NPM_BIN = fakeNpm;
        process.env.SUPERTASK_PLUGIN_PACKAGE_DIR = packageDir;

        expect(() => installLatestPlugin()).toThrow('期望 0.1.23，实际 0.1.22');
    });

    test('升级失败时可用精确旧版本命令回滚 OpenCode 插件', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-update-rollback-'));
        dirs.push(dir);
        const packageDir = join(dir, 'package');
        const argsLog = join(dir, 'args.json');
        const fakeOpencode = join(dir, 'opencode');
        writePlugin(packageDir, '0.1.20');
        writeFileSync(fakeOpencode, `#!/usr/bin/env bun
if (Bun.argv[2] === '--version') { console.log(process.env.FAKE_OPENCODE_VERSION ?? '1.18.32'); process.exit(0); }
await Bun.write(${JSON.stringify(argsLog)}, JSON.stringify(Bun.argv.slice(2)));
`);
        chmodSync(fakeOpencode, 0o755);
        process.env.SUPERTASK_OPENCODE_BIN = fakeOpencode;
        process.env.SUPERTASK_PLUGIN_PACKAGE_DIR = packageDir;

        expect(installPluginVersion('0.1.20').version).toBe('0.1.20');
        expect(JSON.parse(readFileSync(argsLog, 'utf8'))).toEqual([
            'plugin', 'opencode-supertask@0.1.20', '--global', '--force',
        ]);
        expect(() => installPluginVersion('latest')).toThrow('版本无效');
    });
});

describe('全局 CLI 版本同步', () => {
    test('识别 Bun 全局安装并更新到精确版本', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-cli-bun-'));
        dirs.push(dir);
        const packageDir = join(dir, '.bun/install/global/node_modules/opencode-supertask');
        const executable = join(packageDir, 'dist/cli/index.js');
        const packageJson = join(packageDir, 'package.json');
        const argsLog = join(dir, 'bun-args.json');
        const fakeBun = join(dir, 'bun');
        mkdirSync(join(packageDir, 'dist/cli'), { recursive: true });
        writeFileSync(packageJson, JSON.stringify({ name: 'opencode-supertask', version: '0.1.31' }));
        writeFileSync(executable, '#!/usr/bin/env bun\n');
        chmodSync(executable, 0o755);
        writeFileSync(fakeBun, `#!/usr/bin/env bun
const args = Bun.argv.slice(2);
await Bun.write(${JSON.stringify(argsLog)}, JSON.stringify(args));
const spec = args.at(-1) ?? '';
const version = spec.slice(spec.lastIndexOf('@') + 1);
await Bun.write(${JSON.stringify(packageJson)}, JSON.stringify({ name: 'opencode-supertask', version }));
`);
        chmodSync(fakeBun, 0o755);
        process.env.SUPERTASK_CLI_BIN = executable;
        process.env.SUPERTASK_BUN_BIN = fakeBun;

        expect(getGlobalCliDiagnostic()).toMatchObject({
            installed: true,
            executable,
            packageDir: realpathSync(packageDir),
            version: '0.1.31',
            packageManager: 'bun',
        });
        expect(updateGlobalCli('0.1.34')).toMatchObject({
            action: 'updated',
            version: '0.1.34',
            packageManager: 'bun',
        });
        expect(JSON.parse(readFileSync(argsLog, 'utf8'))).toEqual([
            'add', '-g', 'opencode-supertask@0.1.34',
        ]);
    });

    test('识别 npm 全局安装并且同版本不重复安装', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-cli-npm-'));
        dirs.push(dir);
        const npmRoot = join(dir, 'npm-global/node_modules');
        const packageDir = join(npmRoot, 'opencode-supertask');
        const executable = join(packageDir, 'dist/cli/index.js');
        const packageJson = join(packageDir, 'package.json');
        const argsLog = join(dir, 'npm-args.json');
        const fakeNpm = join(dir, 'npm');
        mkdirSync(join(packageDir, 'dist/cli'), { recursive: true });
        writeFileSync(packageJson, JSON.stringify({ name: 'opencode-supertask', version: '0.1.33' }));
        writeFileSync(executable, '#!/usr/bin/env bun\n');
        chmodSync(executable, 0o755);
        writeFileSync(fakeNpm, `#!/usr/bin/env bun
const args = Bun.argv.slice(2);
if (args.join(' ') === 'root -g') {
  console.log(${JSON.stringify(npmRoot)});
  process.exit(0);
}
await Bun.write(${JSON.stringify(argsLog)}, JSON.stringify(args));
const spec = args.at(-1) ?? '';
const version = spec.slice(spec.lastIndexOf('@') + 1);
await Bun.write(${JSON.stringify(packageJson)}, JSON.stringify({ name: 'opencode-supertask', version }));
`);
        chmodSync(fakeNpm, 0o755);
        process.env.SUPERTASK_CLI_BIN = executable;
        process.env.SUPERTASK_NPM_BIN = fakeNpm;

        expect(getGlobalCliDiagnostic().packageManager).toBe('npm');
        expect(updateGlobalCli('0.1.34')).toMatchObject({
            action: 'updated',
            version: '0.1.34',
            packageManager: 'npm',
        });
        expect(JSON.parse(readFileSync(argsLog, 'utf8'))).toEqual([
            'install', '-g', 'opencode-supertask@0.1.34',
        ]);
        rmSync(argsLog);
        expect(updateGlobalCli('0.1.34').action).toBe('already-current');
        expect(existsSync(argsLog)).toBe(false);
    });

    test('无法确认包管理器时拒绝猜测并给出两种精确命令', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-cli-unknown-'));
        dirs.push(dir);
        const packageDir = join(dir, 'unknown/opencode-supertask');
        const executable = join(packageDir, 'dist/cli/index.js');
        const fakeNpm = join(dir, 'npm');
        mkdirSync(join(packageDir, 'dist/cli'), { recursive: true });
        writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
            name: 'opencode-supertask', version: '0.1.31',
        }));
        writeFileSync(executable, '#!/usr/bin/env bun\n');
        writeFileSync(fakeNpm, '#!/usr/bin/env bun\nprocess.exit(1);\n');
        chmodSync(executable, 0o755);
        chmodSync(fakeNpm, 0o755);
        process.env.SUPERTASK_CLI_BIN = executable;
        process.env.SUPERTASK_NPM_BIN = fakeNpm;

        expect(getGlobalCliDiagnostic().packageManager).toBeNull();
        expect(() => updateGlobalCli('0.1.34')).toThrow('npm install -g opencode-supertask@0.1.34');
        expect(() => updateGlobalCli('0.1.34')).toThrow('bun add -g opencode-supertask@0.1.34');
    });

    test('OpenCode 2.x 按来源顺序合并 plugins，支持对象声明和 -spec 移除', () => {
        expect(mergeOpenCodeV2PluginConfig([
            { type: 'document', path: '/g/opencode.json', info: { plugins: ['opencode-supertask@0.1.30', 'other'] } },
            { type: 'directory', path: '/g' },
            { type: 'document', info: { plugins: ['-opencode-supertask@0.1.30', { package: 'opencode-supertask@0.1.31' }] } },
        ])).toEqual({ plugin: ['other', 'opencode-supertask@0.1.31'] });
        expect(() => mergeOpenCodeV2PluginConfig({ plugin: [] })).toThrow('不是数组');
    });

    test('OpenCode 2.x 诊断读取 debug config 来源数组且不传 --pure', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-doctor-v2-'));
        dirs.push(dir);
        const packageDir = join(dir, 'package');
        const fakeOpencode = join(dir, 'opencode');
        writePlugin(packageDir, '0.1.31');
        writeFileSync(fakeOpencode, `#!/usr/bin/env bun
if (Bun.argv[2] === '--version') { console.log('opencode v2.0.16'); process.exit(0); }
if (Bun.argv.slice(2).join(' ') === 'debug config') {
  console.log(JSON.stringify([{ type: 'document', path: '/g/opencode.json', info: { plugins: ['opencode-supertask@0.1.31'] } }]));
  process.exit(0);
}
process.exit(1);
`);
        chmodSync(fakeOpencode, 0o755);
        process.env.SUPERTASK_OPENCODE_BIN = fakeOpencode;
        process.env.SUPERTASK_PLUGIN_PACKAGE_DIR = packageDir;

        expect(getOpenCodePluginDiagnostic()).toMatchObject({
            ok: true, spec: 'opencode-supertask@0.1.31', cachedVersion: '0.1.31', error: null,
        });
    });

    test('同时识别 1.x packages 与 2.x npm/generation 两种插件缓存布局', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-cache-layouts-'));
        dirs.push(dir);
        writePlugin(join(dir, 'opencode-supertask@0.1.30/node_modules/opencode-supertask'), '0.1.30');
        writePlugin(join(dir, 'opencode-supertask@0.1.31/1790063377764/node_modules/opencode-supertask'), '0.1.31');
        writePlugin(join(dir, 'unrelated@1.0.0/node_modules/unrelated'), '9.9.9');
        process.env.SUPERTASK_OPENCODE_CACHE_DIR = dir;
        delete process.env.SUPERTASK_PLUGIN_PACKAGE_DIR;

        expect(resolveInstalledPlugin().version).toBe('0.1.31');
    });

    test('固定全局配置中的唯一 SuperTask 声明，保留注释、旧键和插件选项', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-pin-config-'));
        dirs.push(dir);
        const configPath = join(dir, 'opencode.jsonc');
        writeFileSync(configPath, `{
  // 用户注释
  "plugin": ["@warp-dot-dev/opencode-warp", ["opencode-supertask@0.1.36", { "quiet": true }]],
  "plugins": ["opencode-supertask@0.1.42"],
}
`);
        pinPluginInGlobalConfig(configPath, 'opencode-supertask@0.1.42');
        const text = readFileSync(configPath, 'utf8');
        expect(text).toContain('// 用户注释');
        const parsed = JSON.parse(text.replace(/\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1')) as Record<string, unknown>;
        expect(parsed.plugin).toEqual(['@warp-dot-dev/opencode-warp', ['opencode-supertask@0.1.42', { quiet: true }]]);
        expect(parsed.plugins).toEqual([]);

        const fresh = join(dir, 'fresh', 'opencode.json');
        pinPluginInGlobalConfig(fresh, 'opencode-supertask@0.1.42');
        expect(JSON.parse(readFileSync(fresh, 'utf8'))).toEqual({ plugins: ['opencode-supertask@0.1.42'] });
    });

    test('OpenCode 2.x 用 plugin add 安装并把重复声明收敛为一条', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-update-v2-'));
        dirs.push(dir);
        const configDir = join(dir, 'config');
        const packageDir = join(dir, 'package');
        const argsLog = join(dir, 'args.json');
        const fakeOpencode = join(dir, 'opencode');
        mkdirSync(configDir);
        writeFileSync(join(configDir, 'opencode.json'), JSON.stringify({ plugin: ['opencode-supertask@0.1.36'] }));
        writePlugin(packageDir, '0.1.42');
        writeFileSync(fakeOpencode, `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'fs';
if (Bun.argv[2] === '--version') { console.log('opencode v2.0.16'); process.exit(0); }
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(Bun.argv.slice(2)));
const path = ${JSON.stringify(join(configDir, 'opencode.json'))};
const config = JSON.parse(readFileSync(path, 'utf8'));
config.plugins = [...(config.plugins ?? []), Bun.argv[4]];
writeFileSync(path, JSON.stringify(config, null, 2));
`);
        chmodSync(fakeOpencode, 0o755);
        process.env.SUPERTASK_OPENCODE_BIN = fakeOpencode;
        process.env.SUPERTASK_PLUGIN_PACKAGE_DIR = packageDir;
        process.env.OPENCODE_CONFIG_DIR = configDir;

        expect(installPluginVersion('0.1.42').version).toBe('0.1.42');
        expect(JSON.parse(readFileSync(argsLog, 'utf8'))).toEqual(['plugin', 'add', 'opencode-supertask@0.1.42']);
        expect(JSON.parse(readFileSync(join(configDir, 'opencode.json'), 'utf8'))).toEqual({
            plugin: ['opencode-supertask@0.1.42'],
            plugins: [],
        });
    });
});

describe('统一升级编排 executeUpgrade', () => {
    function createDeps(overrides: Partial<ExecuteUpgradeDeps> = {}): ExecuteUpgradeDeps {
        return {
            isManagedRun: () => false,
            getPackageVersion: () => '0.1.40',
            getLatestVersion: () => '0.1.41',
            getOpenCodePluginDiagnostic: () => ({
                ok: true,
                spec: 'opencode-supertask@0.1.40',
                version: '0.1.40',
                exact: true,
                cachedVersion: '0.1.40',
                packageDir: '/cache/0.1.40',
                error: null,
            }),
            getGlobalCliDiagnostic: () => ({
                installed: true,
                executable: '/usr/local/bin/supertask',
                packageDir: '/usr/local/lib/node_modules/opencode-supertask',
                version: '0.1.40',
                packageManager: 'npm',
            }),
            getGatewayDiagnostic: () => ({
                pm2Installed: true,
                processFound: true,
                status: 'online',
                ready: true,
                runningVersion: '0.1.40',
                gatewayPackageVersion: '0.1.40',
                scopeMatches: true,
            }),
            resolveInstalledPlugin: () => ({ version: '0.1.40' }),
            installPluginVersion: (version) => ({
                gatewayEntry: `/cache/${version}/dist/gateway/index.js`,
                version,
            }),
            upgradeGateway: (target) => ({
                before: '0.1.40',
                after: target.version,
                restarted: true,
            }),
            updateGlobalCli: (version) => ({
                installed: true,
                executable: '/usr/local/bin/supertask',
                packageDir: '/usr/local/lib/node_modules/opencode-supertask',
                version,
                packageManager: 'npm',
                action: 'updated',
            }),
            ...overrides,
        };
    }

    test('受管队列任务上下文拒绝升级且不触发外部查询', () => {
        let called = false;
        const result = executeUpgrade({
            deps: createDeps({
                isManagedRun: () => true,
                getLatestVersion: () => {
                    called = true;
                    return '0.1.41';
                },
            }),
        });
        expect(result.status).toBe('blocked');
        if (result.status === 'blocked') {
            expect(result.reason).toBe('managed-run');
            expect(result.error).toContain('Gateway');
        }
        expect(called).toBe(false);
    });

    test('全部组件已收敛到最新版本时无副作用短路，force 时强制执行', () => {
        let installed = 0;
        let upgraded = 0;
        let cliUpdated = 0;
        const convergedDeps = createDeps({
            getPackageVersion: () => '0.1.41',
            getLatestVersion: () => '0.1.41',
            getOpenCodePluginDiagnostic: () => ({
                ok: true,
                spec: 'opencode-supertask@0.1.41',
                version: '0.1.41',
                exact: true,
                cachedVersion: '0.1.41',
                packageDir: '/cache/0.1.41',
                error: null,
            }),
            getGlobalCliDiagnostic: () => ({
                installed: true,
                executable: '/usr/local/bin/supertask',
                packageDir: '/usr/local/lib/node_modules/opencode-supertask',
                version: '0.1.41',
                packageManager: 'npm',
            }),
            getGatewayDiagnostic: () => ({
                pm2Installed: true,
                processFound: true,
                status: 'online',
                ready: true,
                runningVersion: '0.1.41',
                gatewayPackageVersion: '0.1.41',
                scopeMatches: true,
            }),
            installPluginVersion: (version) => {
                installed += 1;
                return { gatewayEntry: `/cache/${version}/dist/gateway/index.js`, version };
            },
            upgradeGateway: (target) => {
                upgraded += 1;
                return { before: '0.1.41', after: target.version, restarted: true };
            },
            updateGlobalCli: (version) => {
                cliUpdated += 1;
                return {
                    installed: true,
                    executable: '/usr/local/bin/supertask',
                    packageDir: '/usr/local/lib/node_modules/opencode-supertask',
                    version,
                    packageManager: 'npm',
                    action: 'already-current',
                };
            },
        });

        const skipped = executeUpgrade({ deps: convergedDeps });
        expect(skipped).toMatchObject({
            status: 'up-to-date',
            targetVersion: '0.1.41',
            before: '0.1.41',
            after: '0.1.41',
            restarted: false,
        });
        expect(installed).toBe(0);
        expect(upgraded).toBe(0);
        expect(cliUpdated).toBe(0);

        const forced = executeUpgrade({ force: true, deps: convergedDeps });
        expect(forced).toMatchObject({
            status: 'upgraded',
            targetVersion: '0.1.41',
            after: '0.1.41',
            restarted: true,
        });
        expect(installed).toBe(1);
        expect(upgraded).toBe(1);
        expect(cliUpdated).toBe(1);
    });

    test('正常升级按阶段推进并返回完整结果', () => {
        const stages: UpgradeStage[] = [];
        const result = executeUpgrade({
            onStage: (stage) => stages.push(stage),
            deps: createDeps(),
        });
        expect(stages).toEqual([
            'checking',
            'installing-plugin',
            'restarting-gateway',
            'updating-cli',
        ]);
        expect(result).toMatchObject({
            status: 'upgraded',
            targetVersion: '0.1.41',
            before: '0.1.40',
            after: '0.1.41',
            restarted: true,
            cli: { action: 'updated', version: '0.1.41', packageManager: 'npm' },
        });
    });

    test('preflight 查询失败时取消升级且不执行安装', () => {
        let installed = false;
        const result = executeUpgrade({
            deps: createDeps({
                getLatestVersion: () => {
                    throw new Error('registry offline');
                },
                installPluginVersion: (version) => {
                    installed = true;
                    return { gatewayEntry: `/cache/${version}/dist/gateway/index.js`, version };
                },
            }),
        });
        expect(result).toEqual({
            status: 'failed',
            phase: 'preflight',
            targetVersion: null,
            previousVersion: null,
            error: 'registry offline',
            pluginRolledBack: false,
            pluginRollbackError: null,
        });
        expect(installed).toBe(false);
    });

    test('插件安装失败时尝试回滚到旧版本并区分回滚成败', () => {
        const calls: string[] = [];
        const rolledBack = executeUpgrade({
            deps: createDeps({
                installPluginVersion: (version) => {
                    calls.push(version);
                    if (version === '0.1.41') throw new Error('install timeout');
                    return { gatewayEntry: `/cache/${version}/dist/gateway/index.js`, version };
                },
            }),
        });
        expect(calls).toEqual(['0.1.41', '0.1.40']);
        expect(rolledBack).toEqual({
            status: 'failed',
            phase: 'plugin-install',
            targetVersion: '0.1.41',
            previousVersion: '0.1.40',
            error: 'install timeout',
            pluginRolledBack: true,
            pluginRollbackError: null,
        });

        const doubleFail = executeUpgrade({
            deps: createDeps({
                installPluginVersion: (version) => {
                    throw new Error(version === '0.1.41' ? 'install timeout' : 'rollback denied');
                },
            }),
        });
        expect(doubleFail).toMatchObject({
            status: 'failed',
            phase: 'plugin-install',
            pluginRolledBack: false,
            pluginRollbackError: 'rollback denied',
        });
        if (doubleFail.status === 'failed') {
            expect(doubleFail.error).toContain('install timeout');
            expect(doubleFail.error).toContain('OpenCode 插件回滚失败: rollback denied');
        }
    });

    test('Gateway 重启失败时仅在版本变化下回滚插件，同版本 force 不重复回滚', () => {
        const rollbackCalls: string[] = [];
        const failed = executeUpgrade({
            deps: createDeps({
                installPluginVersion: (version) => {
                    rollbackCalls.push(version);
                    return { gatewayEntry: `/cache/${version}/dist/gateway/index.js`, version };
                },
                upgradeGateway: () => {
                    throw new Error('gateway ready timeout; 已回滚到旧 Gateway');
                },
            }),
        });
        expect(rollbackCalls).toEqual(['0.1.41', '0.1.40']);
        expect(failed).toMatchObject({
            status: 'failed',
            phase: 'gateway-restart',
            pluginRolledBack: true,
            pluginRollbackError: null,
        });

        const sameVersionCalls: string[] = [];
        const sameVersionFailed = executeUpgrade({
            force: true,
            deps: createDeps({
                getLatestVersion: () => '0.1.40',
                installPluginVersion: (version) => {
                    sameVersionCalls.push(version);
                    return { gatewayEntry: `/cache/${version}/dist/gateway/index.js`, version };
                },
                upgradeGateway: () => {
                    throw new Error('gateway restart failed');
                },
            }),
        });
        expect(sameVersionCalls).toEqual(['0.1.40']);
        expect(sameVersionFailed).toMatchObject({
            status: 'failed',
            phase: 'gateway-restart',
            pluginRolledBack: false,
            pluginRollbackError: null,
        });

        const dualRollbackFailed = executeUpgrade({
            deps: createDeps({
                installPluginVersion: (version) => {
                    if (version === '0.1.40') throw new Error('plugin rollback denied');
                    return { gatewayEntry: `/cache/${version}/dist/gateway/index.js`, version };
                },
                upgradeGateway: () => {
                    throw new Error('新 Gateway 未就绪；旧 Gateway 回滚也失败: pm2 crashed');
                },
            }),
        });
        expect(dualRollbackFailed).toMatchObject({
            status: 'failed',
            phase: 'gateway-restart',
            pluginRolledBack: false,
            pluginRollbackError: 'plugin rollback denied',
        });
        if (dualRollbackFailed.status === 'failed') {
            expect(dualRollbackFailed.error).toContain('旧 Gateway 回滚也失败: pm2 crashed');
            expect(dualRollbackFailed.error).toContain('OpenCode 插件回滚失败: plugin rollback denied');
            expect(dualRollbackFailed.error).not.toContain('Gateway 已回滚，但 OpenCode 插件回滚失败');
        }
    });

    test('全局 CLI 同步失败时返回 partial 且不回滚插件和 Gateway', () => {
        const installCalls: string[] = [];
        const result = executeUpgrade({
            deps: createDeps({
                installPluginVersion: (version) => {
                    installCalls.push(version);
                    return { gatewayEntry: `/cache/${version}/dist/gateway/index.js`, version };
                },
                updateGlobalCli: () => {
                    throw new Error('无法确认全局 CLI 的包管理器');
                },
            }),
        });
        expect(installCalls).toEqual(['0.1.41']);
        expect(result).toEqual({
            status: 'partial',
            targetVersion: '0.1.41',
            before: '0.1.40',
            after: '0.1.41',
            restarted: true,
            cliError: '无法确认全局 CLI 的包管理器',
        });
    });
});
