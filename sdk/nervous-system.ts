/**
 * Lets a script keep doing what it is doing and still notice what happens
 * around it: chat, something appearing, being attacked, dying.
 *
 * Without it a script is one long async function, blind until the action it
 * awaits is over. The nervous system watches every world state (sdk/senses.ts)
 * and runs handlers in one of two ways:
 *
 * - A `reflex` is peripheral. It runs next to the script and leaves the action
 *   that is going on alone. Reading, thinking and chatting need nothing from
 *   the script. As soon as the handler does something with the character, it
 *   waits for the script's current action to end, and then the script's next
 *   action waits until the handler is done.
 * - An `interrupt` is central. The current action is cut off, the handler has
 *   the character to itself, and then the script goes on.
 *
 * How a script goes on after an interrupt:
 *
 * - In `nerves.loop(body)` or `nerves.step(body)` the body starts over. It gets
 *   an InterruptedError at the `await` it was in, so `finally` still runs.
 * - Anywhere else the action that was cut off fails the way actions always do:
 *   it returns `{ success: false, reason: 'interrupted' }` once the handler is
 *   done, and the script takes its next step. Mere waits (`sdk.waitFor*`) are
 *   not cut off. They go on, and return after the handler is done.
 *
 * There is one character, so there is one stack of those who have a hold on it:
 * the script at the bottom and on top of it the handlers that took over, each
 * with a higher priority than the one below. Only the top may act; everybody
 * else waits. A handler of equal or lower priority waits for its turn, and a
 * handler never runs twice at the same time.
 *
 * `nerves.bot` and `nerves.sdk` are the ordinary BotActions and BotSDK, except
 * that they know this etiquette. runScript and execute_code hand these out.
 */

import type { BotActions } from './actions';
import type { BotSDK } from './index';
import type { BotWorldState, ConnectionState } from './types';
import { abortable, excuse, executionContext, executionWait, throwIfExecutionAborted, type ExecutionContext } from './execution-context';
import { createSense, isReady, type EventFilter, type EventType, type NervousEvent, type Sense } from './senses';

export { EVENT_TYPES, mentions } from './senses';
export type { EventFilter, EventType, NervousEvent, NervousEvents } from './senses';

/** What the body of a loop or step gets at its `await` when an interrupt makes it start over. */
export class InterruptedError extends Error {
    constructor(readonly event: NervousEvent) {
        super(`Interrupted by ${event.type}: ${event.summary}`);
        this.name = 'InterruptedError';
    }
}

export interface HandlerOptions {
    /** 'reflex' (default) runs between the script's actions; 'interrupt' cuts the current one off. */
    mode?: 'reflex' | 'interrupt';
    /** For logs and for `off(name)`. Registering a name again replaces the handler that has it. */
    name?: string;
    /** A handler has to outrank whoever has the character. The script is 0, a reflex 1 and an interrupt 10 unless you say otherwise. */
    priority?: number;
    /** Ignore events for this many ms after one was handled. */
    cooldown?: number;
    /** Wait until the events have stopped for this many ms, then handle the last one (`context.events` has them all). */
    debounce?: number;
    /** Give up on the handler after this many ms (default 2 minutes, 0 = never). Time spent waiting for its turn does not count. */
    timeout?: number;
    /** Unregister after the first event. */
    once?: boolean;
    /** Only in execute_code: keep the handler after this call, until `off(name)` or disconnect_bot. Needs a name. */
    persist?: boolean;
}

export interface HandlerContext<T extends EventType = EventType> {
    bot: BotActions;
    sdk: BotSDK;
    nerves: NervousSystem;
    /** Aborts when the handler has to stop; pass it on to fetch() and the like. */
    signal: AbortSignal;
    /** What happened since the last time this handler ran, oldest first, up to and including `event`. */
    events: NervousEvent<T>[];
}

export type EventHandler<T extends EventType = EventType> = (event: NervousEvent<T>, context: HandlerContext<T>) => unknown;

/** What a loop or step body gets. */
export interface Pass {
    /** Aborts when an interrupt makes the body start over; pass it on to fetch() and the like. */
    signal: AbortSignal;
    /** The event that ended the previous try, or null on a fresh start. */
    interruptedBy: NervousEvent | null;
}

export interface HandlerInfo {
    name: string;
    event: EventType;
    mode: 'reflex' | 'interrupt';
    priority: number;
    persist: boolean;
}

