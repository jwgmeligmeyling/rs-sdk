/**
 * What a bot can notice. Every sense compares two consecutive world states and
 * reports what happened in between; none of them talks to the server. The
 * nervous system (sdk/nervous-system.ts) feeds them and decides what to do
 * about the events.
 *
 * A sense belongs to one handler, filter included, so "a goblin appeared within
 * 5 tiles" fires when a goblin that was already in view comes closer. What was
 * already there when the handler was registered is not an event, and neither is
 * the first look around after a reconnect.
 */

import { matchesPlayerName, testPattern } from './action-quantity';
import { ChatHistory } from './chat-history';
import { countInventoryById, diffInventories } from './trade-helpers';
import { isPlayerChat, TRADE_REQUEST_CHAT_TYPE } from './types';
import type { BotWorldState, DialogState, GameMessage, GroundItem, NearbyNpc, NearbyPlayer, TradeItem } from './types';

/** What each event carries, on top of `type`, `tick` and `summary` (the event in words). */
export interface NervousEvents {
    /** Another player says something in public or whispers to you. `mentionsMe`: it contains your name or is a private message. */
    chat: { from: string; text: string; private: boolean; mentionsMe: boolean };
    /** The game itself writes a line in the chat box ("You can't reach that!"). */
    message: { text: string };
    /** Another player wants to trade. */
    tradeRequest: { from: string };
    /** An NPC comes into view, or within the given distance. */
    npcAppeared: { npc: NearbyNpc };
    /** An NPC died, left, or got further away than the given distance. */
    npcGone: { npc: NearbyNpc };
    /** Another player comes into view, or within the given distance. */
    playerAppeared: { player: NearbyPlayer };
    /** Another player left, or got further away than the given distance. */
    playerGone: { player: NearbyPlayer };
    /** An item appears on the ground, whoever dropped it. */
    itemAppeared: { item: GroundItem };
    /** An item is no longer on the ground. */
    itemGone: { item: GroundItem };
    /** You lost hitpoints. `by` is the best guess at who did it. */
    hurt: { damage: number; hp: number; maxHp: number; by: NearbyNpc | NearbyPlayer | null };
    /** You were hurt and have less than `below` of your hitpoints left (default 0.5). Comes again with every further hit. */
    lowHealth: { hp: number; maxHp: number };
    /** Somebody who was not fighting you yet hits you, or tries to. */
    attacked: { by: NearbyNpc | NearbyPlayer };
    /** You start fighting somebody. */
    combatStarted: { target: NearbyNpc | NearbyPlayer };
    /** You died, at these coordinates. You respawn some ticks later. */
    death: { x: number; z: number; level: number };
    /** You are alive again. */
    respawn: { x: number; z: number; level: number };
    /** A level went up. */
    levelUp: { skill: string; level: number };
    /** You gained experience. */
    xp: { skill: string; gained: number; total: number };
    /** Items entered or left your inventory. */
    inventoryChanged: { gained: TradeItem[]; lost: TradeItem[]; freeSlots: number };
    /** The last free slot of your inventory was filled. */
    inventoryFull: {};
    /** A dialog opens. Dialogs that your own actions open count as well. */
    dialogOpened: { dialog: DialogState };
    /** You have not moved, animated, fought or gained anything for `ticks` ticks (default 20). Once per idle spell. */
    idle: { ticks: number };
    /** The connection was lost or your character left the game. */
    disconnected: {};
    /** Your character is back in the game. */
    reconnected: {};
}

export type EventType = keyof NervousEvents;

/** An event as handlers receive it; `NervousEvent` alone is any of them, told apart by `type`. */
export type NervousEvent<T extends EventType = EventType> = {
    [K in T]: { type: K; /** Game tick on which it was noticed. */ tick: number; /** The event in words, e.g. for a log or a language model. */ summary: string } & NervousEvents[K];
}[T];

