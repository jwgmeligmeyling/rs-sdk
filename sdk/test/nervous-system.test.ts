import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { BotActions } from '../actions';
import { BotSDK } from '../index';
import { InterruptedError, NervousSystem, type HandlerOptions } from '../nervous-system';
import { runScript, type RunOptions, type ScriptContext } from '../runner';
import type { BotAction } from '../types';
import { FakeWorld, item, loc, npc, player } from './utils/fake-world';

const TREE = loc('Tree', 1, ['Chop down']);
const FOOD = item('Shrimps', 5, 315, ['Eat']);
const logs = (count: number) => Array.from({ length: count }, (_, slot) => item('Logs', slot + 10, 1511));

/** A world with a tree and food: chopping takes until `world.chop()`, eating works at once. */
function forest() {
    const world = new FakeWorld();
    world.tick({ nearbyLocs: [TREE], inventory: [FOOD] });
    let cut = 0;
    const chop = () => world.tick({ inventory: [...world.state.inventory.filter(({ name }) => name !== 'Logs'), ...logs(++cut)] });
    world.react = action => {
        if (action.type === 'useInventoryItem') queueMicrotask(() => world.tick({ skills: [{ name: 'Hitpoints', level: 11 + cut, baseLevel: 11, experience: 1154 }], inventory: world.state.inventory.filter(({ name }) => name !== 'Shrimps') }));
    };
    const nerves = new NervousSystem(world.bot, world.sdk);
    const done: string[] = [];
    return { world, nerves, chop, done, bot: nerves.bot, sdk: nerves.sdk, sent: () => world.sent.map(describeAction) };
}

const describeAction = (action: BotAction) => (action.type === 'say' ? `say ${action.message}` : action.type === 'interactLoc' ? 'chop' : action.type === 'useInventoryItem' ? 'eat' : action.type === 'walkTo' ? `walk ${action.x}` : action.type);
const soon = (ms = 5) => Bun.sleep(ms);
/** Something to wait for that has nothing to do with the game, like a language model. */
const gate = <T = void>() => Promise.withResolvers<T>();
const interrupt: HandlerOptions = { mode: 'interrupt' };

let quiet: ReturnType<typeof spyOn<Console, 'error'>> | null = null;
const muted = () => (quiet = spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => {
    quiet?.mockRestore();
    quiet = null;
});

describe('without handlers', () => {
    test('actions behave as they always did, and are sent at once', async () => {
        const { bot, sdk, chop, sent, world } = forest();
        const chopping = bot.chopTree();
        await soon();
        expect(sent()).toEqual(['chop']);
        chop();
        expect(await chopping).toMatchObject({ success: true, logs: { name: 'Logs' } });
        void sdk.sendWalk(3210, 3200);
        expect(sent()).toEqual(['chop', 'walk 3210']);
        expect(sdk.getInventory()).toEqual(world.sdk.getInventory());
        expect(bot.getEquipment()).toEqual([]);
        expect(bot.findEquippedItem(/sword/)).toBeNull();
        expect(sdk).toBeInstanceOf(BotSDK);
        expect(bot).toBeInstanceOf(BotActions);
    });

    test('actions of the script may overlap, and errors reach it', async () => {
        const { sdk, sent } = forest();
        await Promise.all([sdk.sendWalk(1, 1), sdk.sendWalk(2, 2)]);
        expect(sent()).toEqual(['walk 1', 'walk 2']);
        expect(sdk.waitForCondition(() => false, 5)).rejects.toThrow('timed out');
    });
});

