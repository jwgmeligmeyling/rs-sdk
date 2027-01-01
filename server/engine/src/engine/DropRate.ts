import ObjType from '#/cache/config/ObjType.js';
import Npc from '#/engine/entity/Npc.js';
import { Inventory } from '#/engine/Inventory.js';
import ScriptState from '#/engine/script/ScriptState.js';
import ServerTriggerType from '#/engine/script/ServerTriggerType.js';
import Environment from '#/util/Environment.js';

// Keeps weight * rate in the drop table scripts well inside an int.
const MAX_DROP_RATE = 10_000;

/**
 * rs-sdk: the drop rate multiplier (`node.dropRate`, env `NODE_DROPRATE`), at least 1.
 *
 * Stack sizes are scaled in `OBJ_ADD` below. The odds of unique drops are scaled by the drop tables,
 * which read this through `map_drop_rate` in `drop_rate.rs2`.
 */
export function getDropRate(): number {
    return Math.min(Math.max(Math.trunc(Environment.node.dropRate), 1), MAX_DROP_RATE);
}

/**
 * How many of `objType` a script really puts on the ground when it asks for `count`.
 *
 * Only loot is scaled: a stackable obj (coins, runes, ammo, notes) added by an npc's own queue, which is where
 * death scripts run. Ammo that misses, player deaths and other ground items come from other triggers. So does the
 * Black Knight Titan's loot, which is scaled in content by `[proc,loot_add]`.
 */
export function scaleDropCount(state: ScriptState, objType: ObjType, count: number): number {
    if (!objType.stackable || !(state.self instanceof Npc) || state.trigger < ServerTriggerType.AI_QUEUE1 || state.trigger > ServerTriggerType.AI_QUEUE20) {
        return count;
    }

    return Math.min(count * getDropRate(), Inventory.STACK_LIMIT);
}
