import { beforeEach, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';

class TestWorker extends EventEmitter {
    postMessage() {}
}
mock.module('worker_threads', () => ({ Worker: TestWorker }));

const { default: World } = await import('../../src/engine/World.js');
const { default: Environment } = await import('../../src/util/Environment.js');
const { default: ObjType } = await import('../../src/cache/config/ObjType.js');
const { default: InvType } = await import('../../src/cache/config/InvType.js');
const { default: Component } = await import('../../src/cache/config/Component.js');
const { default: VarPlayerType } = await import('../../src/cache/config/VarPlayerType.js');
const { Inventory } = await import('../../src/engine/Inventory.js');
const { ShopStocks } = await import('../../src/engine/ShopStocks.js');
const { default: ScriptProvider } = await import('../../src/engine/script/ScriptProvider.js');
const { default: ScriptRunner } = await import('../../src/engine/script/ScriptRunner.js');
const { NetworkPlayer } = await import('../../src/engine/entity/NetworkPlayer.js');
const { PlayerLoading } = await import('../../src/engine/entity/PlayerLoading.js');
const { default: Packet } = await import('../../src/io/Packet.js');
const { default: UpdateInvFull } = await import('../../src/network/game/server/model/UpdateInvFull.js');
const { default: UpdateInvPartial } = await import('../../src/network/game/server/model/UpdateInvPartial.js');
const { default: NullClientSocket } = await import('../../src/server/NullClientSocket.js');

type Player = InstanceType<typeof NetworkPlayer>;

World.reload();
Component.load('data/pack');
Environment.node.members = true;
expect(ScriptProvider.load('data/pack')).toBeGreaterThan(0);

const W = World as any;
const inv = InvType.getId('inv');
const coins = ObjType.getId('coins');
const shops = Array.from({ length: InvType.count }, (_, id) => InvType.get(id)).filter(type => type.personalStock);

const generalshop = InvType.getId('generalshop1');
const runeshop = InvType.getId('runeshop');
const deathrune = ObjType.getId('deathrune');
const normalDeathrunes = InvType.get(runeshop).stockcount![InvType.get(runeshop).stockobj!.indexOf(deathrune)];
const deathruneRate = InvType.get(runeshop).stockrate![InvType.get(runeshop).stockobj!.indexOf(deathrune)];

let nextSlot = 1;
function join(player: Player): Player {
    player.slot = nextSlot++;
    W.players[player.slot] = player;
    World.assignPlayerUid(player);
    World.playerLoop.add(BigInt(player.slot), player);
    return player;
}

function login(name: string, save: Uint8Array = new Uint8Array()): Player {
    return join(PlayerLoading.load(name, new Packet(save), new NullClientSocket()) as Player);
}

function logout(player: Player): Uint8Array {
    const save = player.save();
    player.unlink();
    W.playersByUid.delete(player.uid);
    W.players[player.slot] = undefined;
    player.cleanup();
    return save;
}

/** End the current tick and start the next. */
function tick(count = 1) {
    for (let i = 0; i < count; i++) {
        World.shopStocks.cleanup(World.currentTick);
        World.currentTick++;
    }
}

function openShop(player: Player, shop: number) {
    player.setVar(VarPlayerType.getId('shop'), shop);
    player.setVar(VarPlayerType.getId('shop_buy'), 400);
    player.setVar(VarPlayerType.getId('shop_sell'), 1300);
    player.setVar(VarPlayerType.getId('shop_haggle'), 30);
}

function shopScript(player: Player, name: 'buy_item' | 'sell_item', obj: number, count: number) {
    player.executeScript(ScriptRunner.init(ScriptProvider.getByName(`[label,${name}]`)!, player, null, [obj, count]), true);
}

const stockOf = (player: Player, shop: number) => player.getInventory(shop)!.items.map(item => (item ? { ...item } : null));

beforeEach(() => {
    World.shopStocks.clear();
    World.currentTick = 1;
});

test('every shop is personal and only the Party Room chest is shared', () => {
    expect(shops.length).toBeGreaterThan(100);
    expect([...World.invs].map(shared => InvType.get(shared.type).debugname)).toEqual(['partyroom_dropinv']);

    // nothing can reach a shop through the world
    for (const type of shops) {
        expect(World.getInventory(type.id)).toBeNull();
    }
});

test('emptying a shop leaves everyone else fully stocked, in every shop', () => {
    const greedy = login('greedy');
    const other = login('other');

    for (const type of shops) {
        const normal = Inventory.fromType(type.id).items;
        greedy.invClear(type.id);

        expect(stockOf(greedy, type.id).every(item => item === null)).toBe(true);
        expect(stockOf(other, type.id)).toEqual(normal);
    }
});

test('the Party Room chest still holds what other players put in', () => {
    const chest = InvType.getId('partyroom_dropinv');
    login('giver').invAdd(chest, coins, 5);
    expect(login('looter').invTotal(chest, coins)).toBe(5);
    World.getInventory(chest)!.removeAll();
});

test('buying and selling through the shop scripts only moves the buyer or seller’s own stock', () => {
    const buyer = login('buyer');
    const other = login('other');
    openShop(buyer, runeshop);
    openShop(other, runeshop);
    buyer.invAdd(inv, coins, 10_000_000);
    other.invAdd(inv, coins, 10_000_000);

    shopScript(buyer, 'buy_item', deathrune, normalDeathrunes + 10); // more than there is
    expect(buyer.invTotal(inv, deathrune)).toBe(normalDeathrunes);
    expect(buyer.invTotal(runeshop, deathrune)).toBe(0);
    expect(other.invTotal(runeshop, deathrune)).toBe(normalDeathrunes);

    // the price rises with scarcity, so an untouched shelf also means an untouched price
    const spent = 10_000_000 - buyer.invTotal(inv, coins);
    shopScript(other, 'buy_item', deathrune, normalDeathrunes);
    expect(10_000_000 - other.invTotal(inv, coins)).toBe(spent);

    // a player's goods show up for them and nobody else
    const logs = ObjType.getId('logs');
    openShop(buyer, generalshop);
    buyer.invAdd(inv, logs, 3);
    shopScript(buyer, 'sell_item', logs, 3);
    expect(buyer.invTotal(inv, logs)).toBe(0);
    expect(buyer.invTotal(generalshop, logs)).toBe(3);
    expect(other.invTotal(generalshop, logs)).toBe(0);
});

test('logging out does not refill a shop, but the time away counts towards restocking', () => {
    const first = login('relogger');
    first.invDel(runeshop, deathrune, normalDeathrunes);
    tick();

    const save = logout(first);
    const second = login('relogger', save);
    expect(second).not.toBe(first);
    expect(second.invTotal(runeshop, deathrune)).toBe(0);

    logout(second);
    tick(deathruneRate * 3);
    expect(login('relogger', save).invTotal(runeshop, deathrune)).toBe(3);

    // case and spelling of the login name don't matter
    expect(login('RELOGGER', save).invTotal(runeshop, deathrune)).toBe(3);
});

test('catching up matches restocking one tick at a time, for every shop', () => {
    // the per-tick rules shops followed when their stock was shared
    function restockTick(stock: InstanceType<typeof Inventory>, now: number) {
        const type = InvType.get(stock.type);
        if (!type.restock || !type.stockcount || !type.stockrate) return;
        for (let index = 0; index < stock.items.length; index++) {
            const item = stock.items[index];
            if (!item) continue;
            if (item.count < type.stockcount[index] && now % type.stockrate[index] === 0) {
                stock.add(item.id, 1, index);
            } else if (item.count > type.stockcount[index] && now % type.stockrate[index] === 0) {
                stock.remove(item.id, 1, index);
            } else if (type.allstock && !type.stockcount[index] && now % 100 === 0) {
                stock.remove(item.id, 1, index);
            }
        }
    }

    let seed = 1;
    const random = (max: number) => (seed = (seed * 48271) % 0x7fffffff) % max;
    const unlisted = ['logs', 'bones', 'cow_hide', 'swordfish'].map(name => ObjType.getId(name));
    const stocks = new ShopStocks();

    for (const type of shops) {
        const expected = Inventory.fromType(type.id);
        const start = random(5000);
        stocks.get('tester', type.id, start);

        let now = start;
        for (let visit = 0; visit < 12; visit++) {
            const actual = stocks.get('tester', type.id, now);
            expect(actual.items).toEqual(expected.items);

            // trade a little, then stay away for a while
            for (const stock of [actual, expected]) {
                const before = seed;
                for (const obj of type.stockobj ?? []) {
                    if (random(2)) stock.remove(obj, random(20));
                    else if (random(2)) stock.add(obj, random(20));
                }
                if (type.allstock) {
                    for (const obj of unlisted) stock.add(obj, random(8));
                }
                if (stock === actual) seed = before;
            }

            const away = visit % 3 === 0 ? 1 : random(1500);
            for (let i = 0; i < away; i++) restockTick(expected, now++);
        }
    }
});

test('a restock reaches the player looking at the shop, and only them', () => {
    const viewer = login('viewer');
    const other = login('other');
    const sent = new Map<Player, any[]>([
        [viewer, []],
        [other, []]
    ]);
    for (const [player, messages] of sent) {
        player.write = (message: any) => void messages.push(message);
        player.invListenOnCom(runeshop, 1234, player.uid);
    }
    const flush = (player: Player) => {
        player.updateInvs();
        return sent
            .get(player)!
            .splice(0)
            .filter(message => message.component === 1234);
    };

    // both start from a full copy of their own shop
    World.currentTick = deathruneRate - 1;
    viewer.invDel(runeshop, deathrune, 5);
    const [full] = flush(viewer);
    expect(full).toBeInstanceOf(UpdateInvFull);
    expect(full.inv.getItemCount(deathrune)).toBe(normalDeathrunes - 5);
    expect(flush(other)[0].inv.getItemCount(deathrune)).toBe(normalDeathrunes);

    tick();
    expect([...flush(viewer), ...flush(other)]).toEqual([]);

    // the restock at the end of tick `deathruneRate` is on screen the tick after
    tick();
    const [partial] = flush(viewer);
    expect(partial).toBeInstanceOf(UpdateInvPartial);
    expect(partial.slots).toEqual([InvType.get(runeshop).stockobj!.indexOf(deathrune)]);
    expect(partial.inv.getItemCount(deathrune)).toBe(normalDeathrunes - 4);
    expect(flush(other)).toEqual([]);

    // and is not repeated
    tick();
    expect(flush(viewer)).toEqual([]);
});

test('stock that is back to normal is forgotten unless someone is looking at it', () => {
    const player = login('visitor');
    player.invDel(runeshop, deathrune, 2);
    player.invAdd(generalshop, ObjType.getId('logs'), 1);
    player.getInventory(InvType.getId('swordshop'));
    expect(World.shopStocks.size).toBe(3);
    tick();

    World.currentTick = 1000;
    tick(); // time to tidy up, and all three have recovered
    expect(World.shopStocks.size).toBe(0);

    player.invAdd(generalshop, ObjType.getId('logs'), 1);
    const shop = player.getInventory(generalshop)!;
    for (; World.currentTick < 2100; tick()) {
        expect(player.getInventory(generalshop)).toBe(shop);
    }
    tick(1000);
    expect(World.shopStocks.size).toBe(0);
});