/** Strings match a part of the name or text, case-insensitively. */
type Pattern = string | RegExp;
type Nearby = { matching?: Pattern; /** Only within this many tiles. */ within?: number };

interface Filters {
    chat: { from?: Pattern; matching?: Pattern; private?: boolean; mentionsMe?: boolean };
    message: { matching?: Pattern };
    tradeRequest: { from?: Pattern };
    npcAppeared: Nearby;
    npcGone: Nearby;
    playerAppeared: Nearby;
    playerGone: Nearby;
    itemAppeared: Nearby;
    itemGone: Nearby;
    lowHealth: { below?: number };
    levelUp: { skill?: Pattern };
    xp: { skill?: Pattern };
    inventoryChanged: { matching?: Pattern };
    dialogOpened: { matching?: Pattern };
    idle: { ticks?: number };
}

/** Which events of a type a handler wants. `where` can test anything else about the event. */
export type EventFilter<T extends EventType = EventType> = (T extends keyof Filters ? Filters[T] : {}) & { where?: (event: NervousEvent<T>) => boolean };

/** Report what happened between two states; null stands for "not in the game". */
export type Sense<T extends EventType = EventType> = (now: BotWorldState | null, before: BotWorldState | null) => NervousEvent<T>[];

type News<T extends EventType> = { summary: string } & NervousEvents[T];
type SenseMaker<T extends EventType> = (filter: EventFilter<T>, start: BotWorldState | null) => (now: BotWorldState | null, before: BotWorldState | null) => News<T>[];

const INVENTORY_SLOTS = 28;
/** Lost hitpoints show up in the state at most this many ticks after the blow that took them. */
const BLOW_DELAY = 2;
/** After this many ticks without one, the next blow or fight with the same opponent is a new event. */
const FIGHT_LAPSE = 16;
/** The client marks a player target as slot + this in an NPC's raw `targetIndex`. */
const PLAYER_TARGET = 32768;

const wants = (pattern: Pattern | undefined, text: string) => pattern === undefined || testPattern(pattern, text);
const plain = (text: string) => text.replace(/@\w+@/g, '');
const who = (someone: { name: string; combatLevel: number }) => (someone.combatLevel > 0 ? `${someone.name} (level ${someone.combatLevel})` : someone.name);
const away = (thing: { distance: number }) => `${thing.distance} tile${thing.distance === 1 ? '' : 's'} away`;

/** Whether a message is about us: our name in any spelling, or without the digits at the end that nobody types. */
export function mentions(text: string, name: string): boolean {
    const words = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const said = ` ${words(text)} `;
    const full = words(name);
    const short = full.replace(/[\d ]+$/, '');
    return [full, full.replace(/ /g, ''), short].some(form => form.length >= 3 && said.includes(` ${form} `)) || (full.length > 0 && said.trim() === full);
}

/** Lines that a state adds to the chat box. A state repeats the last 50, and a reconnect may start over. */
function newLines(start: BotWorldState | null): (now: BotWorldState | null) => GameMessage[] {
    const history = new ChatHistory(100);
    let listening = start !== null;
    history.record(start?.gameMessages ?? []);
    return now => {
        if (!now) return [];
        const fresh = history.record(now.gameMessages ?? []);
        if (listening) return fresh;
        listening = true;
        return [];
    };
}

/** Things that come and go: compares what is in sight and passes the filter with the look before it. */
function sightings<S extends { name: string; distance: number }>(
    look: (state: BotWorldState) => S[] | undefined,
    identify: (thing: S) => string,
    { matching, within = Infinity }: Nearby,
    start: BotWorldState | null
): (now: BotWorldState | null, before: BotWorldState | null) => { appeared: S[]; gone: S[] } {
    const inSight = (state: BotWorldState | null) => {
        const seen = new Map<string, S>();
        for (const thing of (state && look(state)) ?? []) {
            if (thing.distance > within || !wants(matching, thing.name)) continue;
            let id = identify(thing);
            while (seen.has(id)) id += '+'; // two of the same item on one tile
            seen.set(id, thing);
        }
        return seen;
    };
    let last = inSight(start);
    return (now, before) => {
        const previous = last;
        last = inSight(now);
        if (!now || !before) return { appeared: [], gone: [] };
        return {
            appeared: [...last].filter(([id]) => !previous.has(id)).map(([, thing]) => thing),
            gone: [...previous].filter(([id]) => !last.has(id)).map(([, thing]) => thing)
        };
    };
}