describe('reflexes', () => {
    test('chatting and thinking do not hold up the script', async () => {
        const { nerves, world, bot, sdk, chop, sent, done } = forest();
        const thinking = gate<string>();
        nerves.on('chat', { mentionsMe: true }, async (chat, { sdk }) => {
            const answer = await thinking.promise;
            await sdk.say(answer);
            done.push(chat.from);
        });
        const chopping = bot.chopTree();
        world.say('Bob', 'nice axe, tester');
        await soon();
        chop();
        await chopping;
        await sdk.sendWalk(3210, 3200);
        thinking.resolve('thanks');
        await soon();
        expect(done).toEqual(['Bob']);
        expect(sent()).toEqual(['chop', 'walk 3210', 'say thanks']);
    });

    test('an action waits for that of the script, and the script waits for the reflex', async () => {
        const { nerves, world, bot, sdk, chop, sent, done } = forest();
        nerves.on('hurt', async () => {
            done.push('noticed');
            const { success } = await bot.eatFood();
            await sdk.waitForTicks(1);
            done.push(`ate ${success}`);
        });
        const script = (async () => {
            const chopped = await bot.chopTree();
            done.push(`chopped ${chopped.success}`);
            await sdk.sendWalk(3210, 3200);
        })();
        await soon();
        world.hit(4);
        await soon();
        expect(done).toEqual(['noticed']);
        expect(sent()).toEqual(['chop']);
        chop();
        await soon();
        expect(sent()).toEqual(['chop', 'eat']);
        expect(done).toEqual(['noticed']);
        world.tick();
        await script;
        expect(done).toEqual(['noticed', 'ate true', 'chopped true']);
        expect(sent()).toEqual(['chop', 'eat', 'walk 3210']);
    });

    test('takeTurn waits for the turn, so that the handler can look again', async () => {
        const { nerves, world, bot, sdk, chop, sent, done } = forest();
        nerves.on('hurt', async () => {
            await nerves.takeTurn();
            if (sdk.getState()!.player!.hp < 10) await bot.eatFood();
            else done.push('fine again');
        });
        const chopping = bot.chopTree().then(() => done.push('chopped'));
        await soon();
        world.hit(4);
        await soon();
        expect(done).toEqual([]);
        world.state = { ...world.state, player: { ...world.state.player!, hp: 10 } };
        chop();
        await chopping;
        expect(done).toEqual(['fine again', 'chopped']);
        expect(sent()).toEqual(['chop']);
    });

    test('a script that only waits does not stop a reflex from acting', async () => {
        const { nerves, world, bot, sdk, sent, done } = forest();
        const eaten = gate();
        nerves.on('hurt', async () => {
            await bot.eatFood();
            await eaten.promise;
            done.push('ate');
        });
        const waiting = sdk.waitForCondition(state => state.tick >= 104).then(() => done.push('waited'));
        world.hit(4);
        await soon();
        expect(sent()).toEqual(['eat']);
        world.tick();
        world.tick();
        await soon();
        expect(done).toEqual([]); // the wait is over, but the reflex is not
        eaten.resolve();
        await waiting;
        expect(done).toEqual(['ate', 'waited']);
    });

    test('an action that the handler does not await is still part of it', async () => {
        const { nerves, world, bot, sdk, sent } = forest();
        nerves.on('hurt', () => void bot.chopTree());
        world.hit(1);
        await soon();
        const walking = sdk.sendWalk(3210, 3200);
        await soon();
        expect(sent()).toEqual(['chop']);
        world.tick({ nearbyLocs: [] });
        await walking;
        expect(sent()).toEqual(['chop', 'walk 3210']);
    });

    test('a callback inside an action belongs to that action', async () => {
        const { nerves, world, bot, sdk, sent } = forest();
        nerves.on('hurt', () => bot.eatFood());
        let checks = 0;
        const serving = bot.serveTrades({
            until: () => {
                if (checks++ === 0) world.hit(1);
                void sdk.sendWalk(3210, 3200);
                return true;
            }
        });
        expect(await serving).toMatchObject({ success: true, reason: 'until' });
        await soon();
        expect(sent()).toEqual(['walk 3210', 'eat']);
    });
});

