// Two players on one rock or tree each gather as if they were alone. Runs the compiled scripts in
// data/pack (bun run build) against real rocks and trees on the real map.
import { strict as assert } from 'node:assert';

import Component from '../../src/cache/config/Component.js';
import FontType from '../../src/cache/config/FontType.js';
import InvType from '../../src/cache/config/InvType.js';
import LocType from '../../src/cache/config/LocType.js';
import ObjType from '../../src/cache/config/ObjType.js';
import VarBitType from '../../src/cache/config/VarBitType.js';
import VarPlayerType from '../../src/cache/config/VarPlayerType.js';
import { PlayerLoading } from '../../src/engine/entity/PlayerLoading.js';
import { PlayerStat } from '../../src/engine/entity/PlayerStat.js';
import { ScriptOpcode } from '../../src/engine/script/ScriptOpcode.js';
import ScriptRunner from '../../src/engine/script/ScriptRunner.js';
import ScriptState from '../../src/engine/script/ScriptState.js';
import ServerTriggerType from '../../src/engine/script/ServerTriggerType.js';
import World from '../../src/engine/World.js';
import { EntityLifeCycle } from '../../src/engine/entity/EntityLifeCycle.js';
import { Interaction } from '../../src/engine/entity/Interaction.js';
import LocGatherers from '../../src/engine/entity/LocGatherers.js';
import Loc from '../../src/engine/entity/Loc.js';
import type Player from '../../src/engine/entity/Player.js';
import { isMapBlocked } from '../../src/engine/GameMap.js';
import type Zone from '../../src/engine/zone/Zone.js';
import Packet from '../../src/io/Packet.js';
import Environment from '../../src/util/Environment.js';

FontType.load('data/pack');
World.reload(false);
const W = World as any;
W.gameMap.init();
Environment.node.members = true;

const inv = InvType.getId('inv');
const obj = (name: string) => {
    const id = ObjType.getId(name);
    assert(id !== -1, name);
    return id;
};
const locId = (name: string) => {
    const id = LocType.getId(name);
    assert(id !== -1, name);
    return id;
};

// Every player gets their own repeatable dice, so the same player rolls the same numbers alone and in company.
const dice = new Map<Player, () => number>();
const forced = new Map<Player, number>(); // result of random(), overrides the dice
const wins = new Map<Player, number>(); // successful gathering rolls
const rolls = new Map<Player, number[]>(); // ticks with a gathering roll, counted from the start of the run
let started = 0;
function rolled(player: Player) {
    const ticks = rolls.get(player)!;
    if (ticks.at(-1) !== tick - started) ticks.push(tick - started);
}
function seed(player: Player, value: number) {
    let state = value * 0x9e3779b9;
    dice.set(player, () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    });
    wins.set(player, 0);
    rolls.set(player, []);
}
ScriptRunner.HANDLERS[ScriptOpcode.RANDOM] = (state: ScriptState) => {
    const n = state.popInt();
    rolled(state.activePlayer);
    state.pushInt(forced.get(state.activePlayer) ?? Math.floor(dice.get(state.activePlayer)!() * n));
};
ScriptRunner.HANDLERS[ScriptOpcode.STAT_RANDOM] = (state: ScriptState) => {
    const [stat, low, high] = state.popInts(3);
    rolled(state.activePlayer);
    const level = Math.min(state.activePlayer.levels[stat], 99);
    const value = Math.floor((low * (99 - level)) / 98) + Math.floor((high * (level - 1)) / 98) + 1;
    const won = value > Math.floor(dice.get(state.activePlayer)!() * 256);
    if (won) wins.set(state.activePlayer, wins.get(state.activePlayer)! + 1);
    state.pushInt(won ? 1 : 0);
};

let tick = 1000;
function step() {
    World.currentTick = ++tick;
    W.processPlayers();
    W.processZones();
    W.zonesTracking.forEach((zone: Zone) => zone.reset());
    W.zonesTracking.clear();
}

let slots = 0;
function spawn(name: string) {
    const p = PlayerLoading.load(name, new Packet(new Uint8Array()), null);
    p.x = p.z = 3222;
    p.level = 0;
    // Far from the next level, so no level-up dialog interrupts a run.
    for (let i = 0; i < p.levels.length; i++) {
        p.levels[i] = p.baseLevels[i] = 99;
        p.stats[i] = 150_000_000;
    }
    p.slot = ++slots;
    W.players[p.slot] = p;
    World.playerLoop.add(BigInt(p.slot), p);
    W.assignPlayerUid(p);
    p.isActive = true;
    W.gameMap.getZone(p.x, p.z, p.level).enter(p);
    seed(p, p.slot);
    return p;
}