const npcs = (filter: Nearby, start: BotWorldState | null) => sightings(state => state.nearbyNpcs, npc => `${npc.index}:${npc.id}`, filter, start);
const players = (filter: Nearby, start: BotWorldState | null) => sightings(state => state.nearbyPlayers, player => player.name, filter, start);
const items = (filter: Nearby, start: BotWorldState | null) => sightings(state => state.groundItems, item => `${item.id}@${item.x},${item.z}`, filter, start);

/** Everybody whose target is us. The state does not tell our own slot, but every other player that can be a target is in it. */
function attackers(state: BotWorldState): (NearbyNpc | NearbyPlayer)[] {
    const others = new Set((state.nearbyPlayers ?? []).map(player => player.index));
    const hostileNpcs = (state.nearbyNpcs ?? []).filter(npc => npc.targetIndex >= PLAYER_TARGET && !others.has(npc.targetIndex - PLAYER_TARGET) && npc.options?.some(option => /^attack$/i.test(option)));
    const hostilePlayers = (state.nearbyPlayers ?? []).filter(player => player.combatTargetType === 'player' && !others.has(player.combatTargetIndex ?? -1));
    return [...hostileNpcs, ...hostilePlayers].sort((a, b) => a.distance - b.distance);
}

/** Who we are fighting, by our own account. */
function opponent(state: BotWorldState): NearbyNpc | NearbyPlayer | null {
    const { inCombat, targetType, targetIndex } = state.player?.combat ?? { inCombat: false, targetType: 'none', targetIndex: -1 };
    if (!inCombat || targetType === 'none') return null;
    const candidates: (NearbyNpc | NearbyPlayer)[] = (targetType === 'npc' ? state.nearbyNpcs : state.nearbyPlayers) ?? [];
    return candidates.find(candidate => candidate.index === targetIndex) ?? null;
}

/** Blows that landed on us between two states, those that did no damage included. */
function blows(now: BotWorldState, before: BotWorldState): number[] {
    const since = before.revision ?? before.tick;
    return (now.combatEvents ?? []).filter(event => event.type === 'damage_taken' && event.targetType === 'player' && (event.observationId ?? event.tick) > since).map(event => event.damage);
}

/**
 * Measures the damage that every state shows. A blow often lands one state before the hitpoints go down, and
 * counts once, when they do: a handler that looks at the state then sees the same hitpoints as the event.
 */
function wounds(): (now: BotWorldState, before: BotWorldState) => number {
    let landed = 0; // blows that the hitpoints do not show yet
    let expected = 0; // tick by which they should
    return (now, before) => {
        const blow = blows(now, before).reduce((sum, damage) => sum + damage, 0);
        if (blow > 0) {
            landed += blow;
            expected = now.tick + BLOW_DELAY;
        }
        // A level boosted above the maximum drains on its own, which hurts nobody.
        const lost = Math.max(0, Math.min(before.player!.hp, before.player!.maxHp) - now.player!.hp);
        landed = Math.max(0, landed - lost);
        if (landed === 0 || now.tick <= expected) return lost;
        const healed = landed; // eating at the same moment made up for the rest
        landed = 0;
        return lost + healed;
    };
}

/** Died and came back between two states, both unseen. */
const passedAway = (now: BotWorldState, before: BotWorldState) => !now.player!.isDead && !before.player!.isDead && now.player!.lifeId > before.player!.lifeId;
const place = (state: BotWorldState) => ({ x: state.player!.worldX, z: state.player!.worldZ, level: state.player!.level });