describe('interrupts', () => {
    test('outside of a loop the action fails as interrupted when the handler is done, and the script goes on', async () => {
        const { nerves, world, bot, sdk, sent, done } = forest();
        const recovering = gate();
        nerves.on('death', async death => {
            done.push(death.summary);
            await sdk.sendWalk(3222, 3218);
            await recovering.promise;
            done.push('recovered');
        }, interrupt);
        const script = (async () => {
            const chopped = await bot.chopTree();
            done.push(`${chopped.success} ${chopped.reason} ${chopped.message}`);
            await sdk.sendWalk(3210, 3200);
        })();
        await soon();
        world.player({ hp: 0, isDead: true });
        await soon();
        world.tick({ inventory: [FOOD, ...logs(1)] }); // what the old action was waiting for is nobody's business any more
        await soon();
        expect(sent()).toEqual(['chop', 'walk 3222']);
        recovering.resolve();
        await script;
        expect(done).toEqual(['You died at (3200, 3200)', 'recovered', 'false interrupted Interrupted by death: You died at (3200, 3200)']);
        expect(sent()).toEqual(['chop', 'walk 3222', 'walk 3210']);
    });

    test('interrupted actions still have everything their result promises', async () => {
        const { nerves, world, bot, sdk } = forest();
        world.react = () => {};
        nerves.on('hurt', () => {}, interrupt);
        const eating = bot.eatFood();
        const sending = sdk.sendWait(5);
        world.tick({ dialog: { isOpen: true, options: [{ index: 1, text: 'Click here to continue' }], isWaiting: false } });
        const dismissing = bot.dismissBlockingUI();
        world.hit(1);
        expect(await eating).toEqual({ success: false, reason: 'interrupted', message: 'Interrupted by hurt: You took 1 damage (9/10 hitpoints left)', hpGained: 0 });
        expect(await dismissing).toBeUndefined();
        expect(await sending).toMatchObject({ success: false, reason: 'interrupted' });
    });

    test('a wait is not cut off, but returns after the handler', async () => {
        const { nerves, world, sdk, done } = forest();
        const busy = gate();
        nerves.on('hurt', async () => {
            await busy.promise;
            done.push('handled');
        }, interrupt);
        const waiting = sdk.waitForTicks(2).then(state => done.push(`waited until ${state.tick}`));
        world.hit(1);
        await soon();
        world.tick();
        world.tick();
        await soon();
        expect(done).toEqual([]);
        busy.resolve();
        await waiting;
        expect(done).toEqual(['handled', 'waited until 103']);
    });

    test('an action that the script starts meanwhile waits for the handler', async () => {
        const { nerves, world, sdk, sent } = forest();
        const busy = gate();
        nerves.on('hurt', () => busy.promise, interrupt);
        world.hit(1);
        const walking = sdk.sendWalk(3210, 3200);
        await soon();
        expect(sent()).toEqual([]);
        busy.resolve();
        expect(await walking).toMatchObject({ success: true });
    });

    test('an action that was cut off leaves the event loop alone', async () => {
        const { nerves, world, bot } = forest();
        nerves.on('hurt', () => {}, interrupt);
        world.tick({ nearbyNpcs: [npc('Goblin', 1)] });
        const attacking = bot.attack(/goblin/i, 3000);
        await soon();
        world.hit(1);
        const start = Date.now();
        expect(await attacking).toMatchObject({ success: false, reason: 'interrupted' });
        await soon();
        expect(Date.now() - start).toBeLessThan(1000);
    });
});