function place(p: Player, [x, z]: [number, number]) {
    W.gameMap.getZone(p.x, p.z, p.level).leave(p);
    p.x = p.lastStepX = x;
    p.z = p.lastStepZ = z;
    W.gameMap.getZone(x, z, p.level).enter(p);
}

const first = spawn('gatherfirst'); // processed first every tick
const second = spawn('gathersecond');
first.vars[VarPlayerType.getId('legendsquest')] = second.vars[VarPlayerType.getId('legendsquest')] = 1000;

type Site = { loc: Loc; spots: [number, number][] };
/** Locs of this type on the map that two players can stand next to. */
function* findSites(name: string): Generator<Site> {
    const id = locId(name);
    for (const zone of W.gameMap.zonemap.zones.values() as Iterable<Zone>) {
        for (const loc of zone.getAllLocsUnsafe()) {
            if (loc.type !== id || loc.level !== 0) continue;
            const spots: [number, number][] = [];
            const [x, z] = [first.x, first.z];
            for (first.x = loc.x - 1; first.x <= loc.x + loc.width; first.x++) {
                for (first.z = loc.z - 1; first.z <= loc.z + loc.length; first.z++) {
                    if (!isMapBlocked(first.x, first.z, 0) && first.inOperableDistance(loc)) spots.push([first.x, first.z]);
                }
            }
            [first.x, first.z] = [x, z];
            if (spots.length >= 2) yield { loc, spots };
        }
    }
}

const sites = new Map<string, Site>();
function site(name: string): Site {
    if (!sites.has(name)) sites.set(name, findSites(name).next().value!);
    assert(sites.get(name), `no usable ${name} on the map`);
    return sites.get(name)!;
}

const click = (p: Player, loc: Loc) => {
    p.stopAction();
    p.setInteraction(Interaction.ENGINE, loc, ServerTriggerType.APLOC1);
};
const stop = (p: Player) => p.stopAction();

/** Ticks between two rolls. */
const pace = (tool: string) => ({ bronze_pickaxe: 8, rune_pickaxe: 3 })[tool] ?? 4;

type Worker = { player: Player; tools: string[]; seed: number; start?: number };
type Run = { gains: Map<Player, number[]>; stages: { type: number; at: number }[] };

/** Put the workers on a fresh loc, let them gather for a while and note when each of them got something. */
function gather(place_: Site, products: string[], workers: Worker[], ticks: number, during?: (at: number) => void, keep = false): Run {
    const { loc, spots } = place_;
    for (const p of [first, second]) {
        stop(p);
        p.closeModal();
    }
    for (let i = 0; i < 5; i++) step(); // let a delayed player finish
    if (loc.isChanged()) World.revertLoc(loc);
    World.changeLoc(loc, loc.type, loc.shape, loc.angle, 0); // forgets the previous run
    for (const p of [first, second]) {
        p.invClear(inv);
        place(p, [3222, 3222]);
    }
    for (const { player, tools, seed: value } of workers) {
        place(player, spots[player === first ? 0 : 1]);
        for (const tool of tools) player.invAdd(inv, obj(tool), 1);
        player.vars[VarPlayerType.getId('action_delay')] = 0;
        player.vars[VarPlayerType.getId('skill_anim')] = 0;
        seed(player, value);
    }

    started = tick;
    const ids = products.map(obj);
    const run: Run = { gains: new Map(workers.map(w => [w.player, []])), stages: [{ type: loc.type, at: 0 }] };
    for (let at = 1; at <= ticks; at++) {
        for (const { player, start = 1 } of workers) if (at === start) click(player, loc);
        during?.(at);
        step();
        for (const { player } of workers) {
            const got = ids.reduce((sum, id) => sum + player.invTotal(inv, id), 0);
            const before = keep ? run.gains.get(player)!.length : 0;
            for (let i = before; i < got; i++) run.gains.get(player)!.push(at);
            if (!keep) for (const id of ids) player.invDel(inv, id, 28);
        }
        if (loc.type !== run.stages.at(-1)!.type) run.stages.push({ type: loc.type, at });
    }
    return run;
}

