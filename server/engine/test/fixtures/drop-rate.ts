// Kills monsters through their compiled death scripts at several drop rates and checks what lands on the ground.
//   bun test/fixtures/drop-rate.ts [kills=20000]
import { strict as assert } from 'node:assert';
const { default: World } = await import('../../src/engine/World.js');
const { default: ObjType } = await import('../../src/cache/config/ObjType.js');
const { default: NpcType } = await import('../../src/cache/config/NpcType.js');
const { default: InvType } = await import('../../src/cache/config/InvType.js');
const { default: VarPlayerType } = await import('../../src/cache/config/VarPlayerType.js');
const { default: FontType } = await import('../../src/cache/config/FontType.js');
const { default: Packet } = await import('../../src/io/Packet.js');
const { default: Npc } = await import('../../src/engine/entity/Npc.js');
const { EntityLifeCycle } = await import('../../src/engine/entity/EntityLifeCycle.js');
const { PlayerLoading } = await import('../../src/engine/entity/PlayerLoading.js');
const { default: ScriptProvider } = await import('../../src/engine/script/ScriptProvider.js');
const { default: ScriptRunner } = await import('../../src/engine/script/ScriptRunner.js');
const { default: ScriptPointer } = await import('../../src/engine/script/ScriptPointer.js');
const { default: ScriptState } = await import('../../src/engine/script/ScriptState.js');
const { default: ServerTriggerType } = await import('../../src/engine/script/ServerTriggerType.js');
const { default: Environment } = await import('../../src/util/Environment.js');
const { getDropRate, scaleDropCount } = await import('../../src/engine/DropRate.js');
const { Inventory } = await import('../../src/engine/Inventory.js');

FontType.load('data/pack');
World.reload(false);
Environment.node.members = true;
const kills = Number(process.argv[2] ?? 20000);
const W = World as any;
const p = PlayerLoading.load('droprate', new Packet(new Uint8Array()), null);
p.x = 3420; p.z = 3546; p.level = 0;
p.slot = 1; W.assignPlayerUid(p);
W.players[1] = p;
W.playerLoop?.add?.(1n, p);

const setVar = (name: string, value: number) => p.vars[VarPlayerType.getId(name)] = value;
const wear = (name: string) => p.getInventory(InvType.WORN)!.set(0, { id: ObjType.getId(name), count: 1 });
setVar('viking', 10); // the Fremennik shield and helm only drop once The Fremennik Trials is complete

let got: { name: string; count: number; stackable: boolean }[] = [];
W.addObj = (o: any) => { const t = ObjType.get(o.type); got.push({ name: t.debugname!, count: o.count, stackable: t.stackable }); };
W.removeNpc = () => {};

const newNpc = (name: string) => {
    const type = NpcType.get(NpcType.getId(name));
    const npc = new Npc(0, 3421, 3546, 1, 1, EntityLifeCycle.RESPAWN, 1, type.id, type.moverestrict, type.blockwalk as any);
    npc.heroPoints.addHero(p.hash64, 10);
    return npc;
};
/** drops per kill by name, and every stack size seen of each stackable */
function kill(name: string, rate: number) {
    Environment.node.dropRate = rate;
    const type = NpcType.get(NpcType.getId(name));
    // gargoyles and rockslugs die through queue 4, once finished off with the hammer or salt
    const trigger = /gargoyle|rockslug/.test(name) ? ServerTriggerType.AI_QUEUE4 : ServerTriggerType.AI_QUEUE3;
    const script = ScriptProvider.getByTrigger(trigger, type.id, type.category);
    assert(script, `${name} has no death script`);
    const odds: Record<string, number> = {}, stacks: Record<string, Set<number>> = {}, singles: Record<string, number> = {};
    for (let i = 0; i < kills; i++) {
        got = [];
        const s = ScriptRunner.init(script, newNpc(name));
        for (let n = 0; n < 20; n++) {
            const r = ScriptRunner.execute(s);
            assert.notEqual(r, ScriptState.ABORTED, `${name} death script failed`);
            if (r === ScriptState.FINISHED) break;
        }
        for (const g of got) {
            odds[g.name] = (odds[g.name] ?? 0) + 1 / kills;
            if (g.stackable) (stacks[g.name] ??= new Set()).add(g.count);
            else singles[g.name] = Math.max(singles[g.name] ?? 0, g.count);
        }
    }
    return { odds, stacks, singles };
}
function near(what: string, odds: number, expected: number) {
    const sd = Math.sqrt((expected * (1 - expected)) / kills);
    // wide enough to never fail by chance over the few hundred checks here; the few extra kills are for the rarest drops
    assert(Math.abs(odds - expected) <= 6 * sd + 5 / kills, `${what}: ${(odds * 100).toFixed(3)}%, expected ${(expected * 100).toFixed(3)}%`);
}