describe('loop and step', () => {
    test('an interrupt makes the body of a loop start over', async () => {
        const { nerves, world, bot, chop, done } = forest();
        nerves.on('attacked', async ({ by }) => {
            done.push(`fled from ${by.name}`);
        }, interrupt);
        let passes = 0;
        const looping = nerves.loop(async ({ interruptedBy, signal }) => {
            passes++;
            done.push(`pass ${passes}${interruptedBy ? ` after ${interruptedBy.type}` : ''}`);
            try {
                await bot.chopTree();
                done.push('chopped');
            } catch (error) {
                if (error instanceof InterruptedError) done.push(`cut off by ${error.event.type}, ${signal.aborted}`);
                throw error;
            } finally {
                done.push('tidied up');
            }
        }, { until: () => passes === 3 });
        await soon();
        world.hit(1, { nearbyNpcs: [npc('Goblin', 1, { targetIndex: 32768 + 77 })] });
        await soon();
        chop();
        await soon();
        chop();
        await looping;
        expect(done).toEqual(['pass 1', 'fled from Goblin', 'cut off by attacked, true', 'tidied up', 'pass 2 after attacked', 'chopped', 'tidied up', 'pass 3', 'chopped', 'tidied up']);
    });

    test('the body has tidied up before it starts over, however deep it was', async () => {
        const { nerves, world, bot, chop, done } = forest();
        nerves.on('hurt', () => {}, interrupt);
        const chopFrom = async (depth: number): Promise<unknown> => {
            const result = await (depth > 0 ? chopFrom(depth - 1) : bot.chopTree());
            return result;
        };
        const stepping = nerves.step(async ({ interruptedBy }) => {
            done.push(interruptedBy ? 'again' : 'start');
            try {
                await chopFrom(10);
            } finally {
                done.push('tidied up');
            }
        });
        await soon();
        world.hit(1);
        await soon();
        chop();
        await stepping;
        expect(done).toEqual(['start', 'tidied up', 'again', 'tidied up']);
    });

    test('a loop does not start over when its goal was reached meanwhile', async () => {
        const { nerves, world, bot } = forest();
        let recovered = false;
        nerves.on('hurt', async () => {
            await soon(20);
            recovered = true;
        }, interrupt);
        let passes = 0;
        const looping = nerves.loop(() => { passes++; return bot.chopTree(); }, { until: () => recovered });
        await soon();
        world.hit(1);
        await looping;
        expect(passes).toBe(1);
    });

    test('a body that waits for something else starts over too, and its leftovers do nothing', async () => {
        const { nerves, world, sdk, sent } = forest();
        const answers = [gate(), gate()];
        const signals: AbortSignal[] = [];
        nerves.on('hurt', () => {}, interrupt);
        const stepping = nerves.step(async ({ signal }) => {
            const attempt = signals.push(signal);
            await answers[attempt - 1]!.promise;
            await sdk.sendWalk(attempt, 0);
            return attempt;
        });
        world.hit(1);
        await soon();
        expect(signals.map(signal => signal.aborted)).toEqual([true, false]);
        answers[0]!.resolve();
        await soon();
        expect(sent()).toEqual([]);
        answers[1]!.resolve();
        expect(await stepping).toBe(2);
        expect(sent()).toEqual(['walk 2']);
    });

    test('of nested steps only the innermost starts over', async () => {
        const { nerves, world, bot, sdk, chop, done } = forest();
        nerves.on('hurt', () => {}, interrupt);
        const stepping = nerves.step(async () => {
            await nerves.step(async () => {
                await sdk.sendWalk(3210, 3200);
                done.push('walked');
            });
            await nerves.step(async () => {
                done.push('chopping');
                await bot.chopTree();
            });
            await sdk.waitForTicks(1);
            done.push('waited');
        });
        await soon();
        world.hit(1);
        await soon();
        chop();
        await soon();
        world.tick();
        await stepping;
        expect(done).toEqual(['walked', 'chopping', 'chopping', 'waited']);
    });

    test('nor does the outer one when more happens before the innermost can start over', async () => {
        const { nerves, world, sdk, done } = forest();
        const [fighting, dying] = [gate(), gate()];
        nerves.on('attacked', () => { done.push('attacked'); return fighting.promise; }, interrupt);
        nerves.on('death', () => { done.push('died'); return dying.promise; }, { mode: 'interrupt', priority: 20 });
        const stepping = nerves.step(async () => {
            done.push('outer');
            await nerves.step(async ({ interruptedBy }) => {
                done.push('inner');
                if (!interruptedBy) await sdk.waitForTicks(50);
            });
        });
        await soon();
        world.hit(1, { nearbyNpcs: [npc('Goblin', 1, { targetIndex: 32768 + 77 })] });
        await soon();
        world.player({ hp: 0, isDead: true });
        await soon();
        dying.resolve();
        fighting.resolve();
        await stepping;
        expect(done).toEqual(['outer', 'inner', 'attacked', 'died', 'inner']);
    });

    test('nor when a loop inside it is only waiting for the world to change', async () => {
        const { nerves, world, done } = forest();
        nerves.on('hurt', () => void done.push('hurt'), interrupt);
        let passes = 0;
        const stepping = nerves.step(async () => {
            done.push('outer');
            await nerves.loop(() => void done.push(`pass ${++passes}`), { until: () => passes === 2 });
        });
        await soon();
        world.hit(1);
        await stepping;
        expect(done).toEqual(['outer', 'pass 1', 'hurt', 'pass 2']);
    });

    test('an abandoned body that never gives up does not starve the others', async () => {
        const { nerves, world, sdk, bot } = forest();
        let attempts = 0;
        nerves.on('hurt', () => {}, interrupt);
        const stepping = nerves.step(async ({ interruptedBy }) => {
            while (!interruptedBy) {
                attempts++;
                await sdk.waitForTicks(1).catch(() => {});
                await bot.chopTree().catch(() => {});
                await nerves.step(() => sdk.waitForTicks(1)).catch(() => {});
            }
            return 'done';
        });
        await soon();
        world.hit(1);
        expect(await stepping).toBe('done');
        await soon();
        expect(attempts).toBeLessThan(200);
    });

    test('errors of the body end the loop', async () => {
        const { nerves } = forest();
        expect(nerves.loop(() => { throw new Error('no axe'); })).rejects.toThrow('no axe');
    });

    test('a loop that achieves nothing waits for the world to change', async () => {
        const { nerves, world } = forest();
        let passes = 0;
        const looping = nerves.loop(() => { passes++; }, { until: () => passes >= 3 });
        await soon(20);
        expect(passes).toBe(1);
        world.tick();
        await soon();
        expect(passes).toBe(2);
        world.tick();
        await looping;
        expect(passes).toBe(3);
    });
});

