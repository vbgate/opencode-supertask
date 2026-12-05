import { beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb } from './helpers/mock-db';
import { tryFollowViaSse, verifyGatewayMatchesLocalDb } from '../src/cli/logs';

describe('CLI logs SSE Gateway 身份与作用域校验', () => {
    let testDb: ReturnType<typeof setupTestDb>;

    beforeEach(() => {
        testDb = setupTestDb();
    });

    test('缺少 gateway_lock、未 ready 或心跳陈旧时拒绝连接 SSE', async () => {
        const controller = new AbortController();
        let called = false;
        const fakeFetch = async () => {
            called = true;
            return new Response(JSON.stringify({ pid: process.pid, lock: { pid: process.pid, readyAt: 1 } }));
        };

        expect(await verifyGatewayMatchesLocalDb('http://127.0.0.1:4680', controller.signal, fakeFetch)).toBe(false);
        expect(called).toBe(false);

        const now = Date.now();
        testDb.sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, NULL)',
        ).run(process.pid, now, now);
        expect(await verifyGatewayMatchesLocalDb('http://127.0.0.1:4680', controller.signal, fakeFetch)).toBe(false);
        expect(called).toBe(false);

        testDb.sqlite.query(
            'UPDATE gateway_lock SET heartbeat_at = ?, ready_at = ? WHERE id = 1',
        ).run(now - 60_000, now - 60_000);
        expect(await verifyGatewayMatchesLocalDb('http://127.0.0.1:4680', controller.signal, fakeFetch)).toBe(false);
        expect(called).toBe(false);
    });

    test('目标端口运行的 Gateway PID 或 readyAt 不匹配本库时拒绝串读 SSE', async () => {
        const now = Date.now();
        testDb.sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, ?)',
        ).run(42424, now, now, now - 100);

        const requestedUrls: string[] = [];
        const mismatchedPidFetch = async (input: string | URL) => {
            requestedUrls.push(String(input));
            return new Response(JSON.stringify({
                status: 'ok',
                pid: 99999,
                lock: { pid: 99999, readyAt: now - 100 },
            }), { status: 200 });
        };

        const controller = new AbortController();
        const chunks: string[] = [];
        const streamed = await tryFollowViaSse(7, (chunk) => chunks.push(chunk), controller.signal, {
            baseUrl: 'http://127.0.0.1:4680',
            fetchImpl: mismatchedPidFetch,
        });
        expect(streamed).toBe(false);
        expect(requestedUrls).toEqual(['http://127.0.0.1:4680/health']);
        expect(chunks).toEqual([]);

        const mismatchedReadyAtFetch = async () => new Response(JSON.stringify({
            status: 'ok',
            pid: 42424,
            lock: { pid: 42424, readyAt: now - 999 },
        }), { status: 200 });
        expect(await verifyGatewayMatchesLocalDb('http://127.0.0.1:4680', controller.signal, mismatchedReadyAtFetch)).toBe(false);
    });

    test('Gateway PID 与 readyAt 完全匹配时正常消费 snapshot、log 与 done 事件', async () => {
        const now = Date.now();
        const readyAt = now - 200;
        testDb.sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, ?)',
        ).run(42424, now, now, readyAt);

        const encoder = new TextEncoder();
        const matchingFetch = async (input: string | URL) => {
            const url = String(input);
            if (url.endsWith('/health')) {
                return new Response(JSON.stringify({
                    status: 'ok',
                    pid: 42424,
                    dbPath: ':memory:',
                    lock: { pid: 42424, readyAt },
                }), { status: 200 });
            }
            const stream = new ReadableStream<Uint8Array>({
                start(ctrl) {
                    ctrl.enqueue(encoder.encode('event: snapshot\ndata: {"raw":"第一行历史"}\n\n'));
                    ctrl.enqueue(encoder.encode('event: log\ndata: {"line":"实时输出"}\n\n'));
                    ctrl.enqueue(encoder.encode('event: done\ndata: {"status":"done"}\n\n'));
                    ctrl.close();
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
            });
        };

        const controller = new AbortController();
        const chunks: string[] = [];
        const requestedUrls: string[] = [];
        const trackedFetch = async (input: string | URL) => {
            requestedUrls.push(String(input));
            return matchingFetch(input);
        };
        const streamed = await tryFollowViaSse(7, (chunk) => chunks.push(chunk), controller.signal, {
            baseUrl: 'http://127.0.0.1:4680',
            fetchImpl: trackedFetch,
            tailLines: 25,
        });
        expect(streamed).toBe(true);
        expect(chunks).toEqual(['第一行历史\n', '实时输出\n']);
        expect(requestedUrls[1]).toContain('expectedPid=42424');
        expect(requestedUrls[1]).toContain(`expectedReadyAt=${readyAt}`);
        expect(requestedUrls[1]).toContain('expectedDb=');
        expect(requestedUrls[1]).toContain('tail=25');
    });

    test('/health 返回不同 dbPath 时拒绝串读（覆盖在线备份复制 gateway_lock 场景）', async () => {
        const now = Date.now();
        const readyAt = now - 150;
        testDb.sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, ?)',
        ).run(42424, now, now, readyAt);

        const controller = new AbortController();
        const otherDbFetch = async () => new Response(JSON.stringify({
            status: 'ok',
            pid: 42424,
            dbPath: '/tmp/other-instance/tasks.db',
            lock: { pid: 42424, readyAt },
        }), { status: 200 });
        expect(await verifyGatewayMatchesLocalDb('http://127.0.0.1:4680', controller.signal, otherDbFetch)).toBe(false);

        const missingDbFetch = async () => new Response(JSON.stringify({
            status: 'ok',
            pid: 42424,
            lock: { pid: 42424, readyAt },
        }), { status: 200 });
        expect(await verifyGatewayMatchesLocalDb('http://127.0.0.1:4680', controller.signal, missingDbFetch)).toBe(false);
    });

    test('SSE 未收到 done 事件即遇 EOF 时返回 false 以便回退本库轮询', async () => {
        const now = Date.now();
        const readyAt = now - 150;
        testDb.sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, ?)',
        ).run(42424, now, now, readyAt);

        const encoder = new TextEncoder();
        const truncatedFetch = async (input: string | URL) => {
            if (String(input).endsWith('/health')) {
                return new Response(JSON.stringify({
                    status: 'ok',
                    pid: 42424,
                    dbPath: ':memory:',
                    lock: { pid: 42424, readyAt },
                }), { status: 200 });
            }
            const stream = new ReadableStream<Uint8Array>({
                start(ctrl) {
                    ctrl.enqueue(encoder.encode('event: log\ndata: {"line":"中途断流前日志"}\n\n'));
                    ctrl.close();
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
            });
        };

        const controller = new AbortController();
        const chunks: string[] = [];
        const done = await tryFollowViaSse(7, (chunk) => chunks.push(chunk), controller.signal, {
            baseUrl: 'http://127.0.0.1:4680',
            fetchImpl: truncatedFetch,
        });
        expect(done).toBe(false);
        expect(chunks).toEqual(['中途断流前日志\n']);
    });
});
