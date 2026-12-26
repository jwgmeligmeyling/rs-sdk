import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { BotExecutions, executeCode, type ExecuteCodeResult, type ExecuteOptions } from '../../mcp/execute-code';
import type { BotConnection } from '../../mcp/api/index';
import { ConsoleCapture, formatLogLine } from '../../mcp/console-capture';
import { NervousSystem } from '../nervous-system';
import { FakeWorld, item, loc, npc } from './utils/fake-world';

/** A connection as BotManager makes it, to a made-up game. */
function agent() {
    const world = new FakeWorld();
    const connection: BotConnection = {
        sdk: world.sdk, bot: world.bot, username: 'tester', connected: true, lastShownMessageTick: -1,
        nerves: new NervousSystem(world.bot, world.sdk, { log: (level, args) => connection.handlerLogs?.push(formatLogLine(level, args)) }),
        lastShownEvent: 0, handlerLogs: new ConsoleCapture()
    };
    const manager = { get: () => connection, connect: async () => connection };
    const executions = new BotExecutions();
    const call = async (code: string, options: ExecuteOptions = {}, timeout = 500, signal?: AbortSignal) => {
        const { content, structuredContent } = await executeCode(manager, 'tester', code, timeout, signal, executions, { world: 'none', ...options });
        return { ...(structuredContent as unknown as ExecuteCodeResult), text: content[0]!.text };
    };
    open.push(connection.nerves!);
    return { world, connection, call };
}

const open: NervousSystem[] = [];
afterEach(() => { for (const nerves of open.splice(0)) nerves.dispose(); });

describe('events in the results of execute_code', () => {
    test('what happened during and between the calls is told once', async () => {
        const { world, call } = agent();
        const calling = call('await sdk.waitForTicks(1); return "done"');
        await Bun.sleep(5);
        world.say('Bob', 'nice weather');
        const first = await calling;
        expect(first).toMatchObject({ ok: true, result: 'done', events: [{ type: 'chat', summary: 'Bob says: "nice weather"', mentionsMe: false }] });
        expect(first.text).toContain('── Noticed since your last call ──\n[tick 101] Bob says: "nice weather"');

        world.say('Bob', 'tester, are you there?');
        world.hit(2);
        world.hit(3);
        world.player({ hp: 0, isDead: true });
        const second = await call('return 1');
        expect(second.events.map(({ type, mentionsMe }) => [type, mentionsMe])).toEqual([['chat', true], ['hurt', false], ['hurt', false], ['hurt', false], ['death', false]]);
        expect(second.text).toContain([
            '[tick 102] Bob says: "tester, are you there?" (to you)',
            '[tick 103-105] You took 10 damage in 3 blows (0/10 hitpoints left)',
            '[tick 105] You died at (3200, 3200)'
        ].join('\n'));

        const third = await call('return 1');
        expect(third.events).toEqual([]);
        expect(third.text).not.toContain('Noticed');
    });

    test('a call that fails tells them too', async () => {
        const { world, call } = agent();
        world.say('Bob', 'hi');
        expect(await call('throw new Error("oops")')).toMatchObject({ ok: false, error: { kind: 'exception', message: 'oops' }, events: [{ type: 'chat' }] });
    });

    test('a call that is cancelled leaves them to the next one, since nobody reads its result', async () => {
        const { world, connection, call } = agent();
        connection.nerves!.on('chat', chat => console.log('heard', chat.text), { name: 'listen', persist: true });
        world.say('Bob', 'hi');
        const client = new AbortController();
        const calling = call('await sdk.waitForTicks(50);', {}, 500, client.signal);
        await Bun.sleep(5);
        world.say('Bob', 'tester, you there?');
        client.abort();
        expect(await calling).toMatchObject({ ok: false, error: { kind: 'cancelled' } });
        const next = await call('return "walked"', { wakeOn: ['mention'], world: 'brief' });
        expect(next).toMatchObject({ error: { kind: 'interrupted' }, logs: ['heard hi'], events: [{ type: 'chat' }, { type: 'chat', mentionsMe: true }], world: { messages: { chat: [{ text: 'hi' }, { text: 'tester, you there?' }] } } });
        expect(await call('return 1')).toMatchObject({ ok: true, logs: [], events: [] });
    });

    test('credentials in chat are not repeated', async () => {
        const { world, call } = agent();
        world.say('Bob', 'https://example.com/bot?bot=x&password=hunter2secret');
        const { text, events } = await call('return 1');
        expect(text + JSON.stringify(events)).not.toContain('hunter2secret');
    });
});