describe('priorities', () => {
    /** Two handlers that take a while, on chat ("first" and "second"). */
    function rivals(first: HandlerOptions, second: HandlerOptions) {
        const place = forest();
        const { nerves, sdk, done } = place;
        const gates = { first: gate(), second: gate() };
        for (const [name, options] of [['first', first], ['second', second]] as const) {
            nerves.on('chat', { matching: name }, async () => {
                done.push(`${name} starts`);
                const { success, reason } = await sdk.sendWalk(name === 'first' ? 1 : 2, 0);
                await gates[name].promise;
                const again = await sdk.sendWait(1);
                done.push(`${name} ends ${success ? 'undisturbed' : reason} ${again.success}`);
            }, { name, ...options });
        }
        return { ...place, gates };
    }

    test('an interrupt of the same or a lower priority waits for its turn', async () => {
        for (const priority of [10, 5]) {
            const { world, gates, done, sent } = rivals(interrupt, { mode: 'interrupt', priority });
            world.say('Bob', 'first');
            await soon();
            world.say('Bob', 'second');
            await soon();
            expect(done).toEqual(['first starts']);
            gates.first.resolve();
            gates.second.resolve();
            await soon();
            expect(done).toEqual(['first starts', 'first ends undisturbed true', 'second starts', 'second ends undisturbed true']);
            expect(sent()).toEqual(['walk 1', 'wait', 'walk 2', 'wait']);
        }
    });

    test('a higher one interrupts the handler, which goes on afterwards, and then the script', async () => {
        const { world, bot, nerves, sdk, done } = forest();
        const fighting = gate();
        nerves.on('attacked', async () => {
            const eaten = await bot.chopTree();
            done.push(`fight ${eaten.reason}`);
            const walked = await sdk.sendWalk(1, 0);
            done.push(`still fighting ${walked.success}`);
        }, interrupt);
        nerves.on('death', async () => {
            done.push('dead');
            await fighting.promise;
            done.push('alive');
        }, { mode: 'interrupt', priority: 20 });
        const script = nerves.step(async () => {
            done.push('working');
            await sdk.waitForTicks(8);
        });
        await soon();
        world.hit(1, { nearbyNpcs: [npc('Goblin', 1, { targetIndex: 32768 + 77 })] });
        await soon();
        world.player({ hp: 0, isDead: true });
        await soon();
        expect(done).toEqual(['working', 'dead']);
        fighting.resolve();
        await soon();
        expect(done).toEqual(['working', 'dead', 'alive', 'fight interrupted', 'still fighting true', 'working']);
        for (let i = 0; i < 8; i++) world.tick();
        await script;
    });

    test('when things happen at once the most important goes first', async () => {
        const { nerves, world, done } = forest();
        nerves.on('hurt', () => void done.push('hurt'), interrupt);
        nerves.on('lowHealth', () => void done.push('low'), { mode: 'interrupt', priority: 11 });
        nerves.on('hurt', () => void done.push('reflex'));
        world.hit(8);
        await soon();
        expect(done).toEqual(['reflex', 'low', 'hurt'].toSorted((a, b) => done.indexOf(a) - done.indexOf(b)));
        expect(done.indexOf('low')).toBeLessThan(done.indexOf('hurt'));
    });

    test('an interrupt cuts off the script even when a more important reflex goes first', async () => {
        const { nerves, world, bot, sdk, sent } = forest();
        nerves.on('hurt', () => sdk.sendWalk(1, 0), interrupt);
        nerves.on('lowHealth', () => bot.eatFood(), { priority: 20 });
        const chopping = bot.chopTree();
        await soon();
        world.hit(8);
        expect(await chopping).toMatchObject({ reason: 'interrupted' });
        expect(sent()).toEqual(['chop', 'eat', 'walk 1']);
    });

    test('a more important reflex runs between two actions of a handler', async () => {
        const { nerves, world, bot, sdk, chop, sent } = forest();
        nerves.on('chat', async () => {
            await bot.chopTree();
            await sdk.sendWalk(1, 0);
        }, interrupt);
        nerves.on('hurt', () => bot.eatFood(), { priority: 20 });
        world.say('Bob', 'chop that');
        await soon();
        world.hit(1);
        await soon();
        expect(sent()).toEqual(['chop']);
        chop();
        await soon();
        expect(sent()).toEqual(['chop', 'eat', 'walk 1']);
    });
});

