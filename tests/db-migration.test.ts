import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync, spawn } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dirs: string[] = [];

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('数据库迁移入口', () => {
    test('db:migrate 可从源码目录执行并创建最新约束与索引', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-migration-'));
        dirs.push(dir);
        const dbPath = join(dir, 'tasks.db');

        const output = execFileSync('bun', ['run', 'db:migrate'], {
            cwd: process.cwd(),
            env: { ...process.env, SUPERTASK_DB_PATH: dbPath },
            encoding: 'utf8',
        });
        expect(output).toContain('Database migration completed');

        const sqlite = new Database(dbPath);
        const taskColumns = sqlite.query('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
        const templateColumns = sqlite.query('PRAGMA table_info(task_templates)').all() as Array<{ name: string }>;
        const runColumns = sqlite.query('PRAGMA table_info(task_runs)').all() as Array<{ name: string }>;
        const taskIndexes = sqlite.query('PRAGMA index_list(tasks)').all() as Array<{ name: string }>;
        const runIndexes = sqlite.query('PRAGMA index_list(task_runs)').all() as Array<{ name: string }>;
        const runForeignKeys = sqlite.query('PRAGMA foreign_key_list(task_runs)').all() as Array<{ on_delete: string }>;

        expect(taskColumns.some((column) => column.name === 'retry_backoff_ms')).toBe(true);
        expect(taskColumns.some((column) => column.name === 'variant')).toBe(true);
        expect(templateColumns.some((column) => column.name === 'batch_id')).toBe(true);
        expect(templateColumns.some((column) => column.name === 'timeout_ms')).toBe(true);
        expect(templateColumns.some((column) => column.name === 'variant')).toBe(true);
        expect(runColumns.some((column) => column.name === 'variant')).toBe(true);
        expect(taskIndexes.some((item) => item.name === 'tasks_queue_idx')).toBe(true);
        for (const indexName of [
            'tasks_dispatch_order_idx',
            'tasks_created_id_idx',
            'tasks_cwd_created_id_idx',
            'tasks_cwd_status_created_idx',
            'tasks_status_batch_idx',
        ]) {
            expect(taskIndexes.some((item) => item.name === indexName)).toBe(true);
        }
        for (const indexName of [
            'task_runs_started_id_idx',
            'task_runs_status_task_idx',
            'task_runs_session_id_idx',
        ]) {
            expect(runIndexes.some((item) => item.name === indexName)).toBe(true);
        }
        expect(runForeignKeys.some((item) => item.on_delete.toLowerCase() === 'cascade')).toBe(true);

        const dispatchPlan = sqlite.query(`
            EXPLAIN QUERY PLAN
            SELECT id FROM tasks
            WHERE status = 'pending'
            ORDER BY urgency DESC, importance DESC, created_at ASC, id ASC
            LIMIT 1
        `).all() as Array<{ detail: string }>;
        expect(dispatchPlan.some((row) => row.detail.includes('tasks_dispatch_order_idx'))).toBe(true);
        expect(dispatchPlan.some((row) => row.detail.includes('USE TEMP B-TREE'))).toBe(false);

        const sessionPlan = sqlite.query(`
            EXPLAIN QUERY PLAN
            SELECT r.id FROM task_runs r
            JOIN tasks t ON t.id = r.task_id
            WHERE r.session_id = 'ses_test_001'
            ORDER BY r.id DESC
            LIMIT 1
        `).all() as Array<{ detail: string }>;
        expect(sessionPlan.some((row) => row.detail.includes('task_runs_session_id_idx'))).toBe(true);

        const uv = sqlite.query('PRAGMA user_version').get() as { user_version: number };
        const journal = JSON.parse(readFileSync(join(process.cwd(), 'drizzle/meta/_journal.json'), 'utf8')) as {
            entries: unknown[];
        };
        expect(uv.user_version).toBe(journal.entries.length);
        sqlite.close();
    });

    test('PRAGMA user_version 匹配时快速跳过迁移扫描，重置为 0 后重新执行全量迁移与校验', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-user-version-'));
        dirs.push(dir);
        const dbPath = join(dir, 'fast-skip.db');
        const recheckPath = join(dir, 'recheck.db');
        const journal = JSON.parse(readFileSync(join(process.cwd(), 'drizzle/meta/_journal.json'), 'utf8')) as {
            entries: unknown[];
        };

        const script = `
import { Database } from 'bun:sqlite';
import { EXPECTED_SCHEMA_USER_VERSION, migrateSqliteDatabase } from ${JSON.stringify(join(process.cwd(), 'src/core/db/index.ts'))};

const sqlite = new Database(${JSON.stringify(dbPath)});
migrateSqliteDatabase(sqlite);
const firstUv = sqlite.query('PRAGMA user_version').get().user_version;
sqlite.exec('DROP TABLE __drizzle_migrations');
migrateSqliteDatabase(sqlite);
const missingTable = sqlite.query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get();
sqlite.close();

const fresh = new Database(${JSON.stringify(recheckPath)});
migrateSqliteDatabase(fresh);
fresh.exec('PRAGMA user_version = 0');
migrateSqliteDatabase(fresh);
const restoredUv = fresh.query('PRAGMA user_version').get().user_version;
fresh.close();

console.log(JSON.stringify({ expected: EXPECTED_SCHEMA_USER_VERSION, firstUv, missingTable, restoredUv }));
`;
        const output = execFileSync(process.execPath, ['-e', script], {
            cwd: process.cwd(),
            encoding: 'utf8',
        });
        const parsed = JSON.parse(output.trim()) as {
            expected: number;
            firstUv: number;
            missingTable: unknown;
            restoredUv: number;
        };
        expect(parsed.expected).toBe(journal.entries.length);
        expect(parsed.firstUv).toBe(journal.entries.length);
        expect(parsed.missingTable).toBeNull();
        expect(parsed.restoredUv).toBe(journal.entries.length);
    });

    test('外键失败后第二次打开依然拒绝且不写 user_version，空库伪造 user_version 不会跳过建表', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-uv-guard-'));
        const orphanDbPath = join(dir, 'orphan-fk.db');
        const spoofedDbPath = join(dir, 'spoofed-empty.db');

        const script = `
import { Database } from 'bun:sqlite';
import { EXPECTED_SCHEMA_USER_VERSION, migrateSqliteDatabase } from ${JSON.stringify(join(process.cwd(), 'src/core/db/index.ts'))};

// 1) 已迁移库被写入孤立已完成 task_runs 后重置 user_version=0，连续两次打开都必须拒绝且不写 user_version
const orphanDb = new Database(${JSON.stringify(orphanDbPath)});
migrateSqliteDatabase(orphanDb);
orphanDb.exec('PRAGMA foreign_keys = OFF;');
orphanDb.exec("INSERT INTO task_runs (id, task_id, status) VALUES (99, 999999, 'done')");
orphanDb.exec('PRAGMA user_version = 0;');
let firstErr = null;
let secondErr = null;
try { migrateSqliteDatabase(orphanDb); } catch (e) { firstErr = e.message; }
try { migrateSqliteDatabase(orphanDb); } catch (e) { secondErr = e.message; }
const orphanUv = orphanDb.query('PRAGMA user_version').get().user_version;
orphanDb.close();

// 2) 空库硬设 user_version = EXPECTED_SCHEMA_USER_VERSION 不得跳过建表
const spoofedDb = new Database(${JSON.stringify(spoofedDbPath)});
spoofedDb.exec('PRAGMA user_version = ' + EXPECTED_SCHEMA_USER_VERSION);
migrateSqliteDatabase(spoofedDb);
const tableCount = spoofedDb.query("SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name IN ('gateway_lock','tasks','task_runs','task_templates')").get().c;
spoofedDb.close();

console.log(JSON.stringify({ firstErr, secondErr, orphanUv, tableCount }));
`;
        try {
            const output = execFileSync(process.execPath, ['-e', script], {
                cwd: process.cwd(),
                encoding: 'utf8',
            });
            const parsed = JSON.parse(output.trim()) as {
                firstErr: string | null;
                secondErr: string | null;
                orphanUv: number;
                tableCount: number;
            };
            expect(parsed.firstErr).toContain('孤立关联记录');
            expect(parsed.secondErr).toContain('孤立关联记录');
            expect(parsed.orphanUv).toBe(0);
            expect(parsed.tableCount).toBe(4);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('并发首次打开数据库', () => {
    test('多个进程同时创建并迁移同一新库时全部成功', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-concurrent-open-'));
        try {
            const script = join(dir, 'open.ts');
            writeFileSync(script, `const { getDb, closeDb } = await import(${JSON.stringify(join(process.cwd(), 'src/core/db/index.ts'))});\ngetDb();\ncloseDb();\n`);
            for (let round = 0; round < 3; round += 1) {
                const databasePath = join(dir, `round-${round}.db`);
                const exits = await Promise.all(Array.from({ length: 5 }, () => new Promise<number | null>((resolve) => {
                    const child = spawn(process.execPath, [script], {
                        env: { ...process.env, SUPERTASK_DB_PATH: databasePath },
                        stdio: 'ignore',
                    });
                    child.once('close', resolve);
                })));
                expect(exits).toEqual([0, 0, 0, 0, 0]);
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);
});