const failures: string[] = [];
function check(name: string, run: () => void) {
    try {
        run();
        console.log(`ok   ${name}`);
    } catch (err) {
        failures.push(name);
        console.log(`FAIL ${name}: ${(err as Error).message}`);
    }
}

const gems = ['uncut_opal', 'uncut_jade', 'uncut_red_topaz', 'uncut_sapphire', 'uncut_emerald', 'uncut_ruby', 'uncut_diamond'];
const resources: { loc: string; products: string[]; slow: string; fast: string; ticks: number; rock: boolean }[] = [
    { loc: 'copperrock1', products: ['copper_ore'], slow: 'bronze_pickaxe', fast: 'rune_pickaxe', ticks: 200, rock: true },
    { loc: 'ironrock1', products: ['iron_ore'], slow: 'bronze_pickaxe', fast: 'rune_pickaxe', ticks: 200, rock: true },
    { loc: 'coalrock1', products: ['coal'], slow: 'bronze_pickaxe', fast: 'rune_pickaxe', ticks: 400, rock: true },
    { loc: 'runiterock1', products: ['runite_ore'], slow: 'bronze_pickaxe', fast: 'rune_pickaxe', ticks: 2000, rock: true },
    { loc: 'gemrock', products: gems, slow: 'bronze_pickaxe', fast: 'rune_pickaxe', ticks: 600, rock: true },
    { loc: 'tree', products: ['logs'], slow: 'bronze_axe', fast: 'rune_axe', ticks: 200, rock: false },
    { loc: 'oaktree', products: ['oak_logs'], slow: 'bronze_axe', fast: 'rune_axe', ticks: 1200, rock: false },
    { loc: 'yewtree', products: ['yew_logs'], slow: 'bronze_axe', fast: 'rune_axe', ticks: 6000, rock: false }
];

for (const { loc: name, products, slow, fast, ticks, rock } of resources) {
    check(`${name}: sharing changes nothing for either player until they have had all they would have had alone`, () => {
        const at = site(name);
        let shares = 0;
        for (let round = 0; round < 24; round++) {
            // equal and unequal tools, both processing orders, starting together or some ticks apart
            const a: Worker = { player: first, tools: [round & 1 ? fast : slow], seed: 100 + round, start: 1 + (round % 3) };
            const b: Worker = { player: second, tools: [round & 2 ? fast : slow], seed: 200 + round, start: 1 + (round % 5) };
            const shared = gather(at, products, [a, b], ticks);
            const emptied = shared.stages[1]?.at;
            assert(emptied, `round ${round}: never depleted`);

            // nobody slows down while it stands, whether or not they had their share
            for (const { player, tools, start } of [a, b]) {
                const every = pace(tools[0]);
                const at = [start!, ...rolls.get(player)!.filter(t => t <= emptied)];
                const gaps = at.slice(1).map((t, i) => t - at[i]);
                assert(gaps.length === 0 || gaps[0] === every - 1, `round ${round}: ${player.username} started with ${gaps[0]}`);
                assert(
                    gaps.slice(1).every(gap => gap === every),
                    `round ${round}: ${player.username} rolled every ${gaps.slice(1)} ticks instead of ${every}`
                );
                assert(emptied - at.at(-1)! <= every, `round ${round}: ${player.username} stopped at ${at.at(-1)}, before ${emptied}`);
            }

            const ends: number[] = [];
            for (const worker of [a, b]) {
                const alone = gather(at, products, [worker], ticks);
                const end = alone.stages[1]?.at;
                assert(end, `round ${round}: never depleted alone`);
                if (worker === b && b.start! >= ends[0]) continue; // it was gone before they got there
                const expected = alone.gains.get(worker.player)!.filter(t => t <= end);
                if (rock) assert.equal(expected.length, 1, 'a rock gives one ore alone');
                assert.deepEqual(
                    shared.gains.get(worker.player)!.filter(t => t <= end),
                    expected,
                    `round ${round}: ${worker.player.username} gathered at other ticks than alone`
                );
                ends.push(end);
                shares += expected.length;
            }
            assert(emptied >= Math.max(...ends), `round ${round}: depleted at ${emptied}, before both were done (${ends})`);
        }
        assert(shares >= 40, 'both players got something in nearly every round');
    });
}