/** Pairs of the same skill in both states. */
function skills(now: BotWorldState, before: BotWorldState, wanted: Pattern | undefined) {
    return (now.skills ?? [])
        .filter(skill => !/^Stat\d+$/i.test(skill.name) && wants(wanted, skill.name))
        .map(skill => ({ now: skill, before: (before.skills ?? []).find(other => other.name === skill.name) }))
        .filter((pair): pair is { now: typeof pair.now; before: NonNullable<typeof pair.before> } => pair.before !== undefined);
}

/** Most senses only have something to say about two states that follow each other. */
function between<T extends EventType>(compare: (now: BotWorldState, before: BotWorldState) => News<T>[]): (now: BotWorldState | null, before: BotWorldState | null) => News<T>[] {
    return (now, before) => (now && before ? compare(now, before) : []);
}

const makers: { [T in EventType]: SenseMaker<T> } = {
    chat: ({ from, matching, private: direct, mentionsMe }, start) => {
        const listen = newLines(start);
        return now =>
            listen(now)
                .filter(line => isPlayerChat(line.type) && !line.fromSelf && line.sender !== '')
                .map(line => {
                    const text = plain(line.text);
                    const whisper = line.type === 3 || line.type === 7;
                    return { from: line.sender, text, private: whisper, mentionsMe: whisper || mentions(text, now?.player?.name ?? ''), summary: `${line.sender} ${whisper ? 'whispers' : 'says'}: "${text}"` };
                })
                .filter(chat => (from === undefined || matchesPlayerName(from, chat.from)) && wants(matching, chat.text) && (direct ?? chat.private) === chat.private && (mentionsMe ?? chat.mentionsMe) === chat.mentionsMe);
    },
    message: ({ matching }, start) => {
        const listen = newLines(start);
        return now =>
            listen(now)
                .filter(line => !isPlayerChat(line.type) && line.type !== TRADE_REQUEST_CHAT_TYPE && wants(matching, plain(line.text)))
                .map(line => ({ text: plain(line.text), summary: plain(line.text) }));
    },
    tradeRequest: ({ from }, start) => {
        const listen = newLines(start);
        return now =>
            listen(now)
                .filter(line => line.type === TRADE_REQUEST_CHAT_TYPE && /wishes to trade/i.test(line.text) && (from === undefined || matchesPlayerName(from, line.sender)))
                .map(line => ({ from: line.sender, summary: `${line.sender} wishes to trade with you` }));
    },
    npcAppeared: (filter, start) => {
        const look = npcs(filter, start);
        return (now, before) => look(now, before).appeared.map(npc => ({ npc, summary: `${who(npc)} appeared ${away(npc)}` }));
    },
    npcGone: (filter, start) => {
        const look = npcs(filter, start);
        return (now, before) => look(now, before).gone.map(npc => ({ npc, summary: `${who(npc)} is gone` }));
    },
    playerAppeared: (filter, start) => {
        const look = players(filter, start);
        return (now, before) => look(now, before).appeared.map(player => ({ player, summary: `${who(player)} appeared ${away(player)}` }));
    },
    playerGone: (filter, start) => {
        const look = players(filter, start);
        return (now, before) => look(now, before).gone.map(player => ({ player, summary: `${who(player)} is gone` }));
    },
    itemAppeared: (filter, start) => {
        const look = items(filter, start);
        return (now, before) => look(now, before).appeared.map(item => ({ item, summary: `${item.name} x${item.count} appeared on the ground ${away(item)}` }));
    },
    itemGone: (filter, start) => {
        const look = items(filter, start);
        return (now, before) => look(now, before).gone.map(item => ({ item, summary: `${item.name} is no longer on the ground` }));
    },
    hurt: () => {
        const measure = wounds();
        return between((now, before) => {
            const damage = measure(now, before);
            if (damage === 0) return [];
            const { hp, maxHp } = now.player!;
            const by = attackers(now)[0] ?? null;
            return [{ damage, hp, maxHp, by, summary: `You took ${damage} damage${by ? ` from ${by.name}` : ''} (${hp}/${maxHp} hitpoints left)` }];
        });
    },
    lowHealth: ({ below = 0.5 }) => {
        const measure = wounds();
        return between((now, before) => {
            const { hp, maxHp } = now.player!;
            return measure(now, before) > 0 && hp > 0 && hp < maxHp * below ? [{ hp, maxHp, summary: `You are down to ${hp}/${maxHp} hitpoints` }] : [];
        });
    },
    attacked: () => {
        const lastBlow = new Map<string, number>();
        return between((now, before) => {
            if (blows(now, before).length === 0) return [];
            const by = attackers(now)[0];
            if (!by) return [];
            const id = `${by.kind}:${by.index}:${by.name}`;
            const previous = lastBlow.get(id);
            lastBlow.set(id, now.tick);
            return previous !== undefined && now.tick - previous <= FIGHT_LAPSE ? [] : [{ by, summary: `${who(by)} attacks you` }];
        });
    },
    combatStarted: (_, start) => {
        let last = start && opponent(start);
        let lastTick = start?.tick ?? 0;
        return between(now => {
            const target = opponent(now);
            if (!target) return [];
            const same = last?.kind === target.kind && last.index === target.index && now.tick - lastTick <= FIGHT_LAPSE;
            last = target;
            lastTick = now.tick;
            return same ? [] : [{ target, summary: `You are fighting ${who(target)}` }];
        });
    },
    death: () =>
        between((now, before) => {
            if (!(now.player!.isDead && !before.player!.isDead) && !passedAway(now, before)) return [];
            const where = place(passedAway(now, before) ? before : now);
            return [{ ...where, summary: `You died at (${where.x}, ${where.z})` }];
        }),
    respawn: () =>
        between((now, before) => {
            if (!(before.player!.isDead && !now.player!.isDead) && !passedAway(now, before)) return [];
            const where = place(now);
            return [{ ...where, summary: `You are alive again at (${where.x}, ${where.z})` }];
        }),
    levelUp: ({ skill: wanted }) =>
        between((now, before) =>
            skills(now, before, wanted)
                .filter(skill => skill.now.baseLevel > skill.before.baseLevel)
                .map(({ now: { name, baseLevel } }) => ({ skill: name, level: baseLevel, summary: `Your ${name} level is now ${baseLevel}` }))
        ),
    xp: ({ skill: wanted }) =>
        between((now, before) =>
            skills(now, before, wanted)
                .map(skill => ({ name: skill.now.name, gained: skill.now.experience - skill.before.experience, total: skill.now.experience }))
                .filter(({ gained }) => gained > 0)
                .map(({ name, gained, total }) => ({ skill: name, gained, total, summary: `You gained ${gained} ${name} experience` }))
        ),
    inventoryChanged: ({ matching }) =>
        between((now, before) => {
            const { gained, lost } = diffInventories(countInventoryById(before.inventory ?? []), countInventoryById(now.inventory ?? []));
            if (![...gained, ...lost].some(item => wants(matching, item.name))) return [];
            const list = (label: string, changed: TradeItem[]) => (changed.length ? [`${label} ${changed.map(item => `${item.name} x${item.count}`).join(', ')}`] : []);
            return [{ gained, lost, freeSlots: INVENTORY_SLOTS - now.inventory.length, summary: `Inventory: ${[...list('gained', gained), ...list('lost', lost)].join('; ')}` }];
        }),
    inventoryFull: () => between((now, before) => (now.inventory?.length >= INVENTORY_SLOTS && before.inventory?.length < INVENTORY_SLOTS ? [{ summary: 'Your inventory is full' }] : [])),
    dialogOpened: ({ matching }) =>
        between((now, before) => {
            if (!now.dialog?.isOpen || before.dialog?.isOpen) return [];
            const text = [now.dialog.text ?? '', ...(now.dialog.options ?? []).map(option => option.text)].filter(line => line !== '').join(' / ');
            return wants(matching, text) ? [{ dialog: now.dialog, summary: `A dialog opened: "${text}"` }] : [];
        }),
    idle: ({ ticks = 20 }, start) => {
        let quietSince = start?.tick ?? 0;
        let told = false;
        return (now, before) => {
            if (!now) return [];
            if (!before || stirred(now, before)) {
                quietSince = now.tick;
                told = false;
            }
            const quiet = now.tick - quietSince;
            if (told || quiet < ticks) return [];
            told = true;
            return [{ ticks: quiet, summary: `You have done nothing for ${quiet} ticks` }];
        };
    },
    disconnected: () => (now, before) => (before && !now ? [{ summary: 'You are no longer in the game' }] : []),
    reconnected: (_, start) => {
        let wasThere = start !== null;
        let away = false;
        return now => {
            const back = now !== null && away;
            away = now === null && wasThere;
            wasThere ||= now !== null;
            return back ? [{ summary: 'You are back in the game' }] : [];
        };
    }
};