describe('while others wait for their turn', () => {
    /** Somebody chops, a reflex that is hurt has the character, and the script is waiting to go on. */
    async function eating(script: (place: ReturnType<typeof forest>) => Promise<unknown>) {
        const place = forest();
        const { nerves, world, bot, chop, done } = place;
        world.react = () => {};
        nerves.on('hurt', async () => {
            const { reason } = await bot.eatFood();
            done.push(`eating ${reason}`);
        });
        const running = script(place);
        await soon();
        world.hit(1);
        chop();
        await soon();
        expect(place.sent()).toEqual(['chop', 'eat']);
        return { ...place, running };
    }

    test('an interrupt comes in between, and a loop goes on after it', async () => {
        let passes = 0;
        const { nerves, world, sdk, chop, sent, done, running } = await eating(({ nerves, bot }) => nerves.loop(() => { passes++; return bot.chopTree(); }, { until: () => passes === 2 }));
        nerves.on('chat', async () => { await sdk.sendWalk(3222, 3218); done.push('walked'); }, interrupt);
        world.say('Bob', 'run!');
        await soon();
        expect(done).toEqual(['walked', 'eating interrupted']);
        expect(sent()).toEqual(['chop', 'eat', 'walk 3222', 'chop']);
        chop();
        await running;
    });

    test('so it does in a script that only acts', async () => {
        const { nerves, world, sdk, sent, running } = await eating(async ({ bot, sdk }) => {
            await bot.chopTree();
            await sdk.sendWalk(3210, 3200);
        });
        nerves.on('chat', () => sdk.sendWalk(3222, 3218), interrupt);
        world.say('Bob', 'run!');
        await running;
        expect(sent()).toEqual(['chop', 'eat', 'walk 3222', 'walk 3210']);
    });

    test('a handler that no longer wants its turn does not get it at the end', async () => {
        const { nerves, world, bot, sdk, chop, sent, done } = forest();
        nerves.on('hurt', async () => {
            await Promise.race([nerves.takeTurn(), soon()]);
            done.push('gave up');
        });
        const chopping = bot.chopTree();
        await soon();
        world.hit(1);
        await soon(15);
        expect(done).toEqual(['gave up']);
        chop();
        await chopping;
        await sdk.sendWalk(3210, 3200);
        expect(sent()).toEqual(['chop', 'walk 3210']);
    });
});

describe('which events a handler gets', () => {
    test('never two at once: chat one by one', async () => {
        const { nerves, world, done } = forest();
        const thinking = gate();
        let atWork = 0;
        nerves.on('chat', async chat => {
            expect(++atWork).toBe(1);
            await thinking.promise;
            done.push(chat.text);
            atWork--;
        });
        for (const text of ['one', 'two', 'three']) world.say('Bob', text);
        thinking.resolve();
        await soon();
        expect(done).toEqual(['one', 'two', 'three']);
    });

    test('of blows only the last counts while the handler is busy, but it can see them all', async () => {
        const { nerves, world } = forest();
        const eating = gate();
        const calls: number[][] = [];
        nerves.on('hurt', async (hurt, { events }) => {
            expect(events.at(-1)).toBe(hurt);
            calls.push(events.map(({ damage }) => damage));
            await eating.promise;
        });
        for (const damage of [1, 2, 3, 1]) world.hit(damage);
        eating.resolve();
        await soon();
        expect(calls).toEqual([[1], [2, 3, 1]]);
    });

    test('debounce waits for quiet, cooldown keeps it, once is once', async () => {
        const { nerves, world } = forest();
        const calls: string[] = [];
        nerves.on('chat', (chat, { events }) => void calls.push(`debounced ${events.map(({ text }) => text)}`), { debounce: 20 });
        nerves.on('chat', chat => void calls.push(`cooled ${chat.text}`), { cooldown: 200 });
        nerves.on('chat', chat => void calls.push(`once ${chat.text}`), { once: true });
        world.say('Bob', 'a');
        await soon();
        world.say('Bob', 'b');
        expect(calls).toEqual(['cooled a', 'once a']);
        await soon(220);
        expect(calls.slice(2)).toEqual(['debounced a,b']);
        world.say('Bob', 'c');
        expect(calls.slice(3)).toEqual(['cooled c']);
        nerves.dispose();
        await soon(30);
        expect(calls).toHaveLength(4);
    });

    test('unregistering, by function and by name, and replacing', async () => {
        const { nerves, world, done } = forest();
        const off = nerves.on('chat', () => void done.push('a'));
        nerves.on('chat', () => void done.push('b'), { name: 'talk' });
        nerves.on('chat', () => void done.push('c'), { name: 'talk', mode: 'interrupt' });
        expect(nerves.handlers()).toEqual([{ name: 'chat', event: 'chat', mode: 'reflex', priority: 1, persist: false }, { name: 'talk', event: 'chat', mode: 'interrupt', priority: 10, persist: false }]);
        world.say('Bob', 'x');
        await soon();
        expect(done).toEqual(['a', 'c']);
        off();
        expect(nerves.off('talk')).toBeTrue();
        expect(nerves.off('talk')).toBeFalse();
        world.say('Bob', 'y');
        await soon();
        expect(done).toHaveLength(2);
    });

    test('mistakes in registering are pointed out', () => {
        const { nerves } = forest();
        expect(() => nerves.on('chat', () => {}, { priority: 0 })).toThrow('above 0');
        expect(() => nerves.on('chat', () => {}, { persist: true })).toThrow('needs a name');
        expect(() => nerves.on('chat', { mentionsMe: true } as never, undefined as never)).toThrow('needs a function');
        expect(() => nerves.on('chat', () => {}, { mode: 'Interrupt' as never })).toThrow("'reflex' or 'interrupt'");
        expect(() => nerves.on('died' as never, () => {})).toThrow('There is no event "died"');
        expect(() => nerves.on('chat', { mode: 'interrupt' } as never, () => {})).toThrow('come after the handler');
        expect(nerves.handlers()).toEqual([]);
    });

    test('losing the connection and getting it back', async () => {
        const { nerves, world, done } = forest();
        for (const type of ['disconnected', 'reconnected', 'npcAppeared'] as const) nerves.on(type, () => void done.push(type));
        world.connection('reconnecting');
        world.connection('reconnecting');
        world.connection('connected');
        expect(done).toEqual(['disconnected']);
        world.tick({ nearbyNpcs: [npc('Goblin', 1)] });
        expect(done).toEqual(['disconnected', 'reconnected']);
    });
});