for (const { loc: name, products, slow, fast, ticks } of resources) {
    check(`${name}: for as long as it stands, both players gather exactly as if they had it to themselves`, () => {
        // The same player with the same dice, alone on one that never runs out.
        const deplete = ScriptRunner.HANDLERS[ScriptOpcode.LOC_GATHER_DEPLETE];
        const endless = (worker: Worker, until: number) => {
            ScriptRunner.HANDLERS[ScriptOpcode.LOC_GATHER_DEPLETE] = (state: ScriptState) => {
                state.popInts(2);
                state.pushInt(0);
            };
            try {
                return gather(site(name), products, [worker], until).gains.get(worker.player)!;
            } finally {
                ScriptRunner.HANDLERS[ScriptOpcode.LOC_GATHER_DEPLETE] = deplete;
            }
        };
        const total = [0, 0];
        let extra = 0;
        for (let round = 0; round < 60; round++) {
            const workers: Worker[] = [
                { player: first, tools: [round & 1 ? fast : slow], seed: 2400 + round, start: 1 + (round % 3) },
                { player: second, tools: [round & 2 ? fast : slow], seed: 2600 + round, start: 1 + (round % 4) }
            ];
            const { gains, stages } = gather(site(name), products, workers, ticks);
            const emptied = stages[1].at;
            for (const [i, worker] of workers.entries()) {
                const got = gains.get(worker.player)!.filter(t => t < emptied);
                const expected = endless(worker, emptied).filter(t => t < emptied);
                assert.deepEqual(got, expected, `round ${round}: ${worker.player.username}, emptied at ${emptied}`);
                total[i] += got.length;
                extra += Math.max(0, got.length - 1);
            }
        }
        console.log(`     ${total[0]} and ${total[1]} gathered before it ran out`);
        assert(total[0] > 0 && total[1] > 0 && (extra > 0 || name === 'copperrock1' || name === 'ironrock1'), 'nothing to compare');
    });
}

check('a miner who already had their ore keeps mining at full speed while another is waiting for theirs', () => {
    // At level 99 a coal rock takes the fast miner far less time than the slow one.
    let extra = 0;
    for (let round = 0; round < 40; round++) {
        const { gains, stages } = gather(
            site('coalrock1'),
            ['coal'],
            [
                { player: first, tools: ['rune_pickaxe'], seed: 300 + round },
                { player: second, tools: ['bronze_pickaxe'], seed: 400 + round }
            ],
            400
        );
        const end = stages[1].at;
        const mined = [first, second].map(p => gains.get(p)!.filter(t => t <= end + 1).length);
        // gems aside, a won roll is always an ore, also when the other player empties the rock in the same moment
        assert.deepEqual(mined, [wins.get(first), wins.get(second)], `round ${round}`);
        assert(mined[1] >= 1, `round ${round}: the slow miner got nothing`);
        extra += mined[0] - 1;
    }
    assert(extra > 0, 'the fast miner never got a second ore');
});

check('the tree falls with the next logs once the player it was waiting for has left', () => {
    let tested = 0;
    for (let round = 0; round < 30; round++) {
        const left = 30;
        const { gains, stages } = gather(
            site('oaktree'),
            ['oak_logs'],
            [
                { player: first, tools: ['rune_axe'], seed: 500 + round },
                { player: second, tools: ['bronze_axe'], seed: 600 + round }
            ],
            400,
            at => at === left && stop(second)
        );
        const alone = gather(site('oaktree'), ['oak_logs'], [{ player: first, tools: ['rune_axe'], seed: 500 + round }], 400);
        const spent = alone.stages[1].at;
        const fell = stages[1].at;
        if (fell <= left) continue; // both were done before
        assert(gains.get(first)!.includes(fell), 'fell without giving logs');
        if (spent < left) {
            const kept = gains.get(first)!.filter(t => t > left + pace('bronze_axe') + LocGatherers.GRACE_TICKS && t < fell);
            assert.deepEqual(kept, [], `round ${round}: still up after more logs, fell at ${fell}`);
            tested++;
        }
    }
    assert(tested > 0, 'no round where the tree was waiting');
});

