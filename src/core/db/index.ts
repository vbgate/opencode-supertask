import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import * as schema from './schema';
import { existsSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const DEFAULT_DB_PATH = join(homedir(), '.local/share/opencode/tasks.db');
export const DB_FILE_PATH = process.env.SUPERTASK_DB_PATH || DEFAULT_DB_PATH;
/** 与 drizzle/meta/_journal.json 迁移数一致；仅在全量迁移+gateway_lock+FK 校验通过后写入 PRAGMA user_version。 */
export const EXPECTED_SCHEMA_USER_VERSION = 11;
export { schema };

let _sqlite: Database | null = null;
let _db: ReturnType<typeof drizzle> | null = null;
let _migrationRan = false;

function getMigrationsFolder(): string {
    const __dirname = dirname(fileURLToPath(import.meta.url));
    let dir = __dirname;
    for (let i = 0; i < 5; i++) {
        const candidate = join(dir, 'drizzle', 'meta', '_journal.json');
        if (existsSync(candidate)) {
            return join(dir, 'drizzle');
        }
        dir = dirname(dir);
    }
    return join(__dirname, '../../drizzle');
}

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
    const columns = sqliteDb.query('PRAGMA table_info(gateway_lock)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'ready_at')) {
        sqliteDb.exec('ALTER TABLE gateway_lock ADD COLUMN ready_at INTEGER;');
    }
    if (!columns.some((column) => column.name === 'version')) {
        sqliteDb.exec('ALTER TABLE gateway_lock ADD COLUMN version TEXT;');
    }
}

function getAppliedMigrationCount(sqliteDb: Database): number | null {
    const table = sqliteDb.query(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
    ).get() as { ok: number } | null;
    if (!table) return null;
    const row = sqliteDb.query(
        'SELECT count(*) AS count FROM __drizzle_migrations',
    ).get() as { count: number } | null;
    return row ? Number(row.count) : 0;
}

const REQUIRED_CORE_TABLES = ['gateway_lock', 'tasks', 'task_runs', 'task_templates'] as const;

function hasRequiredCoreTables(sqliteDb: Database): boolean {
    const row = sqliteDb.query(
        "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('gateway_lock', 'tasks', 'task_runs', 'task_templates')",
    ).get() as { count?: number } | null;
    return Number(row?.count ?? 0) === REQUIRED_CORE_TABLES.length;
}

function readSchemaUserVersion(sqliteDb: Database): number {
    const row = sqliteDb.query('PRAGMA user_version;').get() as { user_version?: number } | null;
    return Number(row?.user_version ?? 0);
}

export function migrateSqliteDatabase(sqliteDb: Database): ReturnType<typeof drizzle> {
    const currentUserVersion = readSchemaUserVersion(sqliteDb);
    if (currentUserVersion === EXPECTED_SCHEMA_USER_VERSION && hasRequiredCoreTables(sqliteDb)) {
        return drizzle(sqliteDb, { schema });
    }

    ensureGatewayLock(sqliteDb);
    const drizzleDb = drizzle(sqliteDb, { schema });
    migrate(drizzleDb, { migrationsFolder: getMigrationsFolder() });
    sqliteDb.exec('PRAGMA foreign_keys = ON;');
    const violations = sqliteDb.query('PRAGMA foreign_key_check;').all();
    if (violations.length > 0) {
        throw new Error(`检测到 ${violations.length} 条孤立关联记录，请先修复数据再启动`);
    }
    const afterCount = getAppliedMigrationCount(sqliteDb);
    // 仅当数据库处于当前精确版本（非 N+1 降级库）、核心表齐全且外键校验通过时标记 user_version，供后续冷启动快速跳过扫盘迁移。
    if (
        afterCount === EXPECTED_SCHEMA_USER_VERSION
        && hasRequiredCoreTables(sqliteDb)
        && currentUserVersion <= EXPECTED_SCHEMA_USER_VERSION
    ) {
        sqliteDb.exec(`PRAGMA user_version = ${EXPECTED_SCHEMA_USER_VERSION};`);
    }
    return drizzleDb;
}

// 升级后 Gateway、插件和 CLI 可能同时首次打开数据库：drizzle 在事务外读取已应用迁移，
// 落后的一方会在自己的事务里重复执行同一迁移并整体回滚。重读迁移表后即为空操作，因此只对这类冲突有界重试。
const CONCURRENT_MIGRATION_PATTERN = /already exists|duplicate column name/i;

function migrateWithConcurrentOpenRetry(sqliteDb: Database): ReturnType<typeof drizzle> {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return migrateSqliteDatabase(sqliteDb);
        } catch (error) {
            const message = error instanceof Error ? `${error.message} ${String(error.cause ?? '')}` : String(error);
            if (attempt >= 5 || !CONCURRENT_MIGRATION_PATTERN.test(message)) throw error;
            Bun.sleepSync(50 * attempt);
        }
    }
}

/** 新库切换 WAL 需要排他锁，且 SQLite 此时不走 busy handler；并发首次打开时有界重试。已是 WAL 时为空操作。 */
function enableWal(sqliteDb: Database): void {
    for (let attempt = 1; ; attempt += 1) {
        try {
            sqliteDb.exec('PRAGMA journal_mode = WAL;');
            return;
        } catch (error) {
            if (attempt >= 20 || !/database is locked/i.test(error instanceof Error ? error.message : String(error))) throw error;
            Bun.sleepSync(25 * attempt);
        }
    }
}

function initDb() {
    const dataDir = dirname(DB_FILE_PATH);
    if (!existsSync(dataDir)) {
        mkdirSync(dataDir, { recursive: true });
    }
    _sqlite = new Database(DB_FILE_PATH);
    _sqlite.exec('PRAGMA busy_timeout = 5000;');
    enableWal(_sqlite);
    _sqlite.exec('PRAGMA synchronous = NORMAL;');
    _sqlite.exec('PRAGMA temp_store = MEMORY;');
    _sqlite.exec('PRAGMA cache_size = -32000;');
    _sqlite.exec('PRAGMA foreign_keys = ON;');
    if (!_migrationRan) {
        try {
            _db = migrateWithConcurrentOpenRetry(_sqlite);
            _migrationRan = true;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            _migrationRan = false;
            _sqlite.close();
            _sqlite = null;
            _db = null;
            console.error(`[supertask] migration failed: ${msg}`);
            throw new Error(`[supertask] DB migration failed: ${msg}`);
        }
    } else {
        _db = drizzle(_sqlite, { schema });
    }

    return _db;
}

export function getDb() {
    if (!_db) initDb();
    return _db!;
}

export function getSqlite() {
    if (!_sqlite) initDb();
    return _sqlite!;
}

export function closeDb() {
    if (_sqlite) {
        _sqlite.close();
        _sqlite = null;
        _db = null;
        _migrationRan = false;
    }
}

export const db = new Proxy({} as ReturnType<typeof drizzle>, {
    get(_, prop) {
        const target = getDb();
        const value = Reflect.get(target, prop);
        if (typeof value === 'function') return value.bind(target);
        return value;
    },
});

export const sqlite = new Proxy({} as Database, {
    get(_, prop) {
        const target = getSqlite();
        const value = Reflect.get(target, prop);
        if (typeof value === 'function') return value.bind(target);
        return value;
    },
});