/** Whose code is running, and in which step of it. Travels along with the execution context. */
export interface Lane {
    system: NervousSystem;
    run: Run;
    step: Step | null;
    /** Inside a bot or sdk action: whatever that calls belongs to it. */
    acting: boolean;
}

/** An abort controller that follows its parents. */
class Scope {
    private readonly controller = new AbortController();
    private readonly parents: AbortSignal[];

    constructor(...parents: (AbortSignal | undefined)[]) {
        this.parents = parents.filter(parent => parent !== undefined);
        for (const parent of this.parents) {
            if (parent.aborted) this.follow(parent);
            else parent.addEventListener('abort', this.onAbort, { once: true });
        }
    }

    get signal(): AbortSignal {
        return this.controller.signal;
    }

    get aborted(): boolean {
        return this.controller.signal.aborted;
    }

    abort(reason: Error): void {
        this.controller.abort(reason);
    }

    /** Let go of the parents, without aborting. */
    close(): void {
        for (const parent of this.parents) parent.removeEventListener('abort', this.onAbort);
    }

    private readonly onAbort = (event: Event) => this.follow(event.target as AbortSignal);

    private follow(parent: AbortSignal): void {
        this.controller.abort(parent.reason);
    }
}

/** Rings after `time` ms, not counting the time it was stopped. */
class Stopwatch {
    private timer: ReturnType<typeof setTimeout> | null = null;
    private startedAt = 0;

    constructor(
        private left: number,
        private readonly ring: () => void
    ) {}

    set running(on: boolean) {
        if (on === (this.timer !== null)) return;
        if (on) {
            this.startedAt = Date.now();
            this.timer = setTimeout(this.ring, Math.max(0, this.left));
        } else {
            clearTimeout(this.timer!);
            this.timer = null;
            this.left -= Date.now() - this.startedAt;
        }
    }
}

/** An action in flight. */
interface Action {
    scope: Scope;
    interruptedBy: NervousEvent | null;
}

/** A piece of code that starts over after an interrupt. */
interface Step {
    scope: Scope;
    /** Loops and steps going on inside this one. An interrupt restarts the innermost. */
    inner: number;
}

/** How one try at a step went. */
type Attempt<T> = { interruptedBy: null; value: T } | { interruptedBy: NervousEvent };

/** One line of doing: the script, or one handler at work on one event. */
class Run {
    readonly scope: Scope;
    /** Actions in flight, i.e. what an interrupt cuts off and a reflex waits for. */
    readonly actions = new Set<Action>();
    readonly steps = new Set<Step>();
    /** Actions asked for and not over yet, in flight or still waiting for their turn. */
    readonly pending = new Set<Promise<unknown>>();
    clock: Stopwatch | null = null;
    /** The handler returned. What it left running is ordinary script code from then on. */
    over = false;

    constructor(
        readonly priority: number,
        parents: (AbortSignal | undefined)[],
        /** What this run is about, when it may cut others off. */
        readonly alarm: NervousEvent | null = null
    ) {
        this.scope = new Scope(...parents);
    }

    get signal(): AbortSignal {
        return this.scope.signal;
    }
}

/** Somebody waiting to act, or to go on after acting. */
interface Request {
    run: Run;
    grant: () => void;
}

interface Alert<T extends EventType> {
    event: NervousEvent<T>;
    events: NervousEvent<T>[];
}

interface Subscription<T extends EventType = EventType> {
    type: T;
    sense: Sense<T>;
    handler: EventHandler<T>;
    options: HandlerOptions;
    info: HandlerInfo;
    /** The script that registered it; null when it stays after the script. */
    owner: Run | null;
    alerts: Alert<T>[];
    collected: NervousEvent<T>[];
    debounce: ReturnType<typeof setTimeout> | null;
    lastHandled: number;
    busy: boolean;
}

/** Events that each matter on their own. Of the others only the latest does: three hits during one bite call for one more bite. */
const ONE_BY_ONE: ReadonlySet<EventType> = new Set<EventType>(['chat', 'message', 'tradeRequest', 'npcAppeared', 'npcGone', 'playerAppeared', 'playerGone', 'itemAppeared', 'itemGone', 'attacked', 'levelUp']);
/** A handler that lags this far behind loses the oldest events. */
const MAX_ALERTS = 100;
const HANDLER_TIMEOUT_MS = 120_000;
/** How long a loop that did nothing waits for the world to change before it tries again. */
const LOOP_PAUSE_MS = 1000;