check('one player alone still empties a rock with one ore, and it comes back full', () => {
    const at = site('ironrock1');
    const { gains, stages } = gather(at, ['iron_ore'], [{ player: first, tools: ['bronze_pickaxe'], seed: 1 }], 60);
    assert.deepEqual(
        stages.map(s => s.type),
        [locId('ironrock1'), LocType.getId('rocks1'), locId('ironrock1')]
    );
    assert.equal(gains.get(first)!.length, 1);
    assert.equal(stages[2].at - stages[1].at, 18, 'respawn time'); // 20, scaled by player count, minus this tick
});

check('every stage of a limestone pile gives each miner one ore', () => {
    const piles = ['loc_4027', 'loc_4028', 'loc_4029', 'loc_4030'].map(locId);
    const { spots, loc: rock } = site('ironrock1');
    const type = LocType.get(piles[0]);
    const pile = new Loc(rock.level, rock.x, rock.z, type.width, type.length, EntityLifeCycle.RESPAWN, piles[0], rock.shape, rock.angle);
    W.gameMap.getZone(pile.x, pile.z, 0).addStaticLoc(pile);
    let previous = piles[0];
    const { gains, stages } = gather(
        { loc: pile, spots },
        ['limestone'],
        [
            { player: first, tools: ['rune_pickaxe'], seed: 7 },
            { player: second, tools: ['rune_pickaxe'], seed: 8 }
        ],
        80,
        () => {
            if (pile.type === previous || pile.type === piles[3]) return;
            previous = pile.type;
            for (const p of [first, second]) click(p, pile); // the pile changed, so everyone has to click it again
        }
    );
    pile.unlink();
    pile.isActive = false;
    assert.deepEqual(
        stages.slice(0, 4).map(s => s.type),
        piles,
        'stages'
    );
    for (const p of [first, second]) {
        for (let i = 0; i < 3; i++) {
            const ores = gains.get(p)!.filter(t => t > stages[i].at && t <= stages[i + 1].at + 1);
            assert(ores.length >= 1, `${p.username} got nothing from stage ${i}`);
        }
    }
});

check('a lone miner gets no ore from a limestone pile that went back to its first stage', () => {
    // Clicking again on every new stage, some rolls are won just as the stage times out. They never gave an ore.
    const piles = ['loc_4027', 'loc_4028', 'loc_4029', 'loc_4030'].map(locId);
    const { spots, loc: rock } = site('ironrock1');
    const type = LocType.get(piles[0]);
    const pile = new Loc(rock.level, rock.x, rock.z, type.width, type.length, EntityLifeCycle.RESPAWN, piles[0], rock.shape, rock.angle);
    W.gameMap.getZone(pile.x, pile.z, 0).addStaticLoc(pile);
    let lost = 0;
    for (let round = 0; round < 20; round++) {
        let previous = piles[0];
        const { gains, stages } = gather({ loc: pile, spots }, ['limestone'], [{ player: first, tools: ['bronze_pickaxe'], seed: 900 + round }], 60, () => {
            if (pile.type === previous) return;
            previous = pile.type;
            click(first, pile);
        });
        const mined = stages.filter((s, i) => i > 0 && piles.indexOf(s.type) === piles.indexOf(stages[i - 1].type) + 1);
        assert.deepEqual(
            gains.get(first),
            mined.map(s => s.at),
            `round ${round}`
        );
        lost += wins.get(first)! - mined.length;
    }
    pile.unlink();
    pile.isActive = false;
    assert(lost > 0, 'no roll was won while a stage timed out');
});

check('a miner who comes back to a rock is not robbed of it during their swing', () => {
    // Ways to be away from ticks 12 to 27, and one to click the rock and leave before the first roll.
    const breaks: { name: string; away: number; back: number; leave: (loc: Loc) => void; come: (loc: Loc) => void }[] = [
        { name: 'walked off', away: 12, back: 27, leave: () => stop(second), come: loc => click(second, loc) },
        { name: 'dialog', away: 12, back: 27, leave: () => second.openMainModal(Component.getId('bank_main')), come: () => second.closeModal() },
        { name: 'never rolled', away: 4, back: 160, leave: () => stop(second), come: loc => click(second, loc) }
    ];
    for (const { name, away, back, leave, come } of breaks) {
        const at = site('coalrock1');
        let tested = 0;
        for (let round = 0; round < 120; round++) {
            const during = (t: number) => {
                if (t === away) leave(at.loc);
                if (t === back) come(at.loc);
            };
            const a = { player: first, tools: ['bronze_pickaxe'], seed: 1000 + round, start: back - 5 };
            const b = { player: second, tools: ['bronze_pickaxe'], seed: 1200 + round };
            const shared = gather(at, ['coal'], [a, b], 400, during);
            const emptied = shared.stages[1].at;
            if (emptied <= back) continue; // had it before, or nobody was mining it
            const alone = gather(at, ['coal'], [b], 400, during);
            assert(emptied >= alone.stages[1].at, `${name}, round ${round}: emptied at ${emptied}, alone they had it at ${alone.stages[1].at}`);
            assert.equal(shared.gains.get(second)![0], alone.gains.get(second)![0], `${name}, round ${round}`);
            if (shared.gains.get(first)![0] < alone.stages[1].at) tested++;
        }
        assert(tested > 10, `${name}: only ${tested} rounds where the other miner was first`);
    }
});