describe('when handlers go wrong', () => {
    test('their errors are reported and hurt nobody', async () => {
        const { nerves, world, bot, chop } = forest();
        const errors = muted();
        nerves.on('chat', () => { throw new Error('sync'); }, { name: 'one' });
        nerves.on('chat', async () => { throw new Error('async'); }, interrupt);
        nerves.on('chat', { where: () => { throw new Error('filter'); } }, () => {});
        nerves.on('chat', () => void bot.pickupItem(undefined as never), { name: 'unawaited' });
        const chopping = nerves.step(() => bot.chopTree());
        await soon();
        world.say('Bob', 'hi');
        await soon(10);
        chop();
        await soon();
        expect(await chopping).toMatchObject({ success: true });
        const reported = errors.mock.calls.map(([label, message]) => `${label} ${message}`);
        expect(reported).toContain('[nerves] The reflex "one" on chat failed: sync');
        expect(reported).toContain('[nerves] The interrupt "chat" on chat failed: async');
        expect(reported).toContain('[nerves] The reflex "chat" on chat failed: filter');
        expect(reported.some(line => line.includes('"unawaited"'))).toBeTrue();
        world.say('Bob', 'hi again');
        await soon();
        expect(errors.mock.calls.length).toBe(8);
    });

    test('one that fails keeps the character until its last action is over', async () => {
        const { nerves, world, bot, sdk, chop, sent } = forest();
        const errors = muted();
        nerves.on('hurt', () => {
            void bot.chopTree();
            throw new Error('oops');
        }, interrupt);
        world.hit(1);
        const walking = sdk.sendWalk(3210, 3200);
        await soon();
        expect(sent()).toEqual(['chop']);
        chop();
        await walking;
        expect(sent()).toEqual(['chop', 'walk 3210']);
        expect(errors.mock.calls).toEqual([['[nerves] The interrupt "hurt" on hurt failed:', 'oops']]);
    });

    test('one that takes too long is given up, and can do nothing afterwards', async () => {
        const { nerves, world, sdk, sent } = forest();
        const errors = muted();
        const late = gate();
        let refused: unknown;
        nerves.on('hurt', async (_, { signal }) => {
            await late.promise;
            expect(signal.aborted).toBeTrue();
            await sdk.sendWalk(1, 0).catch(error => (refused = error));
        }, { mode: 'interrupt', timeout: 20 });
        world.hit(1);
        const started = Date.now();
        await sdk.sendWalk(2, 0);
        expect(Date.now() - started).toBeGreaterThanOrEqual(15);
        late.resolve();
        await soon();
        expect(sent()).toEqual(['walk 2']);
        expect(refused).toBeInstanceOf(Error);
        expect(errors.mock.calls[0]!.join(' ')).toContain('took longer than 20ms');
    });

    test('waiting for a turn does not count as time taken', async () => {
        const { nerves, world, bot, chop, sent } = forest();
        const errors = muted();
        nerves.on('hurt', () => bot.eatFood(), { timeout: 30 });
        const chopping = bot.chopTree();
        await soon();
        world.hit(1);
        await soon(60);
        chop();
        await chopping;
        await soon();
        expect(sent()).toEqual(['chop', 'eat']);
        expect(errors).not.toHaveBeenCalled();
    });

    test('what a finished handler left running counts as the script', async () => {
        const { nerves, world, sdk, sent } = forest();
        const later = gate();
        nerves.on('hurt', () => void later.promise.then(() => sdk.sendWalk(1, 0)), interrupt);
        world.hit(1);
        await soon();
        later.resolve();
        await soon();
        await sdk.sendWalk(2, 0);
        expect(sent()).toEqual(['walk 1', 'walk 2']);
    });
});