/** What `getEvents` and `getNewEvents` remember: what you would want to be told when you come back. */
const NOTABLE: EventType[] = ['chat', 'tradeRequest', 'attacked', 'hurt', 'death', 'respawn', 'levelUp', 'inventoryFull', 'disconnected', 'reconnected'];
const MEMORY = 500;

type ResultOf<F> = F extends (...args: never[]) => Promise<infer R> ? (R extends { success: boolean } ? R : never) : never;
type Outcomes = { [K in keyof BotActions as [ResultOf<BotActions[K]>] extends [never] ? never : K]: Omit<ResultOf<BotActions[K]>, 'success' | 'message' | 'reason'> };
type RequiredPart<R> = { [K in keyof R as {} extends Pick<R, K> ? never : K]: R[K] };
type Blanks = { [K in keyof Outcomes as {} extends Outcomes[K] ? never : K]: RequiredPart<Outcomes[K]> };

/** What the results of these actions always have, for one that was interrupted. The type makes sure that none is missing. */
const BLANKS: Blanks = {
    mineRock: { oresMined: 0, xpGained: 0 },
    burnLogs: { xpGained: 0 },
    dropItem: { slotsDropped: 0 },
    eatFood: { hpGained: 0 },
    trade: { gave: [], received: [] },
    serveTrades: { trades: [] }
};

type VoidActions = { [K in keyof BotActions]: BotActions[K] extends (...args: never[]) => Promise<infer R> ? ([R] extends [void] ? K : never) : never }[keyof BotActions];
/** Actions that return nothing, interrupted or not. */
const SILENT: Record<Exclude<VoidActions, `waitFor${string}`>, true> = { dismissBlockingUI: true, navigateDialog: true };

/** sdk calls that move the character or its interfaces. Talking is not one: chat needs no hands. */
const SDK_ACTIONS = /^(send|click)/;
const SDK_ASIDES: ReadonlySet<string> = new Set<keyof BotSDK>(['sendSay', 'sendPrivateMessage', 'sendFindPath', 'sendScreenshot']);
const isAction = { bot: (name: string) => !name.startsWith('waitFor'), sdk: (name: string) => SDK_ACTIONS.test(name) && !SDK_ASIDES.has(name) };

type AnyFunction = (...args: any[]) => any;
const AsyncFunction = (async () => {}).constructor;
const ignore = () => {};

export interface NervousSystemOptions {
    /** Where handlers log while no script is running (or always, when the script has no log of its own). Default: the console. */
    log?: NonNullable<ExecutionContext['log']>;
}

export class NervousSystem {
    /** The BotActions to use in scripts and handlers. */
    readonly bot: BotActions;
    /** The BotSDK to use in scripts and handlers. */
    readonly sdk: BotSDK;

    private readonly life = new Scope();
    private script = new Run(0, [this.life.signal]);
    private scriptLog: ExecutionContext['log'];
    private scriptRunning = false;

    /** Who has the character: the script, and those who took over from it. The last one may act. */
    private readonly stack: Run[] = [this.script];
    private readonly requests: Request[] = [];
    private readonly subscriptions: Subscription[] = [];

    /** The last state in which the character was in the game, or null while it is not. */
    private world: BotWorldState | null;
    private readonly notable: Sense[];
    private memory: NervousEvent[] = [];
    private noticed = 0;
    private readCursor = 0;
    private readonly disconnect: (() => void)[];

    constructor(
        bot: BotActions,
        private readonly rawSdk: BotSDK,
        private readonly options: NervousSystemOptions = {}
    ) {
        this.bot = this.considerate(bot, 'bot');
        this.sdk = this.considerate(rawSdk, 'sdk');
        const state = rawSdk.getState();
        this.world = isReady(state) ? state : null;
        this.notable = NOTABLE.map(type => createSense(type, {}, this.world));
        // Not on behalf of the execution that happens to create it: the nervous system may outlive that.
        this.disconnect = executionContext.exit(() => [rawSdk.onStateUpdate(next => this.observe(isReady(next) ? next : null)), rawSdk.onConnectionStateChange(next => this.onConnection(next))]);
    }

    // ============ Handlers ============