check('a player who keeps being interrupted is not robbed of it either', () => {
    for (const { loc: name, products, slow, fast } of resources.filter(r => ['coalrock1', 'runiterock1', 'oaktree', 'yewtree'].includes(r.loc))) {
        const at = site(name);
        const full = at.loc.type;
        let robbed = 0;
        let waited = 0;
        for (let round = 0; round < 300; round++) {
            let state = round + 1;
            const pick = (n: number) => (state = Math.imul(state, 48271) & 0x7fffffff) % n;
            let working = true;
            let since = 1;
            let next = 3 + pick(12); // to break off the swing, or to start again
            let owed = false; // the second player is at it, and has not had their share
            let had = 0;
            const during = (t: number) => {
                const emptied = at.loc.type !== full;
                if (emptied && owed && wins.get(second) === had) robbed++;
                if (emptied) return (owed = false);
                if (t === next) {
                    if (working) stop(second);
                    else click(second, at.loc);
                    working = !working;
                    since = t;
                    next = t + (working ? 5 + pick(25) : 1 + pick(15));
                }
                const share = (player: Player) => (at.loc.gatherers as any).gatherers.get(player.hash64)?.spentAt === -1;
                owed = working && t > since && !second.delayed && share(second);
                had = wins.get(second)!;
                if (owed && !share(first)) waited++;
            };
            const workers = [
                { player: first, tools: [fast], seed: 1600 + round },
                { player: second, tools: [slow], seed: 2000 + round }
            ];
            gather(at, products, workers, 300, during);
        }
        assert(waited > 1000, `${name}: the first player was hardly ever done first (${waited})`);
        assert.equal(robbed, 0, `${name}: robbed in ${robbed} of 300 rounds`);
    }
});

check('filling up on a shared rock stops quietly, like it does alone', () => {
    for (const { loc: name, products } of resources.filter(r => ['ironrock1', 'coalrock1', 'gemrock'].includes(r.loc))) {
        const { loc } = site(name);
        const type = loc.type;
        let tested = 0;
        for (let round = 0; round < 10; round++) {
            gather(
                site(name),
                products,
                [
                    { player: first, tools: ['rune_pickaxe'], seed: 1400 + round },
                    { player: second, tools: ['bronze_pickaxe'], seed: 1500 + round }
                ],
                1
            );
            first.invAdd(inv, obj('bronze_bar'), 26);
            for (let i = 0; i < 100 && first.getInventory(inv)!.freeSlotCount > 0; i++) step();
            if (loc.type === type) tested++; // it waits for the other miner
            for (let i = 0; i < 5; i++) step();
            assert.equal(first.getInventory(inv)!.freeSlotCount, 0, `${name}: never filled up`);
            assert.equal(first.containsModalInterface(), false, `${name}: a dialog opened`);
        }
        assert(tested > 0, `${name}: the rock never stayed up`);
    }
});