/** Whether anything about the character itself moved. */
function stirred(now: BotWorldState, before: BotWorldState): boolean {
    const a = now.player!;
    const b = before.player!;
    if (a.worldX !== b.worldX || a.worldZ !== b.worldZ || a.level !== b.level || a.animId !== -1 || a.combat.inCombat || a.isDead) return true;
    if ((now.skills ?? []).some((skill, index) => skill.experience !== before.skills?.[index]?.experience)) return true;
    const { gained, lost } = diffInventories(countInventoryById(before.inventory ?? []), countInventoryById(now.inventory ?? []));
    return gained.length + lost.length > 0;
}

export const EVENT_TYPES = Object.keys(makers) as EventType[];

const NEARBY = ['matching', 'within'] as const;
const FILTERS: { [T in keyof Filters]: readonly (keyof Filters[T])[] } = {
    chat: ['from', 'matching', 'private', 'mentionsMe'],
    message: ['matching'],
    tradeRequest: ['from'],
    npcAppeared: NEARBY,
    npcGone: NEARBY,
    playerAppeared: NEARBY,
    playerGone: NEARBY,
    itemAppeared: NEARBY,
    itemGone: NEARBY,
    lowHealth: ['below'],
    levelUp: ['skill'],
    xp: ['skill'],
    inventoryChanged: ['matching'],
    dialogOpened: ['matching'],
    idle: ['ticks']
};