    /**
     * Run `handler` whenever something happens, while the script goes on. Returns a function that unregisters it.
     *
     * ```ts
     * nerves.on('chat', { mentionsMe: true }, async (chat, { sdk }) => sdk.say(await answer(chat)));
     * nerves.on('death', walkBack, { mode: 'interrupt' });
     * ```
     */
    on<T extends EventType>(type: T, handler: EventHandler<T>, options?: HandlerOptions): () => void;
    /** The same, for the events that pass a filter. */
    on<T extends EventType>(type: T, filter: EventFilter<T>, handler: EventHandler<T>, options?: HandlerOptions): () => void;
    on<T extends EventType>(type: T, ...rest: [EventHandler<T>, HandlerOptions?] | [EventFilter<T>, EventHandler<T>, HandlerOptions?]): () => void {
        const [filter, handler, options = {}] = typeof rest[0] === 'function' ? [{} as EventFilter<T>, rest[0], rest[1] as HandlerOptions | undefined] : [rest[0] as EventFilter<T>, rest[1] as EventHandler<T>, rest[2]];
        const { mode = 'reflex', name, priority = mode === 'interrupt' ? 10 : 1, persist = false } = options;
        if (typeof handler !== 'function') throw new TypeError(`nerves.on('${type}') needs a function to handle the event`);
        if (mode !== 'reflex' && mode !== 'interrupt') throw new TypeError(`The mode of a handler is 'reflex' or 'interrupt', not '${mode}'`);
        if (!(priority > 0)) throw new RangeError(`The priority of a handler must be above 0, which is the script's own (got ${priority})`);
        if (persist && !name) throw new TypeError('A handler that persists needs a name, so that registering it again replaces it and nerves.off(name) can end it');
        const sense = createSense(type, filter, this.world);
        if (name) this.off(name);
        const subscription: Subscription<T> = {
            type,
            sense,
            handler,
            options,
            info: { name: name ?? type, event: type, mode, priority, persist },
            owner: persist ? null : this.script,
            alerts: [],
            collected: [],
            debounce: null,
            lastHandled: -Infinity,
            busy: false
        };
        this.subscriptions.push(subscription as unknown as Subscription);
        return () => this.remove(subscription as unknown as Subscription);
    }

    /** Unregister the handlers with this name (their event type, for those without a name of their own). Returns whether there were any. */
    off(name: string): boolean {
        const named = this.subscriptions.filter(subscription => subscription.info.name === name);
        for (const subscription of named) this.remove(subscription);
        return named.length > 0;
    }

    /** The handlers that are registered now. */
    handlers(): HandlerInfo[] {
        return this.subscriptions.map(subscription => ({ ...subscription.info }));
    }

    // ============ The script's side ============

    /**
     * Repeat `body` until `until()` is true. An interrupt makes the body start over from its beginning, unless that is reached.
     * A pass that ends without the world having changed is followed by a wait for the next state, so a loop
     * that finds nothing to do does not spin.
     *
     * ```ts
     * await nerves.loop(() => bot.chopTree(), { until: () => sdk.getInventory().length === 28 });
     * ```
     */
    async loop(body: (pass: Pass) => unknown, options: { until?: () => boolean } = {}): Promise<void> {
        await this.nested(async () => {
            let interruptedBy: NervousEvent | null = null;
            while (!options.until?.()) {
                const before = this.rawSdk.getState();
                ({ interruptedBy } = await this.attempt(body, interruptedBy));
                if (interruptedBy || this.rawSdk.getState() !== before) continue;
                await this.rawSdk.waitForStateChange(LOOP_PAUSE_MS).catch(throwIfExecutionAborted);
            }
        });
    }

    /** Do `body` once, starting over whenever an interrupt gets in between. Steps can be nested; the innermost one starts over. */
    async step<T>(body: (pass: Pass) => T | Promise<T>): Promise<T> {
        return this.nested(async () => {
            let interruptedBy: NervousEvent | null = null;
            for (;;) {
                const attempt: Attempt<T> = await this.attempt(body, interruptedBy);
                if (!attempt.interruptedBy) return attempt.value;
                interruptedBy = attempt.interruptedBy;
            }
        });
    }

    /** Do a loop or step. Until it is over, and so also between two tries, an interrupt does not restart the step around it. */
    private async nested<T>(work: () => Promise<T>): Promise<T> {
        const { step: outer } = this.lane(executionContext.getStore());
        if (outer) outer.inner++;
        try {
            return await work();
        } finally {
            if (outer) outer.inner--;
        }
    }

