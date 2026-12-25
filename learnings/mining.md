# Mining

Successful patterns for mining automation.

## Finding Rocks

Rocks are **locations** (not NPCs). Filter for rocks with a "Mine" option:

The client names live rocks `Rocks copper ore`, `Rocks tin ore`, and so on.
Use `/copper ore/i` to find a rock; `/^copper ore$/i` matches the inventory item only.
Depleted rocks can appear as plain `Rocks`; select a live ore-specific rock again.

```typescript
const state = sdk.getState();
const rock = state?.nearbyLocs
  .filter((loc) => /rocks?/i.test(loc.name))
  .filter((loc) => loc.optionsWithIndex.some((o) => /^mine$/i.test(o.text)))
  .sort((a, b) => a.distance - b.distance)[0];
```

## Sharing a Rock

You don't race other miners for ore. Everyone mining a rock gets it at the speed
they would alone, and it doesn't empty with the first ore someone else gets, so
there is no need to avoid rocks that are in use. It can still empty before you:

- if you are not mining it yet, stopped for more than a few seconds, or keep
  breaking off your swings;
- if another miner had an ore from it before you started. They can carry on (or
  come back) while the rock still stands, but it doesn't wait for you then.

After your own ore you also keep mining the same rock for as long as it stays up.
To move on, just target another one.

## Mining Action

```typescript
if (!rock) throw new Error("No mineable rock nearby");
const result = await bot.mineRock(rock);
if (!result.success) console.warn(result.reason, result.message);
```

For lower-level control, `sendInteractLoc()` only confirms client dispatch. Take
an XP/inventory baseline and wait for the intended change rather than sleeping
for an arbitrary duration.

## Detecting Mining Activity

Animation ID 625 indicates active mining:

```typescript
const animation = sdk.getState()?.player?.animId ?? -1;
const isMining = animation === 625;
const isIdle = animation === -1;
```

**Note:** Al Kharid mine is full of Lvl 14 scorpions. Combat 27+ with defensive style is enough to survive while mining. The scorpion fights actually train Defence passively.

## Reliable Locations

| Location             | Coordinates  | Notes                                              |
| -------------------- | ------------ | -------------------------------------------------- |
| SE Varrock mine      | (3285, 3365) | Copper, tin, iron                                  |
| Al Kharid mine       | (3295, 3287) | Iron, coal, gold, silver, mithril, tin. Scorpions! |
| Lumbridge Swamp mine | -            |                                                    |

**Getting to Al Kharid mine from Lumbridge:** Pay 10gp toll at gate (3268, 3227), walk NE. Dialog sequence: continue → continue → "Yes, ok." (index 3) → continue.

## Counting Ore

```typescript
function countOre() {
  const state = sdk.getState();
  if (!state) return 0;
  return state.inventory
    .filter((i) => /ore$/i.test(i.name))
    .reduce((sum, i) => sum + i.count, 0);
}
```

## Drop When Full

```typescript
const state = sdk.getState();
if (!state) throw new Error("No world state");
if (state.inventory.length >= 28) {
  const ores = state.inventory.filter((i) => /ore$/i.test(i.name));
  for (const ore of ores) {
    await sdk.sendDropItem(ore.slot);
    await new Promise((r) => setTimeout(r, 100));
  }
}
```
