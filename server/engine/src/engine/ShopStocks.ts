import InvType from '#/cache/config/InvType.js';
import { Inventory } from '#/engine/Inventory.js';

interface ShopStock {
    inv: Inventory;
    settledTick: number; // restocking has been applied up to and including this tick
}

/**
 * rs-sdk: every account has its own stock in every shop, so players never compete for supply.
 *
 * Stock is keyed by username and held by the world, not the player, so logging out can't refill a
 * shop. It isn't saved: as with upstream's shared stock, a server restart resets every shop.
 *
 * Restocking is caught up when a stock is next read instead of on every tick, so the cost follows
 * the shops people have open rather than accounts x shops.
 */
export class ShopStocks {
    private static readonly UNLISTED_RATE: number = 100; // 1m per item the shop doesn't normally sell
    private static readonly PRUNE_RATE: number = 1000;

    private readonly stocks: Map<string, Map<number, ShopStock>> = new Map();
    private readonly touched: Set<Inventory> = new Set(); // read this tick, so tracking needs a reset

    get(username: string, type: number, tick: number): Inventory {
        let shops = this.stocks.get(username);
        if (!shops) {
            shops = new Map();
            this.stocks.set(username, shops);
        }

        let stock = shops.get(type);
        if (!stock) {
            stock = { inv: Inventory.fromType(type), settledTick: tick - 1 };
            shops.set(type, stock);
        }

        // a tick's restock lands at the end of that tick, so the current one hasn't happened yet
        ShopStocks.restock(stock, tick - 1);
        this.touched.add(stock.inv);
        return stock.inv;
    }

    /** End of tick: the changes made this tick have been sent to anyone looking at the shop. */
    cleanup(tick: number): void {
        if (tick % ShopStocks.PRUNE_RATE === 0) {
            this.prune(tick);
        }

        for (const inv of this.touched) {
            inv.resetTracking();
        }
        this.touched.clear();
    }

    clear(): void {
        this.stocks.clear();
        this.touched.clear();
    }

    /** How many stocks are being remembered. */
    get size(): number {
        let size = 0;
        for (const shops of this.stocks.values()) {
            size += shops.size;
        }
        return size;
    }

    /** Forget stocks that are back to normal: a fresh one would be identical. */
    private prune(tick: number): void {
        for (const [username, shops] of this.stocks) {
            for (const [type, stock] of shops) {
                if (this.touched.has(stock.inv)) {
                    continue; // may be on someone's screen
                }

                ShopStocks.restock(stock, tick);
                if (ShopStocks.isNormal(stock.inv)) {
                    shops.delete(type);
                }
            }

            if (shops.size === 0) {
                this.stocks.delete(username);
            }
        }
    }

    /** Move each item one towards its normal stock for every multiple of its rate since last time. */
    private static restock(stock: ShopStock, tick: number): void {
        const { inv, settledTick } = stock;
        if (tick <= settledTick) {
            return;
        }
        stock.settledTick = tick;

        const type = InvType.get(inv.type);
        for (let slot = 0; slot < inv.capacity; slot++) {
            const item = inv.get(slot);
            if (!item) {
                continue;
            }

            const normal = type.stockcount?.[slot];
            if (typeof normal === 'undefined' && !type.allstock) {
                continue;
            }

            const target = normal ?? 0;
            const rate = type.stockrate?.[slot] ?? ShopStocks.UNLISTED_RATE;
            const steps = Math.floor(tick / rate) - Math.floor(settledTick / rate);
            if (!(steps > 0)) {
                continue; // not due yet
            }

            const count = item.count < target ? Math.min(target, item.count + steps) : Math.max(target, item.count - steps);
            if (count === 0 && typeof normal === 'undefined') {
                inv.delete(slot);
            } else if (count !== item.count) {
                inv.set(slot, { id: item.id, count });
            }
        }
    }

    private static isNormal(inv: Inventory): boolean {
        const type = InvType.get(inv.type);
        return inv.items.every((item, slot) => {
            const normal = type.stockcount?.[slot];
            return typeof normal === 'undefined' ? item === null : item?.id === type.stockobj![slot] && item.count === normal;
        });
    }
}