describe('handlers in execute_code', () => {
    test('go with the call that registered them', async () => {
        const { world, connection, call } = agent();
        const calling = call(`
            nerves.on('chat', { mentionsMe: true }, async (chat) => { console.log('heard', chat.text); await sdk.sendSay(args.reply); });
            await sdk.waitForTicks(2);
        `, { args: { reply: 'here' } });
        await Bun.sleep(5);
        world.say('Bob', 'tester?');
        world.tick();
        expect(await calling).toMatchObject({ ok: true, logs: ['heard tester?'] });
        expect(connection.nerves!.handlers()).toEqual([]);
        world.say('Bob', 'tester?');
        await Bun.sleep(5);
        expect(world.sent.map(action => action.type)).toEqual(['say']);
    });

    test('persist when asked to, with the bot and sdk of their call and their logs in the next result', async () => {
        const { world, connection, call } = agent();
        world.tick({ inventory: [item('Shrimps', 0, 315, ['Eat'])] });
        await call(`nerves.on('hurt', async ({ damage }) => {
            console.log('ouch', damage);
            await sdk.sendWalk(3210, 3200);
        }, { name: 'dodge', persist: true });`);
        expect(connection.nerves!.handlers()).toMatchObject([{ name: 'dodge', persist: true }]);
        world.hit(2);
        await Bun.sleep(5);
        expect(world.sent).toMatchObject([{ type: 'walkTo', x: 3210 }]);
        const next = await call('console.log("next"); await sdk.waitForTicks(1); nerves.off("dodge");');
        expect(next.logs[0]).toBe('ouch 2');
        expect(next.text).toContain('── Logged by your handlers since your last call ──\nouch 2');
        world.hit(1);
        await Bun.sleep(5);
        expect(world.sent).toHaveLength(2);
        expect((await call('return 1')).logs).toEqual(['ouch 1']);
    }, 5000);

    test('interrupt the code of a later call', async () => {
        const { world, call } = agent();
        world.tick({ nearbyLocs: [loc('Tree', 1, ['Chop down'])] });
        await call(`nerves.on('attacked', ({ by }) => sdk.sendWalk(3190, 3200), { name: 'flee', mode: 'interrupt', persist: true });`);
        const chopping = call('return (await bot.chopTree()).reason;');
        await Bun.sleep(5);
        world.hit(1, { nearbyNpcs: [npc('Goblin', 1, { targetIndex: 32768 + 77 })] });
        expect(await chopping).toMatchObject({ ok: true, result: 'interrupted' });
        expect(world.sent.map(action => action.type)).toEqual(['interactLoc', 'walkTo']);
    });

    test('do not hold up later calls when an interrupt gets in between a reflex and the code that waits for it', async () => {
        const { world, call } = agent();
        world.tick({ nearbyLocs: [loc('Tree', 1, ['Chop down'])], inventory: [item('Shrimps', 0, 315, ['Eat'])] });
        await call(`
            nerves.on('hurt', () => bot.eatFood(), { name: 'eat', persist: true });
            nerves.on('chat', () => sdk.sendWalk(3190, 3200), { name: 'flee', mode: 'interrupt', persist: true });
        `);
        const chopping = call('await nerves.loop(() => bot.chopTree());', {}, 40);
        await Bun.sleep(5);
        world.hit(1);
        world.tick({ inventory: [...world.state.inventory, item('Logs', 1, 1511)] });
        await Bun.sleep(5);
        world.say('Bob', 'run!');
        expect(await chopping).toMatchObject({ error: { kind: 'timeout' } });
        expect(world.sent.map(action => action.type)).toEqual(['interactLoc', 'useInventoryItem', 'walkTo', 'interactLoc']);
        expect(await call('return (await sdk.sendWalk(1, 1)).success')).toMatchObject({ ok: true, result: true });
    });

    test('a call that nobody awaits does not take the server down when an interrupt or the end cuts it off', async () => {
        const { world, call } = agent();
        const loose: unknown[] = [];
        const onLoose = (error: unknown) => loose.push(error);
        process.on('unhandledRejection', onLoose);
        const calling = call(`
            nerves.on('hurt', () => {}, { mode: 'interrupt' });
            await nerves.step(async ({ interruptedBy }) => {
                void sdk.waitForTicks(50);
                if (!interruptedBy) await sdk.waitForTicks(50);
            });
        `);
        await Bun.sleep(5);
        world.hit(1);
        expect(await calling).toMatchObject({ ok: true });
        await Bun.sleep(5);
        process.off('unhandledRejection', onLoose);
        expect(loose).toEqual([]);
    });
});

describe('wake_on', () => {
    test('ends the call when the event happens', async () => {
        const { world, connection, call } = agent();
        const calling = call('await sdk.waitForTicks(50);', { wakeOn: ['mention', 'death'] });
        await Bun.sleep(5);
        world.say('Bob', 'nobody in particular');
        await Bun.sleep(5);
        world.say('Bob', 'you there?', 3);
        const result = await calling;
        expect(result).toMatchObject({ ok: false, error: { kind: 'interrupted', message: 'Woken up: Bob whispers: "you there?"', activeActions: ['sdk.waitForTicks'] }, events: [{}, { mentionsMe: true }] });
        expect(result.text).toContain('── Ended early ──');
        expect(connection.nerves!.handlers()).toEqual([]);
    });

    test('or at once, when it happened since the last call', async () => {
        const { world, call } = agent();
        world.player({ hp: 0, isDead: true });
        expect(await call('await sdk.sendWalk(1, 1); return "walked"', { wakeOn: ['death'] })).toMatchObject({ error: { kind: 'interrupted' } });
        expect(world.sent).toEqual([]);
        expect(await call('return "done"', { wakeOn: ['death'] })).toMatchObject({ ok: true, result: 'done' });
    });

    test('refuses events that do not exist', async () => {
        const { call } = agent();
        expect(await call('return 1', { wakeOn: ['died'] })).toMatchObject({ ok: false, error: { kind: 'invalid_input' }, events: [] });
    });
});

test('the console of the process is left alone', () => {
    const output = spyOn(console, 'error').mockImplementation(() => {});
    const { connection, world } = agent();
    connection.nerves!.on('chat', () => { throw new Error('oops'); });
    world.say('Bob', 'hi');
    expect(output).not.toHaveBeenCalled();
    output.mockRestore();
});
