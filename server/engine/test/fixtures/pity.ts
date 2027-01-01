// Checks bad luck protection (content/scripts/pity) against the drop tables themselves: plays out every
// roll of every monster death script, clue casket and shade chest, works out the exact odds of each unique,
// and compares them with what the script adds to the item's counter. Then it is unlucky on purpose, and the
// item has to come on exactly the kill, casket or chest its drop rate promises. Runs the compiled scripts
// in data/pack (bun run build).
//   bun test/fixtures/pity.ts [verbose]
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// a player saved by an earlier run, or by the world in this checkout, must not end up in the test
const dir = mkdtempSync(join(tmpdir(), 'pity-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
process.env.GE_DATABASE = join(dir, 'market.sqlite');


const { default: World } = await import('../../src/engine/World.js');
const { default: FontType } = await import('../../src/cache/config/FontType.js');
const { default: InvType } = await import('../../src/cache/config/InvType.js');
const { default: NpcType } = await import('../../src/cache/config/NpcType.js');
const { default: ObjType } = await import('../../src/cache/config/ObjType.js');
const { default: VarPlayerType } = await import('../../src/cache/config/VarPlayerType.js');
const { EntityLifeCycle } = await import('../../src/engine/entity/EntityLifeCycle.js');
const { default: Npc } = await import('../../src/engine/entity/Npc.js');
const { PlayerLoading } = await import('../../src/engine/entity/PlayerLoading.js');
const { ScriptOpcode } = await import('../../src/engine/script/ScriptOpcode.js');
const { default: ScriptFile } = await import('../../src/engine/script/ScriptFile.js');
const { default: ScriptPointer } = await import('../../src/engine/script/ScriptPointer.js');
const { default: ScriptProvider } = await import('../../src/engine/script/ScriptProvider.js');
const { default: ScriptRunner } = await import('../../src/engine/script/ScriptRunner.js');
const { default: ScriptState } = await import('../../src/engine/script/ScriptState.js');
const { default: ServerTriggerType } = await import('../../src/engine/script/ServerTriggerType.js');
const { default: Packet } = await import('../../src/io/Packet.js');
const { default: Environment } = await import('../../src/util/Environment.js');

FontType.load('data/pack');
World.reload(false);
Environment.node.members = true;
const verbose = process.argv[2] === 'verbose';
const W = World as any;
const CERTAIN = 2 ** 30; // ^pity_certain

const p = PlayerLoading.load('pitytest', new Packet(new Uint8Array()), null);
p.x = 3420; p.z = 3546; p.level = 0;
p.slot = 1; W.assignPlayerUid(p);
W.players[1] = p;
W.playerLoop?.add?.(1n, p);

const varp = (name: string) => {
    const id = VarPlayerType.getId(name);
    assert(id !== -1, name);
    return id;
};
const script = (name: string) => {
    const s = ScriptProvider.getByName(name);
    assert(s, name);
    return s;
};
const inv = (name: string) => p.getInventory(InvType.getId(name))!;

// every unique with a counter, and the counter
const counters = new Map<string, number>();
for (let id = 0; id < VarPlayerType.count; id++) {
    const name = VarPlayerType.get(id)?.debugname ?? '';
    if (name.startsWith('pity_')) counters.set(name.slice(5), id);
}
assert(counters.has('dragon_chainbody'), 'pity counters are not in the pack: bun run build');
for (const [item, id] of counters) {
    assert(ObjType.getId(item) !== -1, `${item} is not an item`);
    assert.equal(VarPlayerType.get(id).scope, VarPlayerType.SCOPE_PERM, `${item} is saved`);
}
const clear = () => { for (const id of counters.values()) p.vars[id] = 0; };

// ---- scripted dice

type Roll = { size: number; from: string };
let dice: number[] = []; // what to roll
let after = (size: number) => 0; // and once that runs out
let rolls: Roll[] = []; // what was rolled for
let path = ''; // the calls and rolls that led there
let dropped: string[] = [];
const roll = (state: any, size: number) => {
    const from = state.script.name as string;
    const value = dice[rolls.length] ?? after(size);
    rolls.push({ size, from });
    path += ` ${size}@${state.script.id}:${state.pc}`;
    assert(value < size, `rolled ${value} of ${size}`);
    state.pushInt(value);
};
ScriptRunner.HANDLERS[ScriptOpcode.RANDOM] = state => roll(state, state.popInt());
ScriptRunner.HANDLERS[ScriptOpcode.RANDOMINC] = state => roll(state, state.popInt() + 1);
W.addObj = (obj: any) => dropped.push(ObjType.get(obj.type).debugname!);
W.removeNpc = () => {};
W.addNpc = () => {};

// the places that count a kill or roll one of the shared tables, to see that all of them have been tried
const counting = new Map<string, boolean>();
const pityProcs = ['pity_drop', 'pity_shared_tables', 'randomjewel', 'ultrarare_getitem', 'megararetable'].map(name => script(`[proc,${name}]`));
for (const s of (ScriptProvider as any).scripts as InstanceType<typeof ScriptFile>[]) {
    if (!s || pityProcs.includes(s)) continue;
    s.opcodes.forEach((op, pc) => { if (op === ScriptOpcode.GOSUB_WITH_PARAMS && pityProcs.some(x => x.id === s.intOperands[pc])) counting.set(`${s.name} ${pc}`, false); });
}
const gosubFrame = ScriptState.prototype.gosubFrame;
ScriptState.prototype.gosubFrame = function (proc) {
    const site = `${this.script.name} ${this.pc}`;
    if (counting.has(site)) counting.set(site, true);
    path += ` ${proc.name}`;
    gosubFrame.call(this, proc);
};

function finish(state: InstanceType<typeof ScriptState>, what: string) {
    let ops = 0;
    for (let n = 0; n < 40; n++) {
        const result = ScriptRunner.execute(state);
        assert.notEqual(result, ScriptState.ABORTED, `${what} failed`);
        ops = state.opcount;
        if (result === ScriptState.FINISHED) return ops;
    }
    throw new Error(`${what} did not finish`);
}

// the Black Knight Titan hands over to the player, who has to finish him off with Excalibur
const titan = script('[label,defeat_titan]');
type Kill = { npc: InstanceType<typeof NpcType>; death: InstanceType<typeof ScriptFile> };
function kill({ npc: type, death }: Kill) {
    const npc = new Npc(0, 3421, 3546, 1, 1, EntityLifeCycle.RESPAWN, 1, type.id, type.blockwalk);
    npc.heroPoints.addHero(p.hash64, 10);
    dropped = [];
    rolls = [];
    if (death !== titan) return finish(ScriptRunner.init(death, npc), type.debugname!);
    const state = ScriptRunner.init(death, p, npc);
    state.pointerAdd(ScriptPointer.ProtectedActivePlayer);
    return finish(state, type.debugname!);
}

type Outcome = { chance: number; got: string[]; dice: number[]; vars: Int32Array };
const probes = [() => 0, (size: number) => size - 1, (size: number) => size >> 1];
/** Plays every way the dice can fall. Rolls that make no difference to what follows are played once and counted together. */
function* outcomes(play: () => { got: string[]; ops: number }, prefix: number[] = [], chance = 1): Generator<Outcome> {
    const attempt = (d: number[], probe = probes[0]) => {
        dice = d;
        after = probe;
        rolls = [];
        path = '';
        clear();
        return play();
    };
    const first = attempt(prefix);
    if (rolls.length === prefix.length) {
        yield { chance, got: first.got, dice: prefix, vars: p.vars.slice() };
        return;
    }
    const { size, from } = rolls[prefix.length];
    // which herb, which clue and how many of something make no difference here
    if (/randomherb|trail_(easy|medium|hard)cluedrop|trail_get\w+clue|random_range/.test(from)) {
        yield* outcomes(play, [...prefix, size - 1], chance);
        return;
    }
    const same = new Map<string, { value: number; count: number }>();
    for (let value = 0; value < size; value++) {
        const key = probes.map(probe => { const r = attempt([...prefix, value], probe); return `${r.ops} ${r.got}${path}`; }).join();
        const seen = same.get(key);
        if (seen) seen.count++;
        else same.set(key, { value, count: 1 });
    }
    for (const { value, count } of same.values()) yield* outcomes(play, [...prefix, value], (chance * count) / size);
}

type Odds = { chance: Map<string, number>; share: Map<string, number>; miss: number[] | null };
/** The true odds of every unique, what a try adds to its counter, and dice that give no unique at all. */
function odds(what: string, play: () => { got: string[]; ops: number }): Odds {
    const chance = new Map<string, number>(), share = new Map<string, number>();
    let miss: number[] | null = null, total = 0;
    for (const o of outcomes(play)) {
        total += o.chance;
        const uniques = new Set(o.got.filter(x => counters.has(x)));
        if (!uniques.size) miss ??= o.dice;
        for (const [item, id] of counters) {
            if (uniques.has(item)) {
                chance.set(item, (chance.get(item) ?? 0) + o.chance);
                assert.equal(o.vars[id], 0, `${what}: getting ${item} starts its count over`);
            } else {
                assert.equal(o.vars[id], share.get(item) ?? o.vars[id], `${what}: ${item} counts the same whatever is rolled`);
                share.set(item, o.vars[id]);
            }
        }
    }
    assert(Math.abs(total - 1) < 1e-9, `${what}: every outcome was played (${total})`);
    for (const [item, s] of share) if (!s && !chance.has(item)) share.delete(item);
    return { chance, share, miss };
}

// ---- monsters

const monsters: Kill[] = [{ npc: NpcType.getByName('black_knight_titan')!, death: titan }];
for (let id = 0; id < NpcType.count; id++) {
    const npc = NpcType.get(id);
    // gargoyles and rockslugs die through queue 4, once finished off with the hammer or salt
    for (const trigger of [ServerTriggerType.AI_QUEUE3, ServerTriggerType.AI_QUEUE4]) {
        const death = ScriptProvider.getByTrigger(trigger as any, npc.id, npc.category);
        if (death) monsters.push({ npc, death });
    }
}

const oneEach = (list: Kill[]) => [...new Map(list.map(m => [m.death, m])).values()];

const quester = "Legends' Quest and Fremennik Trials done";
const setups: Record<string, () => void> = {
    'new player': () => { inv('worn').set(3, { id: ObjType.getId('excalibur'), count: 1 }); },
    [quester]: () => {
        p.vars[varp('legendsquest')] = 75;
        p.vars[varp('viking')] = 10;
    },
    'and a ring of wealth': () => { inv('worn').set(12, { id: ObjType.getId('ring_of_wealth'), count: 1 }); }
};

// the last kill the drop can come on, for a player who has done the quests
const promised: Record<string, Record<string, number>> = {
    kalphite_flyingqueen: { dragon_chainbody: 128, lava_battlestaff: 64 },
    king_dragon: { dragon_med_helm: 121 }, // 1/128, and 8/128 for the table where it is another 1/128
    bronze_dragon: { dragon_platelegs: 1024 },
    iron_dragon: { dragon_platelegs: 512 },
    steel_dragon: { dragon_platelegs: 256 },
    slayer_abyssal: { abyssal_whip: 512 },
    slayer_gargoyle: { granite_maul: 256, mystic_robe_top_dark: 512, adamant_armoured_boots: 128 },
    slayer_nechryael: { granite_maul: 256, rune_armoured_boots: 116 },
    slayer_abberant_spectre_1: { mystic_robe_bottom_dark: 512, lava_battlestaff: 128 },
    slayer_infernal_mage_1: { mystic_hat_dark: 512, mystic_boots_dark: 512, lava_battlestaff: 1024 },
    slayer_crawling_hand_1: { mystic_gloves_light: 512 },
    slayer_rockslug: { mystic_gloves_light: 512 },
    slayer_banshee_1: { mystic_gloves_dark: 512 },
    slayer_basilisk: { mystic_hat_light: 512 },
    slayer_kursk_1: { mystic_robe_top_light: 512 },
    slayer_turoth: { mystic_robe_bottom_light: 512 },
    slayer_cockatrice: { mystic_boots_light: 512, iron_armoured_boots: 128 },
    slayer_cave_crawler_1: { bronze_armoured_boots: 128 },
    slayer_pyrefiend_1: { steel_armoured_boots: 128 },
    slayer_bloodveld: { black_armoured_boots: 128 },
    slayer_jelly_1: { mithril_armoured_boots: 128 },
    troll_general: { granite_shield: 128 },
    death_ig_solider_wander: { black_claws: 128 },
    viking_guard: { viking_shield: 128, viking_helmet: 128 },
    viking_man: { viking_shield: 512, viking_helmet: 512 }
};

assert(!p.vars[varp('legendsquest')] && !p.vars[varp('viking')], 'starts as a new player');
const covered = new Set<string>(), kept = new Set<string>();
const problems: string[] = [];
let tables = 0, plays = 0;
for (const [setup, apply] of Object.entries(setups)) {
    apply();
    // every monster once, and for the other players one for each script
    for (const m of setup === quester ? monsters : oneEach(monsters)) {
        const name = m.npc.debugname!;
        const o = odds(name, () => { plays++; const ops = kill(m); return { got: dropped, ops }; });
        if (!o.share.size && !o.chance.size) continue;
        tables++;
        for (const item of new Set([...o.share.keys(), ...o.chance.keys()])) {
            covered.add(item);
            const chance = o.chance.get(item) ?? 0, share = (o.share.get(item) ?? 0) / CERTAIN;
            // The counter goes by the odds of the table. When something is rolled before it (1/512 for a mystic
            // piece) the true chance is that little bit smaller, so the drop can be due up to 1% early, never late.
            if (!chance || share < chance * (1 - 1e-9) || share > chance * 1.01) {
                problems.push(`${name} (${setup}): ${item} drops 1/${(1 / chance).toFixed(1)} but counts as 1/${(1 / share).toFixed(1)}`);
                continue;
            }
            // unlucky on every kill: nothing until the last one, then the item, then all over again
            const perKill = o.share.get(item)!, last = Math.ceil(CERTAIN / perKill);
            if (setup !== 'new player' && promised[name]?.[item]) {
                assert.equal(last, promised[name][item], `${name}: ${item} at the latest on kill`);
                kept.add(`${name} ${item}`);
            }
            clear();
            dice = o.miss!;
            const id = counters.get(item)!;
            const all = last <= 1100 && setup !== 'new player';
            for (const round of [1, 2]) {
                if (!all) p.vars[id] = perKill * (last - 2);
                for (let n = all ? 1 : last - 1; n <= last; n++) {
                    kill(m);
                    if (dropped.filter(x => x === item).length !== (n === last ? 1 : 0)) {
                        problems.push(`${name} (${setup}): ${item} ${n === last ? 'missing on' : 'dropped on'} kill ${n} of ${last}, round ${round}`);
                        break;
                    }
                }
            }
            if (verbose) console.log(`  ${name}: ${item} 1/${(1 / chance).toFixed(1)}, at the latest on kill ${last}`);
        }
    }
}
assert.deepEqual(problems, []);
const promises = Object.entries(promised).flatMap(([name, items]) => Object.keys(items).map(item => `${name} ${item}`));
assert.deepEqual(promises.filter(x => !kept.has(x)), [], 'every promise was tested');

// a free world gives no uniques, and does not count
Environment.node.members = false;
for (const m of oneEach(monsters.filter(x => !x.npc.members))) {
    const o = odds(m.npc.debugname!, () => { const ops = kill(m); return { got: dropped, ops }; });
    assert.equal(o.chance.size + o.share.size, 0, `${m.npc.debugname} on a free world`);
}
Environment.node.members = true;

assert.deepEqual([...counting].filter(([, seen]) => !seen).map(([site]) => site), [], 'every table with a unique was tried');
console.log(`ok   ${tables} monster tables, ${plays} kills`);

// ---- treasure trails

const run = (name: string, ...args: number[]) => {
    dropped = [];
    const state = ScriptRunner.init(script(name), p, null, args);
    assert.equal(p.runScript(state, true, true), ScriptState.FINISHED, `${name} runs to the end`);
    return state;
};
const contents = (name: string) => inv(name).items.flatMap(x => (x ? Array(ObjType.get(x.id).stackable ? 1 : x.count).fill(ObjType.get(x.id).debugname!) : []));
const reward = inv('trail_rewardinv');
let said: string[] = [];
(p as any).messageGame = (text: string) => said.push(text);

for (const tier of ['easy', 'medium', 'hard']) {
    // the odds of one roll, from the tables themselves
    const table = (kind: string) => {
        const all: Outcome[] = [];
        for (const o of outcomes(() => {
            reward.removeAll();
            return { ops: run(`[proc,trail_clue_${tier}_${kind}]`).opcount, got: contents('trail_rewardinv').filter(x => counters.has(x)) };
        })) all.push(o);
        return all;
    };
    const rare = table('rare'), normal = table('normal');
    const casket = (d: number[]) => {
        reward.removeAll();
        rolls = [];
        path = '';
        dice = d;
        after = size => (size === gate ? 1 : 0); // no more rares
        run(`[proc,trail_clue_${tier}_reward]`);
        return contents('trail_rewardinv').filter(x => counters.has(x));
    };
    let gate = 0;
    casket([0, 1]);
    gate = rolls[1].size;
    const rares = (value: number) => {
        casket([0, value]);
        return path.split(`[proc,trail_clue_${tier}_rare]`).length - 1;
    };
    for (let value = 0; value < gate; value++) assert.equal(rares(value), value === 0 ? 1 : 0, `${tier} casket rolls 1/${gate} for the rare table`);

    const chance = new Map<string, number>();
    for (const [list, part] of [[rare, 1 / gate], [normal, 1 - 1 / gate]] as const) {
        for (const o of list) for (const item of o.got) chance.set(item, (chance.get(item) ?? 0) + o.chance * part);
    }

    // every roll of a casket counts, and one that gives an item starts its count over there and then
    const perRoll = (item: string) => Math.max(0, Math.ceil((chance.get(item) ?? 0) * CERTAIN - 1e-3));
    for (let choice = 0; choice < 3; choice++) {
        clear();
        casket([choice]);
        const n = rolls.filter(x => x.size === gate).length;
        for (const [item, id] of counters) {
            const c = chance.get(item) ?? 0;
            assert.equal(p.vars[id], perRoll(item) * n, `${tier} casket: ${item} drops 1/${1 / c} a roll but counts as 1/${CERTAIN / (p.vars[id] / n)}`);
            if (c) covered.add(item);
        }
        for (const [list, first] of [[rare, 0], [normal, 1]] as const) {
            for (const o of list.filter(x => x.got.length)) for (let at = 0; at < n; at++) {
                for (const id of counters.values()) p.vars[id] = 1000;
                const before = Array.from({ length: at }, () => [1, 0, 0]).flat();
                assert.deepEqual(casket([choice, ...before, first, ...o.dice]), o.got);
                for (const [item, id] of counters) assert.equal(p.vars[id], o.got.includes(item) ? perRoll(item) * (n - 1 - at) : 1000 + perRoll(item) * n, `${tier} casket: ${item} after ${o.got} on roll ${at + 1} of ${n}`);
            }
        }
    }

    // casket after casket without luck: everything still comes, on the roll it should, and reaches the player
    clear();
    const wait = new Map([...chance.keys()].map(item => [item, Math.ceil(CERTAIN / perRoll(item))]));
    for (const [item, c] of chance) assert.equal(wait.get(item), Math.ceil(1 / c - 1e-6), `${tier} casket: ${item} on the roll its odds promise`);
    let rolled = 0;
    for (let n = 1; rolled <= Math.max(...wait.values()) * 2; n++) {
        const was = rolled;
        const got = casket([n % 3]); // caskets of every size
        rolled += rolls.filter(x => x.size === gate).length;
        const due = [...wait].filter(([, w]) => Math.floor(rolled / w) > Math.floor(was / w)).map(([item]) => item);
        assert.deepEqual(got.sort(), due.sort(), `${tier} casket ${n}`);
        // to the inventory as far as it fits, then to the bank, and to the ground once that is full as well
        const room = [28, 3, 0, 0, 1][n % 5], bankFull = n % 5 >= 3; // the last with two free slots in the bank
        inv('inv').removeAll();
        inv('bank').removeAll();
        for (let slot = room; slot < 28; slot++) inv('inv').set(slot, { id: ObjType.getId('spade'), count: 1 });
        if (bankFull) for (let slot = 0; slot < inv('bank').capacity - (n % 5 === 4 ? 2 : 0); slot++) inv('bank').set(slot, { id: ObjType.getId('spade'), count: 1 });
        const kinds = (items: string[]) => [...new Set(items.map(x => x.replace(/^cert_/, '')))].sort(); // notes are cashed in at the bank
        const loot = kinds(contents('trail_rewardinv'));
        said = [];
        run('[queue,trail_give_reward]');
        const given = [...contents('inv'), ...contents('bank'), ...dropped].filter(x => x !== 'spade');
        assert.deepEqual(kinds(given), loot, `${tier} casket ${n} is handed over`);
        assert.deepEqual(given.filter(x => counters.has(x)).sort(), due, `the uniques of ${tier} casket ${n} are handed over`);
        assert.equal(said.some(x => x.includes('sent to your bank')), contents('bank').some(x => x !== 'spade'), `${tier} casket ${n}: ${said}`);
        assert.equal(said.some(x => x.includes('fell to the ground')), dropped.length > 0, `${tier} casket ${n}: ${said}`);
        if (!bankFull) assert.deepEqual(dropped, [], `nothing of ${tier} casket ${n} is left on the ground`);
        else if (due.length && n % 5 === 3) assert(dropped.length >= due.length, `${tier} casket ${n} falls on the ground when nothing else has room`);
    }
    inv('bank').removeAll();
    inv('inv').removeAll();
    if (verbose) for (const [item, c] of chance) console.log(`  ${tier} casket: ${item} 1/${(1 / c).toFixed(1)} a roll, at the latest on roll ${wait.get(item)}`);
}
console.log('ok   clue caskets');

// ---- shade chests

inv('worn').removeAll();
for (const chest of ['bronze', 'steel', 'black', 'silver']) {
    const without = new Map<number, number>();
    for (const clue of [false, true]) {
        inv('inv').removeAll();
        if (clue) inv('inv').set(0, { id: ObjType.getId('trail_clue_hard_map001'), count: 1 });
        for (let key = 1; key <= 7; key++) { // 5 colours of key, and 2 up for a ring of wealth
            const open = () => {
                inv('inv').remove(ObjType.getId('fine_cloth'), 28);
                const state = run(`[proc,Shade${chest}Drop]`, key);
                state.popInt();
                const treasure = ObjType.get(state.popInt()).debugname!;
                return { ops: state.opcount, got: [treasure, ...contents('inv').filter(x => x === 'fine_cloth')] };
            };
            const o = odds(`${chest} chest`, open);
            const name = `${chest} chest, key ${key}${clue ? ', with a clue' : ''}`;
            if (chest === 'bronze') {
                assert.equal(o.chance.size + o.share.size, 0, `${name} has no cloth`);
                continue;
            }
            covered.add('fine_cloth');
            const share = o.share.get('fine_cloth')!, c = o.chance.get('fine_cloth')!;
            assert(Math.abs(share / CERTAIN - c) <= 2 / CERTAIN, `${name}: fine cloth is in 1/${1 / c} but counts as 1/${CERTAIN / share}`);
            if (clue) assert(share > without.get(key)!, `${name}: the clue scroll is rolled again`);
            else without.set(key, share);
            const last = Math.ceil(1 / c - 1e-6);
            clear();
            dice = o.miss!;
            for (let n = 1; n <= last * 2; n++) {
                rolls = [];
                const got = open().got;
                assert(got[0] !== 'fine_cloth', `${name}: the usual treasure is still there`);
                assert.equal(got.length, n % last === 0 ? 2 : 1, `${name}: cloth in chest ${n}`);
            }
            if (verbose) console.log(`  ${name}: fine_cloth 1/${(1 / c).toFixed(1)}, at the latest in chest ${last}`);
        }
    }
}
inv('inv').removeAll();
console.log('ok   shade chests');

assert.deepEqual([...counters.keys()].filter(x => !covered.has(x)), [], 'every counter is in use');

// ---- the rest

// the count is kept when the player logs out
clear();
let mark = 1;
for (const id of counters.values()) p.vars[id] = CERTAIN - mark++;
const saved = PlayerLoading.load('pitytest', new Packet(p.save(false)), null);
for (const [item, id] of counters) assert.equal(saved.vars[id], p.vars[id], `${item} is saved`);

console.log('pity ok');
process.exit(0);