// The roll itself: the unique band is scaled, the rest keeps its proportions, and a rate of 1 changes nothing.
const roll = ScriptProvider.getByName('[proc,unique_random]')!;
for (const [total, from, to] of [[8, 0, 1], [8, 3, 5], [8, 7, 8]]) {
    for (const rate of [1, 2, 100]) {
        Environment.node.dropRate = rate;
        const seen = new Array(total).fill(0), weight = to - from, unique = Math.min(1, (weight * rate) / total);
        for (let i = 0; i < kills; i++) {
            const s = ScriptRunner.init(roll, p, null, [total, from, to]);
            ScriptRunner.execute(s);
            seen[s.popInt()] += 1 / kills;
        }
        assert.equal(seen.length, total);
        seen.forEach((n, i) => near(`unique_random(${total}, ${from}, ${to}) = ${i} at rate ${rate}`, n, i >= from && i < to ? unique / weight : (1 - unique) / (total - weight)));
    }
}

// Every unique, at its odds per kill. One in the main table is only rolled for when the pre roll finds nothing.
const uniques: [npc: string, obj: string, odds: number][] = [
    ['slayer_abyssal', 'abyssal_whip', 1 / 512],
    ['slayer_nechryael', 'granite_maul', 2 / 512],
    ['slayer_nechryael', 'rune_armoured_boots', (510 / 512) * (1 / 116)],
    ['slayer_gargoyle', 'granite_maul', 2 / 512],
    ['slayer_gargoyle', 'mystic_robe_top_dark', 1 / 512],
    ['slayer_gargoyle', 'adamant_armoured_boots', (509 / 512) * (1 / 128)],
    ['slayer_infernal_mage_1', 'mystic_hat_dark', 2 / 1024],
    ['slayer_infernal_mage_1', 'mystic_boots_dark', 2 / 1024],
    ['slayer_infernal_mage_1', 'lava_battlestaff', 1 / 1024],
    ['slayer_abberant_spectre_1', 'mystic_robe_bottom_dark', 1 / 512],
    ['slayer_abberant_spectre_1', 'lava_battlestaff', (511 / 512) * (1 / 128)],
    ['slayer_banshee_1', 'mystic_gloves_dark', 1 / 512],
    ['slayer_crawling_hand_1', 'mystic_gloves_light', 1 / 512],
    ['slayer_rockslug', 'mystic_gloves_light', 1 / 512],
    ['slayer_cockatrice', 'mystic_boots_light', 1 / 512],
    ['slayer_cockatrice', 'iron_armoured_boots', (511 / 512) * (1 / 128)],
    ['slayer_basilisk', 'mystic_hat_light', 1 / 512],
    ['slayer_kursk_1', 'mystic_robe_top_light', 1 / 512],
    ['slayer_turoth', 'mystic_robe_bottom_light', 1 / 512],
    ['slayer_cave_crawler_1', 'bronze_armoured_boots', 1 / 128],
    ['slayer_pyrefiend_1', 'steel_armoured_boots', 1 / 128],
    ['slayer_bloodveld', 'black_armoured_boots', 1 / 128],
    ['slayer_jelly_1', 'mithril_armoured_boots', 1 / 128],
    ['bronze_dragon', 'dragon_platelegs', 1 / 1024],
    ['iron_dragon', 'dragon_platelegs', 1 / 512],
    ['steel_dragon', 'dragon_platelegs', 1 / 256],
    ['kalphite_flyingqueen', 'dragon_chainbody', 1 / 128],
    ['kalphite_flyingqueen', 'lava_battlestaff', 2 / 128],
    ['troll_general', 'granite_shield', 1 / 128],
    ['death_ig_solider_wander', 'black_claws', 1 / 128],
    ['viking_guard', 'viking_shield', 1 / 128],
    ['viking_guard', 'viking_helmet', 1 / 128],
    ['viking_man2', 'viking_shield', 1 / 512],
    ['viking_man2', 'viking_helmet', 1 / 512]
];
const results = new Map<string, Record<number, ReturnType<typeof kill>>>();
for (const npc of new Set([...uniques.map(u => u[0]), 'king_dragon', 'goblin', 'chicken'])) {
    results.set(npc, { 1: kill(npc, 1), 20: kill(npc, 20) });
}
for (const [npc, obj, odds] of uniques) {
    for (const rate of [1, 20]) {
        const seen = results.get(npc)![rate].odds[obj] ?? 0;
        console.log(`${npc} ${obj} x${rate}: ${(seen * 100).toFixed(2)}% (${(odds * rate * 100).toFixed(2)}%)`);
        near(`${npc} ${obj} at rate ${rate}`, seen, odds * rate);
    }
}
// Nothing else drops more often: a roll next to a unique's would, if it were counted as the unique's.
const shared = ['dragon_med_helm', 'rune_spear', 'dragonshield_a', 'dragon_spear'];
for (const [npc, r] of results) {
    for (const [obj, odds] of Object.entries(r[20].odds)) {
        if (shared.includes(obj) || uniques.some(u => u[0] === npc && u[1] === obj)) continue;
        const was = r[1].odds[obj] ?? 0, sd = Math.sqrt((2 * Math.max(was, 1 / kills)) / kills);
        assert(odds <= was + 6 * sd + 5 / kills, `${npc} ${obj}: ${(odds * 100).toFixed(3)}% at rate 20, ${(was * 100).toFixed(3)}% at rate 1`);
    }
}
// Once a monster's uniques are all it drops, they still come up in proportion.
const maxed = kill('slayer_nechryael', 1000).odds;
near('granite_maul at rate 1000', maxed.granite_maul, 232 / 742);
near('rune_armoured_boots at rate 1000', maxed.rune_armoured_boots, 510 / 742);