    /** Try to do a step. When an interrupt cuts it off, that is told after the handler is done. */
    private async attempt<T>(body: (pass: Pass) => T | Promise<T>, interruptedBy: NervousEvent | null): Promise<Attempt<T>> {
        const store = executionContext.getStore();
        const { run } = this.lane(store);
        const refusal = this.refusal(store, run);
        if (refusal) return refusal;
        const scope = new Scope(store?.signal, run.signal);
        const step: Step = { scope, inner: 0 };
        let working: Promise<T> | null = null;
        try {
            const turn = this.turn(run, scope.signal);
            if (turn) await turn;
            run.steps.add(step);
            try {
                const inStep: ExecutionContext = { ...store, signal: scope.signal, lane: { system: this, run, step, acting: false } };
                return { interruptedBy: null, value: await executionContext.run(inStep, () => abortable((working = Promise.resolve(body({ signal: scope.signal, interruptedBy }))))) };
            } finally {
                run.steps.delete(step);
            }
        } catch (error) {
            const reason: unknown = scope.aborted ? scope.signal.reason : null;
            if (!(reason instanceof InterruptedError) || store?.signal.aborted || run.scope.aborted) throw error;
            // let its `finally` blocks run before the next try, but do not wait for a body that hangs on to something else
            await Promise.race([Promise.allSettled([working]), new Promise(resolve => setTimeout(resolve, 0))]);
            await this.turn(run, store?.signal ?? run.signal);
            return { interruptedBy: reason.event };
        } finally {
            scope.close();
        }
    }

    /**
     * Wait for your turn to act, and keep it until the handler is done. Every action does this by itself.
     * Call it to look at the world after the wait instead of before it:
     *
     * ```ts
     * nerves.on('lowHealth', async () => {
     *     await nerves.takeTurn();
     *     if (sdk.getState()!.player!.hp < 10) await bot.eatFood();
     * });
     * ```
     */
    async takeTurn(): Promise<void> {
        const store = executionContext.getStore();
        const { run, acting } = this.lane(store);
        if (!acting) await (this.refusal(store, run) ?? this.turn(run, store?.signal ?? run.signal, true));
    }

    /** Give up: the script ends here with this error, whatever it was doing. For handlers that find there is no point in going on. */
    stop(reason: string | Error = 'Stopped by a handler'): void {
        if (this.scriptRunning) this.script.scope.abort(reason instanceof Error ? reason : new Error(reason));
    }

    /** What happened lately and was worth remembering (chat, attacks, damage, deaths, level-ups, ...), oldest first. `limit` 0 for everything still remembered. */
    getEvents({ limit = 20 }: { limit?: number } = {}): NervousEvent[] {
        return limit > 0 ? this.memory.slice(-limit) : [...this.memory];
    }

    /** Like getEvents, but only what happened since the last call. */
    getNewEvents(): NervousEvent[] {
        const events = this.eventsSince(this.readCursor);
        this.readCursor = this.noticed;
        return events;
    }

    // ============ For whoever runs the scripts ============

    /** Run a script. At its end, the handlers it registered go, except those that persist. @internal */
    async run<T>(work: () => Promise<T>): Promise<T> {
        if (this.scriptRunning) throw new Error('This bot is already running a script');
        const store = executionContext.getStore();
        const script = new Run(0, [store?.signal, this.life.signal]);
        this.replaceScript(script);
        this.scriptRunning = true;
        this.scriptLog = store?.log;
        try {
            return await executionContext.run({ ...store, signal: script.signal, lane: { system: this, run: script, step: null, acting: false } }, () => abortable(work()));
        } finally {
            script.scope.abort(new Error('Script finished'));
            this.scriptLog = undefined;
            this.scriptRunning = false;
            this.replaceScript(new Run(0, [this.life.signal]));
        }
    }

    /** How many events were noticed so far; a cursor for eventsSince. */
    get eventCount(): number {
        return this.noticed;
    }

    /** What happened after a cursor taken from eventCount. @internal */
    eventsSince(cursor: number): NervousEvent[] {
        const missed = this.noticed - cursor;
        return missed > 0 ? this.memory.slice(-missed) : [];
    }

    /** Stop observing, and stop every handler. @internal */
    dispose(): void {
        for (const disconnect of this.disconnect) disconnect();
        for (const subscription of [...this.subscriptions]) this.remove(subscription);
        this.life.abort(new Error('The nervous system was shut down'));
    }

    // ============ Observing ============

    private onConnection(state: ConnectionState): void {
        if (state === 'disconnected' || state === 'reconnecting') this.observe(null);
    }