/** Code that runs without a type check gets to hear what is wrong, instead of a handler that never or always fires. */
function check(type: EventType, filter: object): void {
    if (!EVENT_TYPES.includes(type)) throw new TypeError(`There is no event "${type}". There are: ${EVENT_TYPES.join(', ')}`);
    const known: readonly string[] = [...(FILTERS[type as keyof Filters] ?? []), 'where'];
    const unknown = Object.keys(filter).find(key => !known.includes(key));
    if (unknown) throw new TypeError(`"${type}" events cannot be filtered by "${unknown}", only by ${known.join(', ')}. Options such as mode and priority come after the handler.`);
}

/** Whether a state can be compared: the character is in the game and its stats have arrived. */
export function isReady(state: BotWorldState | null): state is BotWorldState {
    return state !== null && state.inGame !== false && !!state.player && state.player.maxHp > 0;
}

/** Start noticing one type of event, from the given state on. */
export function createSense<T extends EventType>(type: T, filter: EventFilter<T>, start: BotWorldState | null): Sense<T> {
    check(type, filter);
    const notice = (makers[type] as SenseMaker<T>)(filter, start);
    return (now, before) =>
        notice(now, before)
            .map(news => ({ ...news, type, tick: (now ?? before)?.tick ?? 0 }) as unknown as NervousEvent<T>)
            .filter(event => filter.where?.(event) ?? true);
}