// The shared rare drop tables, called on their own: they are reached too rarely to see through a kill.
const tally = (name: string, rate: number) => {
    Environment.node.dropRate = rate;
    const seen: Record<string, number> = {}, script = ScriptProvider.getByName(`[proc,${name}]`)!;
    for (let i = 0; i < kills; i++) {
        const s = ScriptRunner.init(script, newNpc('king_dragon'));
        s._activePlayer = p; s.pointerAdd(ScriptPointer.ActivePlayer);
        assert.equal(ScriptRunner.execute(s), ScriptState.FINISHED);
        s.popInt();
        const obj = s.popInt();
        const n = obj === -1 || obj === 0 ? 'nothing' : ObjType.get(obj).debugname!;
        seen[n] = (seen[n] ?? 0) + 1 / kills;
    }
    return seen;
};
const mega = { rune_spear: 8, dragonshield_a: 4, dragon_spear: 3 };
for (const rate of [1, 4, 20, 1000]) {
    const seen = tally('ultrarare_getitem', rate), all = Math.min(1, (rate * 353) / 16384);
    near(`dragon_med_helm at rate ${rate}`, seen.dragon_med_helm, (all * 128) / 353);
    for (const [obj, n] of Object.entries(mega)) near(`${obj} at rate ${rate}`, seen[obj] ?? 0, (all * n * 15) / 353);
    near(`coins at rate ${rate}`, seen.coins ?? 0, ((1 - all) * 21 * 128) / (16384 - 353));
}
// randomjewel only leads to those three once Legends' Quest is complete, and nearly twice as often with a ring of wealth.
for (const obj of Object.keys(mega)) assert.equal(tally('randomjewel', 500)[obj], undefined, `${obj} without Legends' Quest`);
setVar('legendsquest', 75);
for (const [total, rate] of [[128, 1], [128, 500], [65, 1], [65, 400]]) {
    if (total === 65) wear('ring_of_wealth');
    const seen = tally('randomjewel', rate), all = (rate * 15) / (total * 128);
    for (const [obj, n] of Object.entries(mega)) near(`${obj} from randomjewel (${total}) at rate ${rate}`, seen[obj] ?? 0, (all * n) / 15);
    near(`uncut_sapphire from randomjewel (${total}) at rate ${rate}`, seen.uncut_sapphire, ((1 - all) * 32 * 128) / (total * 128 - 15));
}

