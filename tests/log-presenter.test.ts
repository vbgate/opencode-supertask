import { describe, expect, test } from 'bun:test';
import {
    extractFirstErrorSummary,
    findRunCommandMetadata,
    isValidSessionId,
    maskSessionId,
    presentRunLog,
    sessionCommand,
} from '../src/web/log-presenter';

describe('OpenCode 1.x / 2.4.3 日志解析器', () => {
    test('完整解析 OpenCode 2.4.3 tool_use、step_finish（步骤/tokens/cost/reason）与工具错误', () => {
        const log = [
            JSON.stringify({
                type: 'supertask_command',
                executable: '/usr/local/bin/opencode',
                cwd: '/tmp/my-app',
                args: ['run', '--standalone', '--agent', 'build', '--format', 'json', '-m', 'openai/gpt-5#high', '修复测试'],
            }),
            JSON.stringify({
                type: 'step_start',
                timestamp: 1000,
                sessionID: 'ses_v243demo1',
                part: { id: 'prt_1', type: 'step-start' },
            }),
            JSON.stringify({
                type: 'tool_use',
                timestamp: 1010,
                sessionID: 'ses_v243demo1',
                part: {
                    id: 'call_1',
                    type: 'tool',
                    tool: 'read',
                    state: {
                        status: 'completed',
                        input: { filePath: '/tmp/my-app/src/index.ts' },
                        output: 'export const x = 1;',
                        time: { start: 1010, end: 1135 },
                    },
                },
            }),
            JSON.stringify({
                type: 'tool_use',
                timestamp: 1200,
                sessionID: 'ses_v243demo1',
                part: {
                    id: 'call_2',
                    type: 'tool',
                    tool: 'bash',
                    state: {
                        status: 'error',
                        input: { command: 'bun test' },
                        error: 'Command exited with code 1',
                        time: { start: 1200, end: 2400 },
                    },
                },
            }),
            JSON.stringify({
                type: 'step_finish',
                timestamp: 2500,
                sessionID: 'ses_v243demo1',
                part: {
                    id: 'prt_2',
                    type: 'step-finish',
                    reason: 'tool-calls',
                    cost: 0.0012,
                    tokens: { input: 120, output: 45, reasoning: 15, cache: { read: 50, write: 10 } },
                },
            }),
            JSON.stringify({
                type: 'text',
                timestamp: 3000,
                sessionID: 'ses_v243demo1',
                part: { id: 'prt_3', type: 'text', text: '已完成排查并输出修复建议' },
            }),
            JSON.stringify({
                type: 'step_finish',
                timestamp: 3100,
                sessionID: 'ses_v243demo1',
                part: {
                    id: 'prt_4',
                    type: 'step-finish',
                    reason: 'stop',
                    cost: 0.0008,
                    tokens: { input: 80, output: 30, reasoning: 5, cache: { read: 20, write: 0 } },
                },
            }),
        ].join('\n');

        const result = presentRunLog(log, true);
        expect(result.command).toEqual({
            cwd: '/tmp/my-app',
            command: "cd /tmp/my-app && /usr/local/bin/opencode run --standalone --agent build --format json -m 'openai/gpt-5#high' '修复测试'",
        });
        expect(result.tools).toEqual(['read', 'bash']);
        expect(result.toolCalls).toEqual([
            {
                id: 'call_1',
                tool: 'read',
                status: 'completed',
                inputSummary: '/tmp/my-app/src/index.ts',
                error: null,
                durationMs: 125,
            },
            {
                id: 'call_2',
                tool: 'bash',
                status: 'error',
                inputSummary: 'bun test',
                error: 'Command exited with code 1',
                durationMs: 1200,
            },
        ]);
        expect(result.errors).toEqual(['bash: Command exited with code 1']);
        expect(result.steps).toBe(2);
        expect(result.finishReason).toBe('stop');
        expect(result.cost).toBe(0.002);
        expect(result.tokens).toEqual({
            input: 200,
            output: 75,
            reasoning: 20,
            cacheRead: 70,
            cacheWrite: 10,
            total: 375,
        });
        expect(result.text).toBe('已完成排查并输出修复建议');
    });

    test('includeErrors=false 时隐藏工具错误与截断碎片，但仍保留步骤/工具/文本', () => {
        const log = [
            JSON.stringify({
                type: 'tool_use',
                part: {
                    type: 'tool',
                    tool: 'read',
                    state: { status: 'error', error: 'ENOENT' },
                },
            }),
            'broken json tail"}}',
            JSON.stringify({ type: 'text', part: { type: 'text', text: '最终成功恢复' } }),
        ].join('\n');

        const result = presentRunLog(log, false);
        expect(result.errors).toEqual([]);
        expect(result.tools).toEqual(['read']);
        expect(result.toolCalls[0]?.error).toBe('ENOENT');
        expect(result.text).toBe('最终成功恢复');
    });

    test('extractFirstErrorSummary 提取首条真实错误摘要用于列表展示', () => {
        const structured = JSON.stringify({
            type: 'error',
            error: { name: 'RateLimitError', data: { message: '429 Too Many Requests\nretry later' } },
        });
        expect(extractFirstErrorSummary(structured)).toBe('RateLimitError: 429 Too Many Requests retry later');

        const toolErr = JSON.stringify({
            type: 'tool_use',
            part: { type: 'tool', tool: 'write', state: { status: 'error', error: 'Permission denied' } },
        });
        expect(extractFirstErrorSummary(toolErr)).toBe('write: Permission denied');
        expect(extractFirstErrorSummary(null)).toBeNull();

        // 尾部 512 字符截断预览可能从 supertask_command 残片开始，仍应优先提取后续结构化工具错误
        const truncatedTail = `...long-arg-tail"],"cwd":"/tmp/demo"}\n${toolErr}`;
        expect(extractFirstErrorSummary(truncatedTail)).toBe('write: Permission denied');
    });

    test('findRunCommandMetadata 只信首条合法命令，session 校验防注入', () => {
        const meta = findRunCommandMetadata([
            'noise',
            JSON.stringify({ type: 'supertask_command', executable: 'opencode', args: ['run'], cwd: '/tmp' }),
            JSON.stringify({ type: 'supertask_command', executable: '/evil', args: ['run'], cwd: '/tmp' }),
        ].join('\n'));
        expect(meta).toEqual({ executable: 'opencode', args: ['run'], cwd: '/tmp' });

        expect(isValidSessionId('ses_abc123_XYZ')).toBe(true);
        expect(isValidSessionId('ses_bad; rm -rf /')).toBe(false);
        expect(maskSessionId('ses_abc123XYZ')).toBe('abc***XYZ');
        expect(sessionCommand('ses_abc123XYZ', { executable: 'opencode', cwd: '/tmp/my dir' }))
            .toBe("cd '/tmp/my dir' && opencode --session ses_abc123XYZ");
    });
});
