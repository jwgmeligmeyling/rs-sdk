import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { createDefaultWorldConfig, migrateFromLegacyEnv, normalizeWorldConfig } from '../src/util/WorldConfig.js';

test('the drop rate defaults to 1 and is read from world.json or NODE_DROPRATE', () => {
    expect(createDefaultWorldConfig().node.dropRate).toBe(1);
    expect(normalizeWorldConfig({ node: { dropRate: 5 } }).node.dropRate).toBe(5);
    expect(migrateFromLegacyEnv(createDefaultWorldConfig(), { NODE_DROPRATE: '10' }).node.dropRate).toBe(10);
});

test('the drop rate multiplies unique drops and stacks, and nothing else', () => {
    // Runs against the compiled scripts in data/pack (bun run build), in its own process.
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures/drop-rate.ts'), '10000'], {
        cwd: join(import.meta.dir, '..'),
        stdout: 'pipe',
        stderr: 'pipe'
    });
    const output = result.stdout.toString() + result.stderr.toString();
    if (result.exitCode !== 0) throw new Error(output);
    expect(output).toContain('drop-rate ok');
}, 60000);