// The Black Knight Titan is finished off by the player's own script, and its loot is added there.
wear('excalibur');
const titanStacks = (rate: number) => {
    Environment.node.dropRate = rate;
    const seen = new Set<string>();
    for (let i = 0; i < 3000; i++) {
        const npc = newNpc('black_knight_titan');
        W.getNpc = () => npc;
        p.delayed = false;
        got = [];
        const s = ScriptRunner.init(ScriptProvider.getByName('[queue,queue_defeat_titan]')!, p, null, [npc.uid]);
        let r = ScriptRunner.execute(s);
        for (let n = 0; n < 20 && r !== ScriptState.FINISHED && r !== ScriptState.ABORTED; n++) r = ScriptRunner.execute(s);
        assert.equal(r, ScriptState.FINISHED, 'the Titan is not defeated');
        for (const g of got) {
            if (g.name === 'rune_javelin') continue; // from randomjewel, too rare to be sure to see
            if (g.stackable) seen.add(`${g.name} ${g.count / rate}`);
            else assert.equal(g.count, 1, `the Titan dropped a stack of ${g.name}`);
        }
    }
    return [...seen].sort();
};
const titan = titanStacks(1);
assert(titan.includes('coins 88') && titan.includes('steel_arrow 10'));
assert.deepEqual(titanStacks(20), titan);

// Stacks are multiplied, notes included, and everything else still drops one at a time and at its own odds.
for (const [npc, r] of results) {
    const one = r[1], twenty = r[20];
    for (const [obj, sizes] of Object.entries(twenty.stacks)) {
        for (const size of sizes) assert.equal(size % 20, 0, `${npc} dropped ${size} ${obj} at rate 20`);
    }
    for (const s of [one, twenty]) for (const [obj, n] of Object.entries(s.singles)) assert.equal(n, 1, `${npc} dropped a stack of ${obj}`);
}
const sizes = (npc: string, rate: number, obj: string) => [...(results.get(npc)![rate].stacks[obj] ?? [])].sort((a, b) => a - b);
assert.deepEqual(sizes('king_dragon', 1, 'cert_coal'), [100]);
assert.deepEqual(sizes('king_dragon', 20, 'cert_coal'), [2000]);
assert.deepEqual(sizes('king_dragon', 20, 'iron_arrow'), [690 * 20]);
assert.deepEqual(sizes('goblin', 1, 'coins'), [1, 5, 9, 15, 20]);
assert.deepEqual(sizes('goblin', 20, 'coins'), [20, 100, 180, 300, 400]);
assert.deepEqual(sizes('chicken', 20, 'feather'), sizes('chicken', 1, 'feather').map(n => n * 20));
near('dragon_med_helm from the King Black Dragon', results.get('king_dragon')![20].odds.dragon_med_helm, 20 / 128 + (8 / 128) * (108 / 127) * (20 / 128));
for (const rate of [1, 20]) near(`goblin bones at rate ${rate}`, results.get('goblin')![rate].odds.bones, 1);

// Only npc loot is scaled, and a bad rate or a huge stack can't break it.
const coins = ObjType.get(ObjType.getId('coins')), lobster = ObjType.get(ObjType.getId('lobster'));
const death = ScriptProvider.getByTrigger(ServerTriggerType.AI_QUEUE3, NpcType.getId('goblin'), -1)!;
Environment.node.dropRate = 20;
assert.equal(scaleDropCount(ScriptRunner.init(death, newNpc('goblin')), coins, 5), 100);
assert.equal(scaleDropCount(ScriptRunner.init(death, newNpc('goblin')), lobster, 5), 5);
assert.equal(scaleDropCount(ScriptRunner.init(death, p), coins, 5), 5, 'a player script is not loot');
assert.equal(scaleDropCount(ScriptRunner.init(ScriptProvider.getByName('[proc,npc_drop_ammo]')!, newNpc('goblin')), coins, 5), 5, 'missed npc ammo is not loot');
assert.equal(scaleDropCount(ScriptRunner.init(death, newNpc('goblin')), coins, Inventory.STACK_LIMIT), Inventory.STACK_LIMIT);
for (const [set, rate] of [[0, 1], [-5, 1], [3, 3], [1e9, 10_000]]) {
    Environment.node.dropRate = set;
    assert.equal(getDropRate(), rate);
}
console.log('\ndrop-rate ok');
process.exit(0);