describe('in a script', () => {
    const listeners = (world: FakeWorld) => { const internal = world.sdk as any; return [internal.stateListeners.size, internal.connectionListeners.size, internal.pendingActions.size]; };
    const run = async (world: FakeWorld, script: (ctx: ScriptContext) => Promise<unknown>, options: RunOptions = {}) => {
        const output = spyOn(console, 'log').mockImplementation(() => {});
        try {
            return await runScript(script, { connection: { bot: world.bot, sdk: world.sdk }, printState: false, ...options });
        } finally {
            output.mockRestore();
        }
    };

    test('handlers are there for as long as the script runs, and nothing stays behind', async () => {
        const { world, nerves, chop, done } = forest();
        nerves.dispose();
        const idle = listeners(world);
        const running = run(world, async ({ bot, nerves }) => {
            nerves.on('chat', { mentionsMe: true }, async (chat, { sdk }) => { await sdk.say(`hello ${chat.from}`); });
            nerves.on('chat', () => void done.push('late'), { debounce: 10 });
            await bot.chopTree();
            return nerves.getNewEvents().map(event => event.summary);
        });
        await soon();
        world.say('Bob', 'tester!');
        await soon();
        chop();
        expect(await running).toMatchObject({ success: true, result: ['Bob says: "tester!"'] });
        world.say('Bob', 'tester!');
        await soon(20);
        expect(world.sent.map(describeAction)).toEqual(['chop', 'say hello Bob']);
        expect(done).toEqual([]);
        expect(listeners(world)).toEqual(idle);
    });

    test('what a handler registers between two scripts goes with the next one', async () => {
        const { nerves, world } = forest();
        nerves.on('chat', () => void nerves.on('hurt', () => {}), { name: 'lasting', persist: true });
        world.say('Bob', 'hi');
        await soon();
        expect(nerves.handlers().map(({ event }) => event)).toEqual(['chat', 'hurt']);
        await nerves.run(async () => {});
        expect(nerves.handlers().map(({ event }) => event)).toEqual(['chat']);
    });

    test('its timeout ends handlers too', async () => {
        const { world, nerves } = forest();
        nerves.dispose();
        const idle = listeners(world);
        let handlerSignal: AbortSignal | undefined;
        const running = run(world, async ({ bot, sdk, nerves }) => {
            nerves.on('hurt', async (_, { signal }) => {
                handlerSignal = signal;
                await sdk.waitForTicks(100);
            }, interrupt);
            await nerves.loop(() => bot.chopTree());
        }, { timeout: 40 });
        await soon();
        world.hit(1);
        const { success, error } = await running;
        expect(success).toBeFalse();
        expect(error!.message).toBe('Script timeout after 40ms');
        expect(handlerSignal!.aborted).toBeTrue();
        await soon();
        expect(listeners(world)).toEqual(idle);
    });

    test('a handler can end it', async () => {
        const { world } = forest();
        const running = run(world, async ({ bot, nerves }) => {
            nerves.on('death', () => nerves.stop('died'));
            await nerves.loop(() => bot.chopTree());
        });
        await soon();
        world.player({ hp: 0, isDead: true });
        expect((await running).error!.message).toBe('died');
    });

    test('a call that nobody awaits does not blow up when it is cut off', async () => {
        const { world, nerves, sdk } = forest();
        const loose: unknown[] = [];
        const onLoose = (error: unknown) => loose.push(error);
        process.on('unhandledRejection', onLoose);
        nerves.on('hurt', () => {}, interrupt);
        let passes = 0;
        const stepping = nerves.step(async () => {
            void sdk.waitForTicks(50);
            if (++passes === 1) await sdk.waitForTicks(50);
        });
        await soon();
        world.hit(1);
        await stepping;
        await soon(10);
        process.off('unhandledRejection', onLoose);
        expect(loose).toEqual([]);
    });
});

test('remembers what is worth telling', () => {
    const { nerves, world } = forest();
    world.tick({ nearbyPlayers: [player('Bob', 2)] });
    world.say('Bob', 'hi');
    world.hit(2);
    expect(nerves.getNewEvents().map(event => event.type)).toEqual(['chat', 'hurt']);
    expect(nerves.getNewEvents()).toEqual([]);
    world.say('Bob', 'you there?');
    expect(nerves.getNewEvents()).toMatchObject([{ type: 'chat', text: 'you there?' }]);
    expect(nerves.getEvents()).toHaveLength(3);
    expect(nerves.getEvents({ limit: 1 })).toHaveLength(1);
});
