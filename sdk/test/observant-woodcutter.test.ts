import { expect, spyOn, test } from 'bun:test';
import { woodcutter } from '../../bots/_example/observant-woodcutter';
import { runScript } from '../runner';
import type { BotAction } from '../types';
import { FakeWorld, ground, item, loc, npc } from './utils/fake-world';

const TREE = loc('Tree', 1, ['Chop down']);
const FOOD = item('Shrimps', 0, 315, ['Eat']);
const AXE = item('Bronze axe', 1, 1351);
const THREAT = 32768 + 77;

/** The example at work in a made-up forest; `answers` stands in for whoever decides what to say. */
function start(answers: Parameters<typeof woodcutter>[0] = async () => null) {
    const world = new FakeWorld();
    world.tick({ nearbyLocs: [TREE], inventory: [FOOD, AXE] });
    const internal = world.sdk as any;
    internal.sendFindPath = async (x: number, z: number) => ({ success: true, reachedDestination: true, waypoints: [{ x, z, level: 0 }] });
    world.react = (action: BotAction) => {
        if (action.type === 'walkTo') queueMicrotask(() => world.player({ worldX: action.x, worldZ: action.z }));
        if (action.type === 'useInventoryItem') queueMicrotask(() => world.tick({ inventory: world.state.inventory.filter(({ name }) => name !== 'Shrimps'), player: { ...world.state.player!, hp: 7 } }));
        if (action.type === 'pickupItem') queueMicrotask(() => world.tick({ groundItems: [], inventory: [...world.state.inventory, item('Bones', 20, 526)] }));
    };
    const output = spyOn(console, 'log').mockImplementation(() => {});
    const clock = setInterval(() => world.tick(), 10);
    const running = runScript(woodcutter(answers), { connection: { bot: world.bot, sdk: world.sdk }, printState: false, timeout: 1000 }).finally(() => {
        clearInterval(clock);
        output.mockRestore();
    });
    const chop = (count: number) => world.tick({ inventory: [...world.state.inventory, item('Logs', 10 + count, 1511)] });
    return { world, running, chop, sent: () => world.sent.map(action => action.type) };
}

const soon = () => Bun.sleep(150);

test('chops on while the answer is being thought up, and says it', async () => {
    const answer = Promise.withResolvers<string>();
    const asked: string[] = [];
    const { world, running, chop, sent } = start(async ({ me, from, text, chat }) => {
        asked.push(`${me} < ${from}: ${text} (${chat.length})`);
        return answer.promise;
    });
    await soon();
    world.say('Bob', 'hallo tester, hoe gaat het?');
    chop(1);
    await soon();
    expect(asked).toEqual(['Tester < Bob: hallo tester, hoe gaat het? (1)']);
    expect(sent()).toEqual(['interactLoc', 'interactLoc']);
    answer.resolve('prima,\nen met jou?');
    await soon();
    expect(world.sent.at(-1)).toMatchObject({ type: 'say', message: 'prima, en met jou?' });
    await running;
});

test('picks up what appears, between two trees', async () => {
    const { world, running, chop, sent } = start();
    await soon();
    world.tick({ groundItems: [ground('Bones', 1)] });
    await soon();
    expect(sent()).toEqual(['interactLoc']);
    chop(1);
    await soon();
    expect(sent()).toEqual(['interactLoc', 'pickupItem', 'interactLoc']);
    await running;
});

test('leaves what is gone by the time he can pick it up', async () => {
    const { world, running, chop, sent } = start();
    await soon();
    world.tick({ groundItems: [ground('Bones', 1)] });
    await soon();
    world.tick({ groundItems: [] });
    chop(1);
    await soon();
    expect(sent()).toEqual(['interactLoc', 'interactLoc']);
    await running;
});

test('ends when he has no axe and sees none', async () => {
    const { world, running, chop } = start();
    await soon();
    world.tick({ inventory: [FOOD] });
    chop(1);
    chop(2);
    const { success, error } = await running;
    expect(success).toBeFalse();
    expect(error!.message).toBe('He has no axe.');
});

test('goes back for the axe he lost when he was chased away from it', async () => {
    const { world, running, chop, sent } = start();
    await soon();
    const axe = { ...ground('Bronze axe', 1), id: 1351 };
    world.react = action => {
        if (action.type === 'walkTo') queueMicrotask(() => world.tick({ player: { ...world.state.player!, worldX: action.x, worldZ: action.z }, groundItems: [axe] }));
        if (action.type === 'pickupItem') queueMicrotask(() => world.tick({ groundItems: [], inventory: [...world.state.inventory, AXE] }));
    };
    world.tick({ inventory: [FOOD], player: { ...world.state.player!, worldX: 3220 } });
    chop(1);
    await soon();
    expect(sent()).toEqual(['interactLoc', 'walkTo', 'pickupItem', 'interactLoc']);
    expect(world.sent[1]).toMatchObject({ x: 3200, z: 3200 });
    await running;
});

test('drops the logs when he can carry no more, and leaves them there', async () => {
    const { world, running, sent } = start();
    await soon();
    world.react = action => {
        if (action.type === 'dropItem') queueMicrotask(() => world.tick({ inventory: world.state.inventory.filter(({ slot }) => slot !== action.slot), groundItems: [ground('Logs', 0, { id: 1511 })] }));
    };
    world.tick({ inventory: Array.from({ length: 28 }, (_, slot) => (slot < 25 ? item('Bronze axe', slot, 1351) : item('Logs', slot, 1511))) });
    await soon();
    expect(sent()).toEqual(['interactLoc', 'dropItem', 'dropItem', 'dropItem', 'interactLoc']);
    await running;
});

test('eats and runs from a stronger attacker, then chops again', async () => {
    const { world, running, sent } = start();
    await soon();
    world.hit(6, { nearbyNpcs: [npc('Giant', 1, { combatLevel: 28, targetIndex: THREAT })] });
    await soon();
    expect(sent().slice(0, 3)).toEqual(['interactLoc', 'useInventoryItem', 'walkTo']);
    expect((world.sent[2] as { x: number }).x).toBeLessThan(3200);
    expect(sent().at(-1)).toBe('interactLoc');
    await running;
});

test('runs when he is attacked while he picks something up, then chops again', async () => {
    const { world, running, chop, sent } = start();
    await soon();
    const react = world.react;
    world.react = action => void (action.type !== 'pickupItem' && react(action));
    world.tick({ groundItems: [ground('Bones', 1)] });
    chop(1);
    await soon();
    expect(sent()).toEqual(['interactLoc', 'pickupItem']);
    world.hit(1, { nearbyNpcs: [npc('Giant', 1, { combatLevel: 28, targetIndex: THREAT })] });
    await soon();
    expect(sent()).toEqual(['interactLoc', 'pickupItem', 'walkTo', 'interactLoc']);
    await running;
});

test('walks back to where he died', async () => {
    const { world, running, sent } = start();
    await soon();
    world.player({ hp: 0, isDead: true, worldX: 3212, worldZ: 3209 });
    await soon();
    expect(sent()).toEqual(['interactLoc']);
    world.player({ hp: 10, isDead: false, lifeId: 2, worldX: 3222, worldZ: 3218 });
    await soon();
    expect(sent()).toEqual(['interactLoc', 'walkTo', 'interactLoc']);
    expect(world.sent[1]).toMatchObject({ x: 3212, z: 3209 });
    await running;
});
