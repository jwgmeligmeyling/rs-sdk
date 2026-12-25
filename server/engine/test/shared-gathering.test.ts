import { expect, test } from 'bun:test';
import { join } from 'node:path';

import LocGatherers from '../src/engine/entity/LocGatherers.js';

test('players sharing a rock or tree each gather as if they were alone', () => {
    // Runs against the compiled scripts in data/pack (bun run build) with the real map, in its own process.
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures/shared-gathering.ts')], {
        cwd: join(import.meta.dir, '..'),
        env: { ...process.env, GE_ENABLED: 'false' },
        stdout: 'pipe',
        stderr: 'pipe'
    });
    const output = result.stdout.toString() + result.stderr.toString();
    if (result.exitCode !== 0) throw new Error(output);
    expect(output).toContain('shared-gathering ok');
}, 120000);

const [A, B, C] = [1n, 2n, 3n];
const RESPAWN = 1000;
const { GRACE_TICKS, FORGET_TICKS, MAX_RETRIES } = LocGatherers;

test('a loc depletes when everyone working on it has had their share', () => {
    const rock = new LocGatherers();
    for (const player of [A, B, C]) rock.start(player, 8, 1);
    expect(rock.deplete(A, true, RESPAWN, 5)).toBe(false);
    expect(rock.deplete(A, true, RESPAWN, 6)).toBe(false);
    expect(rock.deplete(B, false, RESPAWN, 7)).toBe(false); // logs, but not their last
    expect(rock.deplete(C, true, RESPAWN, 8)).toBe(false);
    expect(rock.deplete(B, true, RESPAWN, 9)).toBe(true);
});

test('alone, a loc depletes exactly when it always did', () => {
    const tree = new LocGatherers();
    tree.start(A, 3, 0);
    expect(tree.deplete(A, false, RESPAWN, 3)).toBe(false);
    expect(tree.deplete(A, true, RESPAWN, 7)).toBe(true);
});

test('a player who stops rolling no longer holds the loc', () => {
    const rock = new LocGatherers();
    rock.roll(B, 0);
    expect(rock.isShared(A, GRACE_TICKS)).toBe(true);
    expect(rock.deplete(A, true, RESPAWN, GRACE_TICKS)).toBe(false);
    expect(rock.isShared(A, GRACE_TICKS + 1)).toBe(false);
    // A had their share already, so the next one takes the loc with it whether or not it would have alone
    expect(rock.deplete(A, false, RESPAWN, GRACE_TICKS + 1)).toBe(true);
});

test('a swing holds the loc until its roll, also after a break', () => {
    for (const rolled of [true, false]) {
        const rock = new LocGatherers();
        rock.start(B, 8, 1);
        rock.start(B, 8, 2); // scripts report the same swing more than once
        if (rolled) {
            rock.roll(B, 8);
            rock.start(B, 16, 9);
        }
        rock.start(B, 37, 30);
        expect(rock.deplete(A, true, RESPAWN, 37)).toBe(false);
    }
});

test('second accounts that never roll cannot keep a loc alive', () => {
    // However they time their swings, A's next resources take the loc with them.
    for (const every of [1, 13, 50, FORGET_TICKS, FORGET_TICKS + 20]) {
        const rock = new LocGatherers();
        for (let alt = 0n; alt < 5n; alt++) rock.start(100n + alt, 7, 0);
        rock.deplete(A, true, 100000, 1);
        let tick = 1;
        do {
            tick++;
            for (let alt = 0; alt < 5; alt++) if ((tick + alt * 11) % every === 0) rock.start(100n + BigInt(alt), tick + 7, tick);
        } while (!rock.deplete(A, true, 100000, tick) && tick < 5000);
        expect(tick).toBeLessThan((MAX_RETRIES + 2) * (FORGET_TICKS + 20));
    }
});

test('a player can break off a few swings, and rolling earns more', () => {
    const rock = new LocGatherers();
    let tick = 0;
    const swing = () => {
        rock.start(B, tick + 8, tick);
        const holds = rock.isShared(A, tick + 8);
        tick += 20; // broken off, and no longer holding by the next one
        return holds;
    };
    for (let i = 0; i <= MAX_RETRIES; i++) expect(swing()).toBe(true);
    expect(swing()).toBe(false);
    rock.roll(B, tick);
    tick += 20;
    expect([swing(), swing(), swing()]).toEqual([true, true, false]);
});

test('a player who had their share does not wait for those who came after that', () => {
    const rock = new LocGatherers();
    rock.start(A, 3, 0);
    rock.start(B, 8, 1);
    expect(rock.deplete(A, true, RESPAWN, 3)).toBe(false);
    // C arrives and holds the rock against B, who has yet to have a share, but not against A
    rock.start(C, 16, 9);
    expect(rock.deplete(B, true, RESPAWN, 10)).toBe(false);
    expect(rock.deplete(A, true, RESPAWN, 11)).toBe(true);
});

test('second accounts taking turns do not give anyone an endless rock', () => {
    const rock = new LocGatherers();
    rock.start(A, 3, 0);
    let ores = 0;
    for (let tick = 1; ; tick++) {
        // a fresh account every 60 ticks, with some overlap, and A wins an ore every 40
        for (const alt of [Math.floor(tick / 60), Math.floor((tick + 20) / 60)]) rock.roll(100n + BigInt(alt), tick);
        if (tick % 40 !== 0) continue;
        ores++;
        if (rock.deplete(A, true, 2400, tick)) break;
        expect(tick).toBeLessThan(1000);
    }
    // at the first ore, the account that leaves at tick 119 had just arrived
    expect(ores).toBe(4);
});

test('nobody gets a second share by staying, or by leaving for less than a respawn', () => {
    const rock = new LocGatherers();
    rock.roll(B, 0);
    expect(rock.deplete(A, true, RESPAWN, 1)).toBe(false);
    rock.start(A, 508, 500);
    expect(rock.deplete(B, true, RESPAWN, 505)).toBe(true);

    const tree = new LocGatherers();
    tree.roll(B, 0);
    expect(tree.deplete(A, true, 50, 1)).toBe(false);
    for (let tick = 2; tick < 300; tick += 4) tree.roll(A, tick);
    tree.roll(B, 300);
    expect(tree.deplete(B, true, 50, 300)).toBe(true);
});

test('a player who was gone for longer than that is a new arrival', () => {
    const rock = new LocGatherers();
    rock.roll(B, 0);
    expect(rock.deplete(A, true, RESPAWN, 1)).toBe(false);
    rock.start(A, 1508, 1500);
    expect(rock.deplete(B, true, RESPAWN, 1505)).toBe(false);
});