    private observe(now: BotWorldState | null): void {
        const last = this.world;
        this.world = now;
        // Ticks that run backwards are those of another client: there is nothing to compare with.
        const before = last && now && now.tick < last.tick ? null : last;
        for (const sense of this.notable) {
            for (const event of sense(now, before)) {
                this.memory.push(event);
                this.noticed++;
            }
        }
        if (this.memory.length > MEMORY) this.memory = this.memory.slice(-MEMORY);

        const alerts: { subscription: Subscription; event: NervousEvent }[] = [];
        for (const subscription of this.subscriptions) {
            try {
                for (const event of subscription.sense(now, before)) alerts.push({ subscription, event });
            } catch (error) {
                this.complain(subscription, error);
            }
        }
        alerts.sort((a, b) => b.subscription.info.priority - a.subscription.info.priority);
        for (const { subscription, event } of alerts) this.alert(subscription, event);
    }

    /** An event reached a handler: collect it when the handler wants to wait for quiet, else pass it on. */
    private alert(subscription: Subscription, event: NervousEvent): void {
        const { debounce } = subscription.options;
        if (!debounce) return this.enqueue(subscription, { event, events: [event] });
        subscription.collected.push(event);
        if (subscription.debounce) clearTimeout(subscription.debounce);
        subscription.debounce = setTimeout(() => {
            subscription.debounce = null;
            const events = subscription.collected;
            subscription.collected = [];
            this.enqueue(subscription, { event: events.at(-1)!, events });
        }, debounce);
    }

    private enqueue(subscription: Subscription, alert: Alert<EventType>): void {
        if (!this.subscriptions.includes(subscription)) return;
        const { cooldown = 0, once } = subscription.options;
        const now = Date.now();
        if (now - subscription.lastHandled < cooldown) return;
        subscription.lastHandled = now;
        const waiting = subscription.alerts.at(-1);
        if (waiting && !ONE_BY_ONE.has(subscription.type)) {
            waiting.event = alert.event;
            waiting.events = [...waiting.events, ...alert.events].slice(-MAX_ALERTS);
        } else {
            subscription.alerts.push(alert);
            if (subscription.alerts.length > MAX_ALERTS) subscription.alerts.shift();
        }
        void this.work(subscription);
        if (once) this.remove(subscription);
    }

    // ============ Handling ============

    /** Handle the alerts of one subscription, one after the other. */
    private async work(subscription: Subscription): Promise<void> {
        if (subscription.busy) return;
        subscription.busy = true;
        for (let alert = subscription.alerts.shift(); alert; alert = subscription.alerts.shift()) await this.handle(subscription, alert);
        subscription.busy = false;
    }

    private async handle(subscription: Subscription, { event, events }: Alert<EventType>): Promise<void> {
        const { info, owner, options, handler } = subscription;
        if (this.life.aborted || owner?.scope.aborted) return;
        const { timeout = HANDLER_TIMEOUT_MS } = options;
        const run = new Run(info.priority, [owner?.signal, this.life.signal], info.mode === 'interrupt' ? event : null);
        if (timeout > 0 && Number.isFinite(timeout)) run.clock = new Stopwatch(timeout, () => run.scope.abort(new Error(`it took longer than ${timeout}ms`)));
        const { log } = this;
        const store: ExecutionContext = { signal: run.signal, ...(log ? { log } : {}), lane: { system: this, run, step: null, acting: false } };
        const context: HandlerContext = { bot: this.bot, sdk: this.sdk, nerves: this, signal: run.signal, events };
        const attend = async () => {
            if (run.alarm) await this.turn(run, run.signal, true);
            if (run.clock) run.clock.running = this.mayGoOn(run);
            const outcomes = await Promise.allSettled([(async () => handler(event, context))()]);
            // An action that nobody awaited is still part of the handler, even of one that failed meanwhile.
            while (run.pending.size > 0) outcomes.push(...(await Promise.allSettled(run.pending)));
            for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
        };
        try {
            await executionContext.run(store, () => abortable(attend()));
        } catch (error) {
            const stopped = owner?.scope.aborted || this.life.aborted;
            if (!stopped) this.complain(subscription, error);
        } finally {
            this.release(run);
        }
    }

    /** Where the console output of handlers goes, or undefined for the console itself. */
    private get log(): ExecutionContext['log'] {
        const fallback = this.options.log;
        return fallback ? (level, args) => (this.scriptLog ?? fallback)(level, args) : this.scriptLog;
    }

