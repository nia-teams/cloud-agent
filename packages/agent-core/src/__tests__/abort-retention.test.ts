import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { expect, it } from 'vitest';

it('collects completed stream payloads and runtime state while the parent signal stays alive', () => {
    // Bundle the source under test so this regression does not depend on a prior build.
    const { outputFiles } = buildSync({
        entryPoints: [fileURLToPath(new URL('./abort-retention.fixture.ts', import.meta.url))],
        alias: { '@nia-teams/ai/protocol': fileURLToPath(new URL('../../../ai/src/protocol/index.ts', import.meta.url)) },
        bundle: true, packages: 'external', platform: 'node', format: 'esm', write: false,
    });
    const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-'], {
        input: outputFiles[0].text, encoding: 'utf8', timeout: 15_000,
        cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
    });
    if (child.error)
        throw child.error;
    expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(0);
    expect(child.stdout).toContain('0/64 retained Chat Completions payloads');
    expect(child.stdout).toContain('0/64 retained Responses payloads');
    expect(child.stdout).toContain('0/32 retained runtime states');
    console.log(child.stdout.trim());
}, 20_000);
