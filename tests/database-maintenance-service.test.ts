import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import {
    linkSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as schema from '../src/core/db/schema';
import {
    DatabaseMaintenanceConflictError,
    DatabaseMaintenanceService,
} from '../src/core/services/database-maintenance.service';

const MIGRATIONS_FOLDER = join(process.cwd(), 'drizzle');

function ensureGatewayLock(sqliteDb: Database): void {
    sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS gateway_lock (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            pid INTEGER NOT NULL,
            acquired_at INTEGER NOT NULL,
            heartbeat_at INTEGER NOT NULL,
            ready_at INTEGER,
            version TEXT
        );
    `);
}

function realMigrate(sqliteDb: Database) {
    ensureGatewayLock(sqliteDb);
    const drizzleDb = drizzle(sqliteDb, { schema });
    migrate(drizzleDb, { migrationsFolder: MIGRATIONS_FOLDER });
    sqliteDb.exec('PRAGMA foreign_keys = ON;');
    return drizzleDb;
}

const tempDirs: string[] = [];
const openDatabases: Database[] = [];

function bindLiveFileDb(filePath: string) {
    const sqlite = new Database(filePath);
    openDatabases.push(sqlite);
    sqlite.exec('PRAGMA busy_timeout = 5000;');
    sqlite.exec('PRAGMA journal_mode = WAL;');
    sqlite.exec('PRAGMA foreign_keys = ON;');
    const drizzleDb = realMigrate(sqlite);

    mock.module('../src/core/db', () => ({
        db: drizzleDb,
        sqlite,
        schema,
        getDb: () => drizzleDb,
        getSqlite: () => sqlite,
        migrateSqliteDatabase: (target: Database) => realMigrate(target),
        closeDb: () => { sqlite.close(); },
        DB_FILE_PATH: filePath,
    }));

    return { sqlite, db: drizzleDb };
}

function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const database of openDatabases.splice(0)) {
        try { database.close(); } catch {}
    }
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('DatabaseMaintenanceService 进程内故障注入与完整性测试', () => {
    test('check / backup 正常执行，且拒绝覆盖当前库或已存在输出文件', () => {
        const dir = createTempDir('supertask-dbmaint-basic-');
        const dbPath = join(dir, 'tasks.db');
        const { sqlite } = bindLiveFileDb(dbPath);

        sqlite.query(`
            INSERT INTO tasks (name, agent, prompt, status) VALUES ('基础任务', 'build', 'p', 'pending')
        `).run();

        const check = DatabaseMaintenanceService.check();
        expect(check.ok).toBe(true);
        expect(check.counts.tasks).toBe(1);
        expect(check.missingTables).toEqual([]);
        expect(check.foreignKeyViolations).toBe(0);

        // 拒绝覆盖当前数据库
        expect(() => DatabaseMaintenanceService.backup(dbPath)).toThrow('不能覆盖当前数据库');

        // 正常备份
        const backupPath = join(dir, 'sub', 'manual.db');
        const backup = DatabaseMaintenanceService.backup(backupPath);
        expect(backup.path).toBe(backupPath);
        expect(backup.check.ok).toBe(true);
        expect(backup.check.counts.tasks).toBe(1);

        // 拒绝覆盖已存在备份文件
        expect(() => DatabaseMaintenanceService.backup(backupPath)).toThrow('备份文件已存在');
    });

    test('内存数据库支持 check/backup 但拒绝 restore', () => {
        const mem = new Database(':memory:');
        openDatabases.push(mem);
        const drizzleDb = realMigrate(mem);
        mock.module('../src/core/db', () => ({
            db: drizzleDb,
            sqlite: mem,
            schema,
            getDb: () => drizzleDb,
            getSqlite: () => mem,
            migrateSqliteDatabase: (target: Database) => realMigrate(target),
            closeDb: () => { mem.close(); },
            DB_FILE_PATH: ':memory:',
        }));

        expect(DatabaseMaintenanceService.check().ok).toBe(true);
        const backup = DatabaseMaintenanceService.backup();
        try {
            expect(backup.check.ok).toBe(true);
        } finally {
            rmSync(backup.path, { force: true });
        }
        expect(() => DatabaseMaintenanceService.restore('/tmp/anything.db')).toThrow('内存数据库不支持 restore');
    });

    test('clear 拒绝活跃 Gateway 与运行中任务，空闲时创建安全备份并清空全部业务表', () => {
        const dir = createTempDir('supertask-dbmaint-clear-');
        const dbPath = join(dir, 'tasks.db');
        const { sqlite } = bindLiveFileDb(dbPath);

        // 活跃 Gateway 冲突
        sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, ?)',
        ).run(process.pid, Date.now(), Date.now(), Date.now());
        expect(() => DatabaseMaintenanceService.clear()).toThrow(DatabaseMaintenanceConflictError);

        // 豁免当前 Gateway 时检查运行中任务冲突
        sqlite.query(`
            INSERT INTO tasks (name, agent, prompt, status) VALUES ('运行任务', 'build', 'p', 'running')
        `).run();
        expect(() => DatabaseMaintenanceService.clear({ allowCurrentGateway: true }))
            .toThrow(DatabaseMaintenanceConflictError);

        // 停机前后工作守卫检查
        expect(() => DatabaseMaintenanceService.assertIdleBeforeGatewayStop())
            .toThrow(DatabaseMaintenanceConflictError);

        // 改为 done 后校验 assertIdleBeforeGatewayStop / assertNoRunsStartedSince
        sqlite.exec("UPDATE tasks SET status = 'done'");
        const baseline = DatabaseMaintenanceService.assertIdleBeforeGatewayStop();
        expect(baseline).toBe(0);
        DatabaseMaintenanceService.assertNoRunsStartedSince(baseline);

        sqlite.query("INSERT INTO task_runs (task_id, status) VALUES (1, 'failed')").run();
        expect(() => DatabaseMaintenanceService.assertNoRunsStartedSince(baseline))
            .toThrow(DatabaseMaintenanceConflictError);

        // 正常 clear：豁免当前 Gateway，保留 gateway_lock，删除业务表并留下备份
        const cleared = DatabaseMaintenanceService.clear({ allowCurrentGateway: true });
        expect(cleared.deleted.tasks).toBe(1);
        expect(cleared.deleted.taskRuns).toBe(1);
        expect(cleared.check.counts.tasks).toBe(0);
        const lockCount = sqlite.query('SELECT count(*) AS c FROM gateway_lock').get() as { c: number };
        expect(lockCount.c).toBe(1);
    });

    test('restore 拒绝同路径、symlink、hardlink、不存在路径与目录路径', () => {
        const dir = createTempDir('supertask-dbmaint-paths-');
        const dbPath = join(dir, 'tasks.db');
        bindLiveFileDb(dbPath);

        expect(() => DatabaseMaintenanceService.restore(dbPath)).toThrow('不能是当前数据库文件');
        expect(() => DatabaseMaintenanceService.restore(join(dir, 'missing.db'))).toThrow('备份文件不存在');

        const folder = join(dir, 'as-dir');
        mkdirSync(folder);
        expect(() => DatabaseMaintenanceService.restore(folder)).toThrow('备份路径不是文件');

        const symPath = join(dir, 'sym.db');
        symlinkSync(dbPath, symPath);
        expect(() => DatabaseMaintenanceService.restore(symPath)).toThrow('符号链接或硬链接别名');

        const hardPath = join(dir, 'hard.db');
        linkSync(dbPath, hardPath);
        expect(() => DatabaseMaintenanceService.restore(hardPath)).toThrow('符号链接或硬链接别名');
    });

    test('restore 缺失必需表或外键违规备份时报错列出原因而非 "ok"（Bug #12），并保留 ConflictError 类型', () => {
        const dir = createTempDir('supertask-dbmaint-invalid-');
        const dbPath = join(dir, 'tasks.db');
        const { sqlite } = bindLiveFileDb(dbPath);

        // 1) 活跃 Gateway 冲突必须保留 DatabaseMaintenanceConflictError 实例（Bug #12）
        sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, ?)',
        ).run(process.pid, Date.now(), Date.now(), Date.now());
        const dummySource = join(dir, 'dummy.db');
        writeFileSync(dummySource, '');
        expect(() => DatabaseMaintenanceService.restore(dummySource))
            .toThrow(DatabaseMaintenanceConflictError);
        sqlite.exec('DELETE FROM gateway_lock');

        // 2) 缺表备份（B-tree integrity 为 ok 但 missingTables 非空）
        const missingTablesPath = join(dir, 'missing-tables.db');
        const bad1 = new Database(missingTablesPath);
        bad1.exec('CREATE TABLE only_one (id INTEGER PRIMARY KEY)');
        bad1.close();
        try {
            DatabaseMaintenanceService.restore(missingTablesPath);
            throw new Error('应当抛出错误');
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            expect(msg).toContain('缺少必需表');
            expect(msg).not.toContain('备份文件无效：ok');
        }

        // 3) 外键违规备份（B-tree integrity 为 ok 但 foreignKeyViolations > 0）
        const fkBadPath = join(dir, 'fk-bad.db');
        const bad2 = new Database(fkBadPath);
        realMigrate(bad2);
        bad2.exec('PRAGMA foreign_keys = OFF');
        bad2.exec("INSERT INTO task_runs (task_id, status) VALUES (999999, 'failed')");
        bad2.exec('PRAGMA foreign_keys = ON');
        bad2.close();
        try {
            DatabaseMaintenanceService.restore(fkBadPath);
            throw new Error('应当抛出错误');
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            expect(msg).toContain('外键违规');
            expect(msg).not.toContain('备份文件无效：ok');
        }
    });

    test('restore 完整包含未 checkpoint 的 WAL 页、收敛遗留 running 并重置 PRAGMA user_version = 0', () => {
        const dir = createTempDir('supertask-dbmaint-wal-');
        const dbPath = join(dir, 'live.db');
        const { sqlite } = bindLiveFileDb(dbPath);

        // 先把 live 库设成 user_version = 10 并写入一条会被替换的任务
        sqlite.exec('PRAGMA user_version = 10;');
        sqlite.query("INSERT INTO tasks (name, agent, prompt, status) VALUES ('旧数据', 'build', 'old', 'done')").run();

        // 构造一个 WAL 模式下带未 checkpoint 数据与遗留 running 任务/run 的备份源
        const sourcePath = join(dir, 'source-wal.db');
        const src = new Database(sourcePath);
        src.exec('PRAGMA journal_mode = WAL;');
        src.exec('PRAGMA wal_autocheckpoint = 0;');
        realMigrate(src);
        src.query("INSERT INTO tasks (name, agent, prompt, status) VALUES ('来自WAL的运行任务', 'build', 'wal', 'running')").run();
        src.query("INSERT INTO task_runs (task_id, status, log) VALUES (1, 'running', 'partial')").run();
        // 保持 src 打开且未 checkpoint，验证 serialize() 仍生成一致快照
        try {
            const result = DatabaseMaintenanceService.restore(sourcePath);
            expect(result.recoveredRunningTasks).toBe(1);
            expect(result.closedRunningRuns).toBe(1);
            expect(result.check.ok).toBe(true);
            expect(result.check.counts.tasks).toBe(1);
            expect(result.check.runningTasks).toBe(0);
            expect(result.check.runningRuns).toBe(0);

            const restoredTask = sqlite.query('SELECT name, status FROM tasks').get() as { name: string; status: string };
            expect(restoredTask).toEqual({ name: '来自WAL的运行任务', status: 'pending' });
            const restoredRun = sqlite.query('SELECT status, log FROM task_runs').get() as { status: string; log: string };
            expect(restoredRun.status).toBe('failed');
            expect(restoredRun.log).toContain('数据库恢复时关闭遗留运行记录');

            // 验证 restore 重置了 PRAGMA user_version = 0
            const uv = sqlite.query('PRAGMA user_version').get() as { user_version: number };
            expect(uv.user_version).toBe(0);
        } finally {
            src.close();
        }
    });

    test('restore 对未知表/未知列/不兼容列/不可补默认 live-only 列全部失败关闭且事务回滚、清理 stage 临时文件', () => {
        const dir = createTempDir('supertask-dbmaint-schema-');
        const dbPath = join(dir, 'live.db');
        const { sqlite } = bindLiveFileDb(dbPath);
        sqlite.query("INSERT INTO tasks (name, agent, prompt, status) VALUES ('必须完好无损', 'build', 'keep', 'done')").run();

        // 1) source 包含未知表
        const unknownTableSrc = join(dir, 'unknown-table.db');
        const s1 = new Database(unknownTableSrc);
        realMigrate(s1);
        s1.exec('CREATE TABLE future_unknown_table (id INTEGER PRIMARY KEY)');
        s1.close();
        expect(() => DatabaseMaintenanceService.restore(unknownTableSrc)).toThrow('不认识的业务表');

        // 2) source 包含未知列
        const unknownColSrc = join(dir, 'unknown-col.db');
        const s2 = new Database(unknownColSrc);
        realMigrate(s2);
        s2.exec('ALTER TABLE tasks ADD COLUMN future_extra_col TEXT');
        s2.close();
        expect(() => DatabaseMaintenanceService.restore(unknownColSrc)).toThrow('不认识的可写列');

        // 3) source 列定义不兼容（先给 live 加一列 TEXT，给 source 加同名 INTEGER）
        sqlite.exec('ALTER TABLE tasks ADD COLUMN compat_col TEXT');
        const mismatchColSrc = join(dir, 'mismatch-col.db');
        const s3 = new Database(mismatchColSrc);
        realMigrate(s3);
        s3.exec('ALTER TABLE tasks ADD COLUMN compat_col INTEGER');
        s3.close();
        expect(() => DatabaseMaintenanceService.restore(mismatchColSrc)).toThrow('定义不兼容');

        // 4) live 有合法可空 live-only 列 + live-only 新表：旧备份应可安全恢复并清空 live-only 新表
        sqlite.exec('CREATE TABLE live_only_future (id INTEGER PRIMARY KEY, label TEXT)');
        sqlite.exec("INSERT INTO live_only_future (label) VALUES ('stale-row')");
        const olderCleanSrc = join(dir, 'older-clean.db');
        const s4 = new Database(olderCleanSrc);
        realMigrate(s4);
        s4.query("INSERT INTO tasks (name, agent, prompt, status) VALUES ('来自旧备份', 'build', 'ok', 'done')").run();
        s4.close();
        const okRes = DatabaseMaintenanceService.restore(olderCleanSrc);
        expect(okRes.check.counts.tasks).toBe(1);
        const liveOnlyRows = sqlite.query('SELECT count(*) AS c FROM live_only_future').get() as { c: number };
        expect(liveOnlyRows.c).toBe(0);

        // 5) live 新增非空无默认值列：无法安全从旧备份补默认 → 拒绝恢复并回滚
        sqlite.exec('CREATE TABLE custom_shared (id INTEGER PRIMARY KEY, required_new TEXT NOT NULL)');
        const missingReqColSrc = join(dir, 'missing-req-col.db');
        const s5 = new Database(missingReqColSrc);
        realMigrate(s5);
        s5.exec('CREATE TABLE custom_shared (id INTEGER PRIMARY KEY)');
        s5.close();
        expect(() => DatabaseMaintenanceService.restore(missingReqColSrc)).toThrow('无法从旧备份安全补默认值');

        // 确认 stage tmp 文件已全部清理
        const leftovers = readdirSync(dir).filter((name) => name.includes('.restore-'));
        expect(leftovers).toEqual([]);
    });
});
