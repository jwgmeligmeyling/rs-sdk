import { describe, expect, test } from 'bun:test';
import { createSense, EVENT_TYPES, isReady, mentions, type EventFilter, type EventType, type NervousEvent } from '../senses';
import type { BotWorldState } from '../types';
import { FakeWorld, ground, item, loc, npc, player } from './utils/fake-world';

/** Feed a sense with everything the world publishes from now on. */
function watch<T extends EventType>(world: FakeWorld, type: T, filter: EventFilter<T> = {} as EventFilter<T>) {
    const events: NervousEvent<T>[] = [];
    const usable = (state: BotWorldState | null) => (isReady(state) ? state : null);
    let last = usable(world.sdk.getState());
    const sense = createSense(type, filter, last);
    const look = (now: BotWorldState | null) => {
        events.push(...sense(now, last));
        last = now;
    };
    world.sdk.onStateUpdate(state => look(usable(state)));
    return { events, vanish: () => look(null) };
}

describe('senses', () => {
    test('nothing that was there at the start is an event', () => {
        const world = new FakeWorld();
        world.tick({
            nearbyNpcs: [npc('Goblin', 3)], nearbyPlayers: [player('Bob', 3)], groundItems: [ground('Bones', 1)], nearbyLocs: [loc('Tree', 1, ['Chop down'])],
            inventory: Array.from({ length: 28 }, (_, slot) => item('Logs', slot, 1511)),
            gameMessages: [{ type: 2, text: 'hi Tester', sender: 'Bob', tick: 1, fromSelf: false }],
            dialog: { isOpen: true, options: [], isWaiting: false, text: 'Hello' }
        });
        const watched = EVENT_TYPES.map(type => ({ type, ...watch(world, type) }));
        world.tick();
        world.tick();
        for (const { type, events } of watched) expect({ type, events }).toEqual({ type, events: [] });
    });

    test('nor is what there is to see right after a reconnect, apart from the reconnect itself', () => {
        const world = new FakeWorld();
        const watched = EVENT_TYPES.filter(type => type !== 'reconnected').map(type => ({ type, ...watch(world, type) }));
        const back = watch(world, 'reconnected');
        world.tick({ inGame: false, player: null });
        world.tick({ inGame: false, player: null });
        expect(watched.find(({ type }) => type === 'disconnected')!.events).toHaveLength(1);
        world.tick({ inGame: true, player: { ...new FakeWorld().state.player!, hp: 3, worldX: 3000 }, nearbyNpcs: [npc('Goblin', 3)], groundItems: [ground('Bones', 1)] });
        world.tick();
        expect(back.events).toMatchObject([{ type: 'reconnected', tick: 103 }]);
        expect(watched.flatMap(({ events }) => events).map(event => event.type)).toEqual(['disconnected']);
    });

    test('nor is the first state of all, when there was none yet', () => {
        const world = new FakeWorld();
        const state = world.state;
        const senses = EVENT_TYPES.map(type => createSense(type, {}, null));
        const busy = { ...state, nearbyNpcs: [npc('Goblin', 3)], gameMessages: [{ type: 2, text: 'hi Tester', sender: 'Bob', tick: 1, fromSelf: false }] };
        expect(senses.flatMap(sense => [...sense(busy, null), ...sense({ ...busy, tick: 200 }, busy)]).map(event => event.type)).toEqual(['idle']);
    });

    test('chat: from others, once, with colour codes gone', () => {
        const world = new FakeWorld();
        const { events } = watch(world, 'chat');
        world.say('Bob', '@red@hey there');
        world.say('Tester', 'my own words', 2, true);
        world.say('', 'You get some logs.', 0);
        world.say('Bob', 'wishes to trade with you.', 4);
        world.tick();
        expect(events).toMatchObject([{ type: 'chat', from: 'Bob', text: 'hey there', private: false, mentionsMe: false, summary: 'Bob says: "hey there"' }]);
    });

    test('chat knows when it is about you: your name, or a private message', () => {
        const world = new FakeWorld({ name: 'Max Tester7' });
        const { events } = watch(world, 'chat', { mentionsMe: true });
        world.say('Bob', 'nice axe');
        world.say('Bob', 'nice axe max_tester7!');
        world.say('Bob', 'follow me', 3);
        expect(events.map(({ text, private: whisper }) => [text, whisper])).toEqual([['nice axe max_tester7!', false], ['follow me', true]]);
        expect(events[1]!.summary).toBe('Bob whispers: "follow me"');
    });

    test('mentions', () => {
        expect(mentions('hey Zezima, come', 'zezima')).toBeTrue();
        expect(mentions('hey zezima', 'Zezima99')).toBeTrue();
        expect(mentions('hey max tester', 'Max_Tester')).toBeTrue();
        expect(mentions('hey maxtester', 'Max Tester')).toBeTrue();
        expect(mentions('zezimas brother', 'Zezima')).toBeFalse();
        expect(mentions('a goat', 'A1')).toBeFalse();
        expect(mentions('hello', '')).toBeFalse();
    });

    test('chat filters: sender, text, public or private', () => {
        const world = new FakeWorld();
        const bob = watch(world, 'chat', { from: 'bob' });
        const trees = watch(world, 'chat', { matching: /tree/i });
        const publicly = watch(world, 'chat', { private: false });
        const odd = watch(world, 'chat', { where: chat => chat.text.length > 10 });
        world.say('Bob', 'a tree');
        world.say('Alice', 'hello', 3);
        world.say('Alice', 'no trees around here');
        expect(bob.events.map(chat => chat.text)).toEqual(['a tree']);
        expect(trees.events.map(chat => chat.text)).toEqual(['a tree', 'no trees around here']);
        expect(publicly.events.map(chat => chat.text)).toEqual(['a tree', 'no trees around here']);
        expect(odd.events.map(chat => chat.text)).toEqual(['no trees around here']);
    });

    test('game messages and trade requests are told apart from chat', () => {
        const world = new FakeWorld();
        const messages = watch(world, 'message', { matching: 'reach' });
        const trades = watch(world, 'tradeRequest', { from: /bob/i });
        world.say('', "I can't reach that!", 0);
        world.say('', 'You get some logs.', 0);
        world.say('Bob', 'wishes to trade with you.', 4);
        world.say('Alice', 'wishes to trade with you.', 4);
        expect(messages.events.map(message => message.text)).toEqual(["I can't reach that!"]);
        expect(trades.events).toMatchObject([{ from: 'Bob' }]);
    });

    test('npcs, players and items appear and go', () => {
        const world = new FakeWorld();
        const types = ['npcAppeared', 'npcGone', 'playerAppeared', 'playerGone', 'itemAppeared', 'itemGone'] as const;
        const seen = types.map(type => watch(world, type).events);
        const summaries = () => seen.map(events => events.map(event => event.summary));
        world.tick({ nearbyNpcs: [npc('Goblin', 3)], nearbyPlayers: [player('Bob', 1)], groundItems: [ground('Bones', 2)] });
        world.tick();
        expect(summaries()).toEqual([['Goblin (level 2) appeared 3 tiles away'], [], ['Bob (level 10) appeared 1 tile away'], [], ['Bones x1 appeared on the ground 2 tiles away'], []]);
        world.tick({ nearbyNpcs: [], nearbyPlayers: [], groundItems: [] });
        expect(summaries().filter((_, index) => index % 2 === 1)).toEqual([['Goblin (level 2) is gone'], ['Bob (level 10) is gone'], ['Bones is no longer on the ground']]);
    });

    test('something appears when it passes the filter, not when it comes into view', () => {
        const world = new FakeWorld();
        const near = watch(world, 'npcAppeared', { matching: /goblin/i, within: 5 });
        const left = watch(world, 'npcGone', { matching: /goblin/i, within: 5 });
        world.tick({ nearbyNpcs: [npc('Goblin', 12), npc('Man', 1, { index: 2 })] });
        expect(near.events).toHaveLength(0);
        world.tick({ nearbyNpcs: [npc('Goblin', 5), npc('Man', 1, { index: 2 })] });
        expect(near.events).toMatchObject([{ npc: { name: 'Goblin', distance: 5 } }]);
        world.tick({ nearbyNpcs: [npc('Goblin', 6), npc('Man', 1, { index: 2 })] });
        expect(left.events).toHaveLength(1);
    });

    test('a second item of the same kind on the same tile is noticed', () => {
        const world = new FakeWorld();
        world.tick({ groundItems: [ground('Bones', 2)] });
        const { events } = watch(world, 'itemAppeared');
        const gone = watch(world, 'itemGone');
        world.tick({ groundItems: [ground('Bones', 2), ground('Bones', 2)] });
        expect(events).toHaveLength(1);
        world.tick({ groundItems: [ground('Bones', 2)] });
        expect(gone.events).toHaveLength(1);
    });

    test('hurt and attacked: how much, and by whom', () => {
        const world = new FakeWorld();
        const hurt = watch(world, 'hurt');
        const attacked = watch(world, 'attacked');
        const goblin = npc('Goblin', 1, { targetIndex: 32768 + 77 });
        // 32768 + 5 is Bob's slot: that one is after Bob, not after us.
        world.tick({ nearbyPlayers: [player('Bob', 2)], nearbyNpcs: [npc('Rat', 1, { index: 9, targetIndex: 32768 + 5 }), goblin] });
        expect(attacked.events).toHaveLength(0);
        world.hit(0);
        expect(hurt.events).toHaveLength(0);
        expect(attacked.events).toMatchObject([{ by: { name: 'Goblin' }, summary: 'Goblin (level 2) attacks you' }]);
        world.hit(3);
        world.tick();
        expect(hurt.events).toMatchObject([{ damage: 3, hp: 7, maxHp: 10, by: { name: 'Goblin' }, summary: 'You took 3 damage from Goblin (7/10 hitpoints left)' }]);
        expect(attacked.events).toHaveLength(1);
        for (let i = 0; i < 20; i++) world.tick();
        world.hit(1);
        expect(attacked.events).toHaveLength(2);
    });

    test('a player who fights you attacks you, an NPC who talks to you does not', () => {
        const world = new FakeWorld();
        const { events } = watch(world, 'attacked');
        world.tick({
            nearbyNpcs: [npc('Banker', 1, { targetIndex: 32768 + 77, options: ['Talk-to'] })],
            nearbyPlayers: [player('Pker', 1, { combatTargetType: 'player', combatTargetIndex: 77, inCombat: true })]
        });
        world.hit(2);
        expect(events).toMatchObject([{ by: { kind: 'player', name: 'Pker' } }]);
    });

    test('a boosted level that drains does not hurt, eating during a blow does not hide it', () => {
        const world = new FakeWorld({ hp: 13, maxHp: 10 });
        const { events } = watch(world, 'hurt');
        world.player({ hp: 12 });
        world.player({ hp: 11 });
        expect(events).toHaveLength(0);
        world.player({ hp: 6 });
        world.hit(4, { player: { ...world.state.player!, hp: 5 } }); // healed 3
        for (let i = 0; i < 5; i++) world.tick();
        expect(events.map(({ damage }) => damage)).toEqual([4, 1, 3]);
    });

    test('a blow whose hitpoints go one tick later hurts once', () => {
        const world = new FakeWorld();
        const hurt = watch(world, 'hurt');
        const low = watch(world, 'lowHealth');
        const strike = (blow: number) => world.hit(blow, { player: { ...world.state.player! } });
        strike(6);
        world.player({ hp: 4 });
        world.tick();
        strike(1);
        strike(2); // the next one lands before the first shows
        world.player({ hp: 1 });
        expect(hurt.events.map(({ damage, hp }) => [damage, hp])).toEqual([[6, 4], [3, 1]]);
        expect(low.events.map(({ hp }) => hp)).toEqual([4, 1]);
    });

    test('lowHealth comes with every hit below the mark, but not with death', () => {
        const world = new FakeWorld();
        const half = watch(world, 'lowHealth');
        const third = watch(world, 'lowHealth', { below: 0.3 });
        world.hit(5);
        expect(half.events).toHaveLength(0);
        world.hit(1);
        world.tick();
        world.hit(2);
        world.player({ hp: 3 });
        expect(half.events.map(({ hp }) => hp)).toEqual([4, 2]);
        expect(third.events.map(({ hp }) => hp)).toEqual([2]);
        world.hit(5, { player: { ...world.state.player!, hp: 0, isDead: true } });
        expect(half.events).toHaveLength(2);
    });

    test('death and respawn, also when both fall between two states', () => {
        const world = new FakeWorld();
        const death = watch(world, 'death');
        const respawn = watch(world, 'respawn');
        world.player({ hp: 0, isDead: true });
        world.tick();
        expect(death.events).toMatchObject([{ x: 3200, z: 3200, level: 0, summary: 'You died at (3200, 3200)' }]);
        expect(respawn.events).toHaveLength(0);
        world.player({ hp: 10, isDead: false, lifeId: 2, worldX: 3222, worldZ: 3218 });
        expect(respawn.events).toMatchObject([{ x: 3222, z: 3218 }]);
        world.player({ worldX: 3300 });
        world.player({ lifeId: 3, worldX: 3222 });
        expect(death.events).toMatchObject([{}, { x: 3300 }]);
        expect(respawn.events).toHaveLength(2);
    });

    test('experience and levels', () => {
        const world = new FakeWorld();
        const [hitpoints] = world.state.skills;
        const xp = watch(world, 'xp', { skill: 'woodcutting' });
        const other = watch(world, 'xp', { skill: 'mining' });
        const level = watch(world, 'levelUp');
        world.tick({ skills: [hitpoints!, { name: 'Woodcutting', level: 2, baseLevel: 2, experience: 100 }] });
        expect(xp.events).toMatchObject([{ skill: 'Woodcutting', gained: 100, total: 100 }]);
        expect(other.events).toHaveLength(0);
        expect(level.events).toMatchObject([{ skill: 'Woodcutting', level: 2, summary: 'Your Woodcutting level is now 2' }]);
    });

    test('inventory', () => {
        const world = new FakeWorld();
        const changed = watch(world, 'inventoryChanged', { matching: /logs/i });
        const full = watch(world, 'inventoryFull');
        const logs = Array.from({ length: 28 }, (_, slot) => item('Logs', slot, 1511));
        world.tick({ inventory: [item('Bronze axe', 0, 1351)] });
        expect(changed.events).toHaveLength(0);
        world.tick({ inventory: [item('Bronze axe', 0, 1351), item('Logs', 1, 1511)] });
        expect(changed.events).toMatchObject([{ gained: [{ name: 'Logs', count: 1 }], lost: [], freeSlots: 26, summary: 'Inventory: gained Logs x1' }]);
        world.tick({ inventory: logs });
        world.tick({ inventory: [...logs] });
        expect(full.events).toHaveLength(1);
    });

    test('dialogs and fights', () => {
        const world = new FakeWorld();
        const dialogs = watch(world, 'dialogOpened', { matching: 'lamp' });
        const fights = watch(world, 'combatStarted');
        world.tick({ dialog: { isOpen: true, options: [{ index: 1, text: 'Rub the lamp' }], isWaiting: false } });
        world.tick();
        expect(dialogs.events).toMatchObject([{ summary: 'A dialog opened: "Rub the lamp"' }]);
        world.tick({ nearbyNpcs: [npc('Goblin', 1), npc('Rat', 1, { index: 2 })], player: { ...world.state.player!, combat: { inCombat: true, targetType: 'npc', targetIndex: 1, lastDamageTick: -1 } } });
        world.tick();
        world.player({ combat: { inCombat: false, targetType: 'none', targetIndex: -1, lastDamageTick: -1 } });
        world.player({ combat: { inCombat: true, targetType: 'npc', targetIndex: 1, lastDamageTick: -1 } });
        world.player({ combat: { inCombat: true, targetType: 'npc', targetIndex: 2, lastDamageTick: -1 } });
        expect(fights.events.map(({ target }) => target.name)).toEqual(['Goblin', 'Rat']);
    });

    test('idle: once, after doing nothing for a while', () => {
        const world = new FakeWorld();
        const { events } = watch(world, 'idle', { ticks: 3 });
        world.player({ worldX: 3201 });
        world.tick();
        world.tick();
        expect(events).toHaveLength(0);
        for (let i = 0; i < 5; i++) world.tick();
        expect(events).toMatchObject([{ ticks: 3 }]);
        world.player({ animId: 875 });
        world.player({ animId: -1 });
        for (let i = 0; i < 5; i++) world.tick();
        expect(events).toHaveLength(2);
    });
});