    /** A handler that fails is reported and never takes the script down with it. */
    private complain({ info }: Subscription, error: unknown): void {
        const report = [`[nerves] The ${info.mode} "${info.name}" on ${info.event} failed:`, error instanceof Error ? error.message : error];
        if (this.log) this.log('error', report);
        else console.error(...report);
    }

    private remove(subscription: Subscription): void {
        const index = this.subscriptions.indexOf(subscription);
        if (index === -1) return;
        this.subscriptions.splice(index, 1);
        if (subscription.debounce) clearTimeout(subscription.debounce);
        // A one-time handler still has its one alert to handle.
        if (!subscription.options.once) subscription.alerts.length = 0;
    }

    // ============ Whose turn it is ============

    /** Wait until a run may act or go on; undefined when it may right away. With `wantsBody` it takes over the character if it does not have it yet. */
    private turn(run: Run, signal: AbortSignal, wantsBody = false): Promise<void> | undefined {
        if (signal.aborted) return executionWait<void>(() => ignore, signal);
        if (!wantsBody && !this.stack.includes(run)) return undefined;
        let granted = false;
        const request: Request = { run, grant: () => (granted = true) };
        this.requests.push(request);
        this.schedule();
        if (granted) return undefined;
        const withdraw = () => {
            const index = this.requests.indexOf(request);
            if (index === -1) return;
            this.requests.splice(index, 1);
            this.schedule();
        };
        return executionWait<void>(resolve => {
            request.grant = resolve;
            return withdraw;
        }, signal);
    }

    /** Hand the character to the most urgent run that asks for it, then let the run that has it go on. */
    private schedule(): void {
        let yielding = false;
        for (;;) {
            const top = this.stack.at(-1)!;
            const [next, ...others] = this.requests
                .map(({ run }) => run)
                .filter(run => run.priority > top.priority && !this.stack.includes(run))
                .sort((a, b) => b.priority - a.priority);
            if (!next) break;
            // An interrupt cuts off what is going on, even if a more urgent reflex goes before it.
            const alarm = [next, ...others].find(run => run.alarm)?.alarm;
            if (!alarm && top.actions.size > 0) {
                yielding = true; // the action may finish, but no new one starts
                break;
            }
            // Take over first: whoever is cut off while it waits for a turn gives that up at once, and that brings us back here.
            const displaced = [...this.stack];
            this.stack.push(next);
            if (alarm) this.disturb(displaced, alarm);
        }
        if (!yielding) {
            const top = this.stack.at(-1)!;
            const granted = this.requests.filter(({ run }) => run === top);
            for (const request of granted) this.requests.splice(this.requests.indexOf(request), 1);
            for (const request of granted) request.grant();
        }
        for (const { run } of this.requests) if (run.clock) run.clock.running = false;
        for (const run of this.stack) if (run.clock) run.clock.running = this.mayGoOn(run);
    }

    private mayGoOn(run: Run): boolean {
        return !run.over && !run.scope.aborted && !this.requests.some(request => request.run === run) && (!this.stack.includes(run) || this.stack.at(-1) === run);
    }

    /** Cut off those who had the character: their steps start over, their other actions fail. */
    private disturb(runs: Run[], event: NervousEvent): void {
        for (const run of runs) {
            for (const step of [...run.steps]) if (step.inner === 0) step.scope.abort(new InterruptedError(event));
            for (const action of run.actions) {
                if (action.scope.aborted) continue;
                action.interruptedBy = event;
                action.scope.abort(new InterruptedError(event));
            }
            run.actions.clear();
        }
    }

    /** A handler is done: whoever it kept waiting goes on. */
    private release(run: Run): void {
        if (run.clock) run.clock.running = false;
        run.clock = null;
        run.over = true;
        run.scope.close();
        const index = this.stack.indexOf(run);
        if (index !== -1) this.stack.splice(index, 1);
        this.inherit(run);
        this.schedule();
    }

    private replaceScript(script: Run): void {
        for (const subscription of this.subscriptions.filter(({ owner }) => owner === this.script)) this.remove(subscription);
        this.script.scope.close();
        const former = this.script;
        this.stack[0] = this.script = script;
        this.inherit(former);
        this.schedule();
    }

    /** Whoever a finished run left waiting for a turn waits as the script from now on. The run itself must never get the character again: nobody would take it back. */
    private inherit(run: Run): void {
        for (const request of this.requests) if (request.run === run) request.run = this.script;
    }

