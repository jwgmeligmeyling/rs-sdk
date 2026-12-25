type Gatherer = {
    /** When they arrived. */
    since: number;
    /** They keep the loc from depleting until this tick, as long as they have a share left. */
    holdsUntil: number;
    /** When their last swing leads to a roll. */
    due: number;
    /** Whether they have rolled since their last swing. */
    rolled: boolean;
    /** How many swings they can still break off and make again. Rolling earns them back. */
    retries: number;
    /** When they had their share, or -1. */
    spentAt: number;
    /** When the loc would have been back after that, had they been alone. */
    respawnsAt: number;
};

/**
 * rs-sdk: everyone mining the same rock or chopping the same tree gathers as if they were alone.
 *
 * Players always rolled separately, but the first one to use a loc up used it up for all of them. Here each player has
 * the share the loc would have given them alone (a rock's one ore, or logs until their own depletion roll comes up),
 * and the loc stays until everyone working on it has had theirs. With one player that is exactly the original behaviour.
 *
 * Someone who had their share can carry on in the meantime, but only waits for the players who were there before that.
 * Otherwise second accounts taking turns would give them an endless rock.
 *
 * Belongs to a single life of a loc: Loc drops it whenever the loc changes type.
 */
export default class LocGatherers {
    /** Ticks a player holds the loc past their roll, or past the tick it was due: time to click again. */
    static readonly GRACE_TICKS = 5;
    /** Longest a swing holds the loc for the roll it leads to. The slowest pickaxe rolls every 8 ticks. */
    static readonly MAX_ROLL_TICKS = 10;
    /** Swings a player can break off without rolling before the next ones no longer hold the loc. */
    static readonly MAX_RETRIES = 3;
    /** Ticks without holding the loc after which a player counts as a new arrival. */
    static readonly FORGET_TICKS = 100;

    private readonly gatherers: Map<bigint, Gatherer> = new Map();

    /**
     * A player swings at the loc, which holds it until their roll is due. They can break off a swing and make it again,
     * but only so many times per roll: every roll can give them their share, so nobody holds a loc without using it up.
     */
    start(player: bigint, due: number, tick: number): void {
        const gatherer = this.arrive(player, tick);
        if (due === gatherer.due) return; // still the same swing
        gatherer.due = due;
        if (!gatherer.rolled) {
            if (gatherer.retries === 0) return;
            gatherer.retries--;
        }
        gatherer.rolled = false;
        gatherer.holdsUntil = Math.min(due, tick + LocGatherers.MAX_ROLL_TICKS) + LocGatherers.GRACE_TICKS;
    }

    /** A player rolls for a resource, successfully or not. */
    roll(player: bigint, tick: number): void {
        const gatherer = this.arrive(player, tick);
        if (!gatherer.rolled) gatherer.retries = Math.min(gatherer.retries + 1, LocGatherers.MAX_RETRIES);
        gatherer.rolled = true;
        gatherer.holdsUntil = tick + LocGatherers.GRACE_TICKS;
    }

    /**
     * A player gathered a resource. Returns whether the loc depletes now.
     * @param spent Whether this would have depleted the loc had they been alone.
     * @param respawn Ticks the loc stays depleted.
     */
    deplete(player: bigint, spent: boolean, respawn: number, tick: number): boolean {
        const gatherer = this.arrive(player, tick);
        if (spent && gatherer.spentAt === -1) {
            gatherer.spentAt = tick;
            gatherer.respawnsAt = tick + respawn;
        }
        if (gatherer.spentAt === -1) return false;

        for (const other of this.gatherers.values()) {
            if (other.spentAt === -1 && other.since <= gatherer.spentAt && other.holdsUntil >= tick) return false;
        }
        return true;
    }

    /** Whether anyone else is working on the loc. */
    isShared(player: bigint, tick: number): boolean {
        for (const [other, gatherer] of this.gatherers) {
            if (other !== player && gatherer.holdsUntil >= tick) return true;
        }
        return false;
    }

    private arrive(player: bigint, tick: number): Gatherer {
        const known = this.gatherers.get(player);
        if (known && !this.isForgotten(known, tick)) return known;

        for (const [other, gatherer] of this.gatherers) {
            if (this.isForgotten(gatherer, tick)) this.gatherers.delete(other);
        }
        // rolled, so that their first swing is not a broken off one
        const gatherer = { since: tick, holdsUntil: tick, due: -1, rolled: true, retries: LocGatherers.MAX_RETRIES, spentAt: -1, respawnsAt: 0 };
        this.gatherers.set(player, gatherer);
        return gatherer;
    }

    /** Players who had their share stay known until the loc would have been back, so leaving for a bit gives no new one. */
    private isForgotten(gatherer: Gatherer, tick: number): boolean {
        return tick - gatherer.holdsUntil > LocGatherers.FORGET_TICKS && tick >= gatherer.respawnsAt;
    }
}
