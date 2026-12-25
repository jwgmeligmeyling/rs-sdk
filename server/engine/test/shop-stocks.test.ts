import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('every player has their own shop stock', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shop-stocks-'));
    try {
        const result = Bun.spawnSync([process.execPath, 'test', join(import.meta.dir, 'fixtures/shop-stocks.ts')], {
            cwd: join(import.meta.dir, '..'),
            env: { ...process.env, GE_DATABASE: join(dir, 'market.sqlite') },
            stdout: 'pipe',
            stderr: 'pipe'
        });
        const output = result.stdout.toString() + result.stderr.toString();
        if (result.exitCode !== 0) throw new Error(output);
        expect(output).toContain('0 fail');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}, 120000);