    /** Whose code is calling. Code from outside of any run counts as the script, and so does what a finished handler left behind. */
    private lane(store: ExecutionContext | undefined): { run: Run; step: Step | null; acting: boolean } {
        const lane = store?.lane;
        if (lane?.system !== this) return { run: this.script, step: null, acting: false };
        if (lane.run.over) return { run: lane.run.scope.aborted ? lane.run : this.script, step: null, acting: false };
        return lane;
    }

    /** The answer to code that was cut off and still asks for something. Undefined for all other code. */
    private refusal(store: ExecutionContext | undefined, run: Run): Promise<never> | undefined {
        const ended = [store?.signal, run.signal].find(signal => signal?.aborted);
        if (!ended) return undefined;
        const refusal = executionWait<never>(() => ignore, ended);
        refusal.catch(ignore); // it may not even be looking
        return refusal;
    }

    // ============ Considerate bot and sdk ============

    /** The same object, with every asynchronous call waiting for its turn. */
    private considerate<O extends object>(target: O, kind: 'bot' | 'sdk'): O {
        const wrapped = new Map<PropertyKey, { original: unknown; call: AnyFunction }>();
        return new Proxy(target, {
            get: (_, property) => {
                const value = Reflect.get(target, property, target) as unknown;
                if (typeof value !== 'function' || typeof property !== 'string' || property === 'constructor') return value;
                const known = wrapped.get(property);
                if (known?.original === value) return known.call;
                const work = value as AnyFunction;
                const manner = isAction[kind](property) ? this.act.bind(this, kind, property) : this.aside.bind(this);
                // Whatever answers at once only reads the state, and needs no manners.
                const call: AnyFunction = work instanceof AsyncFunction ? (...args) => manner(() => work.apply(target, args)) : (...args) => work.apply(target, args);
                wrapped.set(property, { original: value, call });
                return call;
            }
        });
    }

    /** Reading, waiting and talking: never waits for a turn, but whoever lost the character does not go on until it is back. */
    private aside(work: () => Promise<unknown>): Promise<unknown> {
        const store = executionContext.getStore();
        const { run, acting } = this.lane(store);
        if (acting) return work();
        const refusal = this.refusal(store, run);
        if (refusal) return refusal;
        const scope = new Scope(store?.signal, run.signal);
        const attempt = async () => {
            try {
                return await executionContext.run({ ...store, signal: scope.signal }, work);
            } finally {
                if (!scope.aborted) await this.turn(run, scope.signal);
            }
        };
        return this.closing(scope, attempt());
    }

    /** Doing something with the character: only when it is this run's turn, and cut off by an interrupt. */
    private act(kind: 'bot' | 'sdk', name: string, work: () => unknown): unknown {
        const store = executionContext.getStore();
        const { run, step, acting } = this.lane(store);
        if (acting) return work();
        const refusal = this.refusal(store, run);
        if (refusal) return refusal;
        const scope = new Scope(store?.signal, run.signal);
        const done: Promise<unknown> = this.closing(
            scope,
            this.perform(kind, name, work, store, run, step, scope).finally(() => run.pending.delete(done))
        );
        run.pending.add(done);
        return done;
    }

    private async perform(kind: 'bot' | 'sdk', name: string, work: () => unknown, store: ExecutionContext | undefined, run: Run, step: Step | null, outer: Scope): Promise<unknown> {
        const turn = this.turn(run, outer.signal, true);
        if (turn) await turn;
        const action: Action = { scope: new Scope(outer.signal), interruptedBy: null };
        run.actions.add(action);
        let result: unknown;
        try {
            result = await executionContext.run({ ...store, signal: action.scope.signal, lane: { system: this, run, step, acting: true } }, () => abortable(Promise.resolve(work())));
        } catch (error) {
            if (!action.interruptedBy || outer.aborted) throw error;
            const silent = kind === 'bot' && name in SILENT;
            const blank = kind === 'bot' ? BLANKS[name as keyof Blanks] : undefined;
            result = silent ? undefined : { success: false, message: new InterruptedError(action.interruptedBy).message, reason: 'interrupted', ...blank };
        } finally {
            action.scope.close();
            run.actions.delete(action);
            this.schedule();
        }
        await this.turn(run, outer.signal);
        return result;
    }

    /** Close the scope of a call at its end. */
    private closing<T>(scope: Scope, call: Promise<T>): Promise<T> {
        return excuse(call.finally(() => scope.close()), scope.signal);
    }
}
