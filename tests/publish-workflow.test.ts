import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

describe('npm 发布通道与纯制品工作流契约', () => {
    test('不存在 GitHub Actions CI 工作流，且无工作流监听 push 或 pull_request', () => {
        const workflowsDir = join(process.cwd(), '.github/workflows');
        expect(existsSync(join(workflowsDir, 'ci.yml'))).toBe(false);

        const workflowFiles = readdirSync(workflowsDir)
            .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
            .sort();
        expect(workflowFiles).toEqual(['publish.yml']);

        for (const file of workflowFiles) {
            const content = readFileSync(join(workflowsDir, file), 'utf8');
            expect(content).not.toMatch(/^\s*push\s*:/m);
            expect(content).not.toMatch(/^\s*pull_request\s*:/m);
        }
    });

    test('publish.yml 仅由 release/workflow_dispatch 触发并使用 OIDC 发布对应通道', () => {
        const workflow = readFileSync(join(process.cwd(), '.github/workflows/publish.yml'), 'utf8');
        const packageJson = JSON.parse(
            readFileSync(join(process.cwd(), 'package.json'), 'utf8'),
        ) as { engines?: { bun?: string } };

        expect(workflow).toContain('release:');
        expect(workflow).toContain('types: [published]');
        expect(workflow).toContain('workflow_dispatch:');
        expect(workflow).toContain('id-token: write');
        expect(workflow).not.toContain('NPM_TOKEN');
        expect(workflow).not.toContain('NODE_AUTH_TOKEN');
        expect(workflow).toContain('"${PACKAGE_VERSION#v}" == *-*');
        expect(workflow).toContain('npm publish --access public --tag next "$PACKAGE_ARCHIVE"');
        expect(workflow).toContain('npm publish --access public --tag latest "$PACKAGE_ARCHIVE"');
        expect(workflow).toContain('echo "PACKAGE_ARCHIVE=$archive_path" >> "$GITHUB_ENV"');
        expect(workflow).not.toMatch(/run:\s+npm publish --access public\s*$/m);
        expect(workflow).not.toContain('bun run test:coverage');
        expect(workflow).not.toContain('bun run test:browser');
        expect(workflow).not.toContain('bun test');
        expect(packageJson.engines?.bun).toBe('>=1.1.45');
    });
});