check('a miner stops when Miner Magnus has enough coal, also on a shared rock', () => {
    const [x, z] = [2526, 3895]; // in Miscellania
    const loc = [...(W.gameMap.getZone(x, z, 0) as Zone).getAllLocsUnsafe()].find(loc => loc.type === locId('coalrock1') || loc.type === locId('coalrock2'))!;
    assert(loc, 'no coal rock');
    const spots: [number, number][] = [];
    const from = [first.x, first.z];
    for (first.x = loc.x - 1; first.x <= loc.x + loc.width; first.x++) {
        for (first.z = loc.z - 1; first.z <= loc.z + loc.length; first.z++) {
            if (!isMapBlocked(first.x, first.z, 0) && first.inOperableDistance(loc)) spots.push([first.x, first.z]);
        }
    }
    [first.x, first.z] = from;
    const approval = VarBitType.getId('misc_approval');
    const mined = PlayerStat.MINING;
    let stoodOn = 0;
    for (let round = 0; round < 24; round++) {
        for (const p of [first, second]) {
            p.vars[VarPlayerType.getId('misc_quest')] = 100;
            p.vars[VarPlayerType.getId('misc_last_update')] = Math.floor(Date.now() / 60_000);
        }
        first.setVarBit(approval, 126);
        second.setVarBit(approval, 40);
        let xp = first.stats[mined];
        const coal: number[] = [];
        const run = gather(
            { loc, spots },
            [],
            [
                { player: first, tools: ['rune_pickaxe'], seed: 9000 + round },
                { player: second, tools: ['bronze_pickaxe'], seed: 9100 + round }
            ],
            300,
            () => {
                if (first.stats[mined] > xp) coal.push(tick - started);
                xp = first.stats[mined];
            }
        );
        const emptied = run.stages[1]?.at;
        assert(emptied, `round ${round}: never depleted`);
        assert(coal.length <= 1, `round ${round}: went on mining, ${coal.length} coal`);
        if (coal.length === 1 && coal[0] < emptied - 5) stoodOn++;
    }
    assert(stoodOn > 0, 'the rock never stayed up for the other miner');
});

check('hacking through a shared jungle tree works for both players', () => {
    const tools = ['rune_axe', 'machette', 'thkaramjamapcomp'];
    const through = (at: Site, workers: Worker[]) => {
        const moved = new Map<Player, number>();
        const from = new Map(workers.map(w => [w.player, at.spots[w.player === first ? 0 : 1]]));
        gather(at, ['logs'], workers, 120, t => {
            for (const { player } of workers) {
                const [x, z] = from.get(player)!;
                if (t > 1 && !moved.has(player) && (player.x !== x || player.z !== z)) moved.set(player, t);
            }
        });
        return moved;
    };
    const passable = (at: Site) => [first, second].every(player => through(at, [{ player, tools, seed: 1 }]).size === 1);
    const at = [...findSites('kharazi_jungle_tree1')].find(passable);
    assert(at, 'no jungle tree with a way through from two sides');
    for (let round = 0; round < 80; round++) {
        const a = { player: first, tools, seed: 700 + round };
        const b = { player: second, tools, seed: 800 + round };
        const shared = through(at, [a, b]);
        assert.equal(shared.size, 2, `round ${round}: both got through`);
        assert.equal(shared.get(first), through(at, [a]).get(first), `round ${round}: first`);
        assert.equal(shared.get(second), through(at, [b]).get(second), `round ${round}: second`);
    }
});

check('a random event never takes the rock or tree away from someone else', () => {
    Environment.NODE_RANDOM_EVENTS = true;
    try {
        for (const { loc: name, tool, event } of [
            { loc: 'ironrock1', tool: 'bronze_pickaxe', event: locId('macro_ironrock1') },
            { loc: 'oaktree', tool: 'bronze_axe', event: locId('inviswall_no_blockrange') } // under the ent
        ]) {
            const at = site(name);
            const base = at.loc.type;
            const spawnEvent = (workers: Worker[]) => {
                gather(at, ['iron_ore'], workers, 2, t => {
                    if (t !== 2) return;
                    first.vars[VarPlayerType.getId('macro_event')] = 0;
                    first.afkEventReady = true;
                    forced.set(first, 1); // gas or ent
                    click(first, at.loc);
                });
                forced.clear();
            };
            const a = { player: first, tools: [tool], seed: 1 };
            const b = { player: second, tools: [tool], seed: 2 };
            spawnEvent([a, b]);
            assert(at.loc.isActive && at.loc.type === base, `${name}: taken away from the other player`);
            assert.equal(first.afkEventReady, false, 'the event was used');

            spawnEvent([a]);
            assert.equal(at.loc.type, event, `${name}: no event when alone`);
            for (let i = 0; i < 70; i++) step();
        }
    } finally {
        Environment.NODE_RANDOM_EVENTS = false;
        forced.clear();
    }
});

if (failures.length) {
    console.log(`${failures.length} failed`);
    process.exit(1);
}
console.log('shared-gathering ok');
process.exit(0);
