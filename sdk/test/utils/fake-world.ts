import { BotSDK } from '../../index';
import { BotActions } from '../../actions';
import type { BotAction, BotWorldState, GroundItem, InventoryItem, NearbyLoc, NearbyNpc, NearbyPlayer, PlayerState } from '../../types';

/** A real BotSDK and BotActions on a made-up game: tests publish the states and see what is dispatched. */
export class FakeWorld {
    readonly sdk = new BotSDK({ botUsername: 'tester', password: 'test', autoLaunchBrowser: false });
    readonly bot = new BotActions(this.sdk);
    /** Every action that reached the game client, in order. */
    readonly sent: BotAction[] = [];
    /** Plays the game: may change the state in answer to an action. */
    react: (action: BotAction) => void = () => {};
    state: BotWorldState;
    private readonly internal = this.sdk as any;

    constructor(player: Partial<PlayerState> = {}) {
        this.state = {
            tick: 100,
            inGame: true,
            player: {
                name: 'Tester', combatLevel: 3, hp: 10, maxHp: 10, x: 0, z: 0, worldX: 3200, worldZ: 3200, level: 0, runEnergy: 100, runWeight: 0,
                animId: -1, spotanimId: -1, combat: { inCombat: false, targetIndex: -1, targetType: 'none', lastDamageTick: -1 },
                isDead: false, lifeId: 1, respawnCount: 0, lastDeathTick: null, ...player
            },
            skills: [{ name: 'Hitpoints', level: 10, baseLevel: 10, experience: 1154 }, { name: 'Woodcutting', level: 1, baseLevel: 1, experience: 0 }],
            inventory: [], equipment: [], nearbyNpcs: [], nearbyPlayers: [], nearbyLocs: [], groundItems: [], gameMessages: [], recentDialogs: [], combatEvents: [],
            dialog: { isOpen: false, options: [], isWaiting: false },
            interface: { isOpen: false, interfaceId: -1, options: [] },
            shop: { isOpen: false, title: '', shopItems: [], playerItems: [] },
            bank: { isOpen: false, items: [], noteMode: false },
            modalOpen: false, modalInterface: -1,
            prayers: { activePrayers: [], prayerPoints: 1, prayerLevel: 1 }
        };
        this.internal.ws = { readyState: WebSocket.OPEN };
        this.internal.connectionState = 'connected';
        this.internal.send = (message: { actionId?: string; action?: BotAction }) => {
            if (!message.action) return;
            this.sent.push(message.action);
            this.react(message.action);
            queueMicrotask(() => this.internal.pendingActions.get(message.actionId)?.resolve({ success: true, message: 'dispatched' }));
        };
        this.publish();
    }

    /** The next tick, with these changes. */
    tick(change: Partial<BotWorldState> = {}): void {
        this.state = { ...this.state, ...change, tick: this.state.tick + 1 };
        this.publish();
    }

    player(change: Partial<PlayerState>): void {
        this.tick({ player: { ...this.state.player!, ...change } });
    }

    say(sender: string, text: string, type = 2, fromSelf = false): void {
        const tick = this.state.tick + 1;
        this.tick({ gameMessages: [...this.state.gameMessages, { type, text, sender, tick, fromSelf }].slice(-50) });
    }

    /** Somebody hits us. */
    hit(damage: number, more: Partial<BotWorldState> = {}): void {
        const tick = this.state.tick + 1;
        const player = this.state.player!;
        this.tick({
            player: { ...player, hp: Math.max(0, player.hp - damage) },
            combatEvents: [...this.state.combatEvents, { tick, type: 'damage_taken', damage, sourceType: 'npc', sourceIndex: -1, targetType: 'player', targetIndex: -1 }],
            ...more
        });
    }

    connection(state: 'connected' | 'reconnecting' | 'disconnected'): void {
        this.internal.setConnectionState(state);
    }

    private publish(): void {
        this.internal.handleMessage(JSON.stringify({ type: 'sdk_state', state: this.state }));
    }
}

const options = (texts: string[]) => ({ options: texts, optionsWithIndex: texts.map((text, index) => ({ text, opIndex: index + 1 })) });

export function npc(name: string, distance: number, change: Partial<NearbyNpc> = {}): NearbyNpc {
    return { kind: 'npc', id: 1, index: 1, name, combatLevel: 2, x: 3200 + distance, z: 3200, distance, hp: null, maxHp: null, healthPercent: null, targetIndex: -1, inCombat: false, lastCombatTick: null, animId: -1, spotanimId: -1, ...options(['Attack']), ...change };
}

export function player(name: string, distance: number, change: Partial<NearbyPlayer> = {}): NearbyPlayer {
    return { kind: 'player', index: 5, name, combatLevel: 10, x: 3200 + distance, z: 3200, distance, ...change };
}

export function ground(name: string, distance: number, change: Partial<GroundItem> = {}): GroundItem {
    return { id: 526, name, count: 1, x: 3200 + distance, z: 3200, distance, ...change };
}

export function item(name: string, slot: number, id: number, ops: string[] = []): InventoryItem {
    return { slot, id, name, count: 1, optionsWithIndex: options(ops).optionsWithIndex };
}

export function loc(name: string, distance: number, ops: string[]): NearbyLoc {
    return { id: 1276, name, x: 3200 + distance, z: 3200, level: 0, distance, ...options(ops) };
}
