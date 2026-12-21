import {
  DEFAULT_SLOT_GROUP,
  type EconomyInventory,
  type EconomySeason,
  type EconomySlot,
  type EconomySlotGroup,
  type EconomyWallet,
  type PendingFill,
  type Raw,
  type SlotFillResult,
  type SlotState,
} from './model.js';

export const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));
export const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
export const num = (value: unknown): number => (typeof value === 'number' ? value : 0);
export const list = (value: unknown): Raw[] => (Array.isArray(value) ? (value.filter((v) => v && typeof v === 'object') as Raw[]) : []);

export function slotOf(raw: Raw, group: string = DEFAULT_SLOT_GROUP): EconomySlot {
  return {
    group,
    index: num(raw.index),
    emptyVersion: text(raw.emptyVersion),
    state: text(raw.state) as SlotState,
    fillable: raw.fillable === true,
    item: textOrNull(raw.item),
    instanceId: textOrNull(raw.instanceId),
    pendingFill: false,
  };
}

export function walletOf(raw: Raw): EconomyWallet {
  return { currency: text(raw.currency), balance: text(raw.balance) };
}

/** The key of a slot in the pending-fill sets: a slot is its group and its number. */
export function slotKey(group: string, index: number): string {
  return `${group}/${index}`;
}

function slotGroupsOf(raw: Raw, pendingSlots: ReadonlySet<string>): EconomySlotGroup[] {
  const marked = (group: string, s: Raw): EconomySlot => ({ ...slotOf(s, group), pendingFill: pendingSlots.has(slotKey(group, num(s.index))) });
  if (Array.isArray(raw.slotGroups)) {
    return list(raw.slotGroups).map((g) => ({ key: text(g.key), name: text(g.name), capacity: num(g.capacity), slots: list(g.slots).map((s) => marked(text(g.key), s)) }));
  }
  // an answer without groups is the one bank of an app that never had them
  return list(raw.slots).length ? [{ key: DEFAULT_SLOT_GROUP, name: 'Default', capacity: num(raw.capacity), slots: list(raw.slots).map((s) => marked(DEFAULT_SLOT_GROUP, s)) }] : [];
}

export function inventoryOf(raw: Raw, stale: boolean, pendingSlots: ReadonlySet<string> = new Set()): EconomyInventory {
  const season = raw.season && typeof raw.season === 'object' ? (raw.season as Raw) : null;
  const seasonOf = (r: Raw | null): EconomySeason | null => (r ? { key: text(r.key), name: text(r.name), theme: textOrNull(r.theme), startsAt: text(r.startsAt), endsAt: text(r.endsAt), salesOpen: r.salesOpen === true } : null);
  const rawSeasons = raw.seasons && typeof raw.seasons === 'object' ? (raw.seasons as Record<string, unknown>) : null;
  const seasons: Record<string, EconomySeason | null> = {};
  if (rawSeasons) {
    for (const [track, value] of Object.entries(rawSeasons)) seasons[track] = value && typeof value === 'object' ? seasonOf(value as Raw) : null;
  }
  if (!('main' in seasons)) seasons.main = seasonOf(season);
  return {
    enabled: raw.enabled === true,
    capacity: num(raw.capacity),
    slots: list(raw.slots).map((s) => ({ ...slotOf(s), pendingFill: pendingSlots.has(slotKey(DEFAULT_SLOT_GROUP, num(s.index))) })),
    slotGroups: slotGroupsOf(raw, pendingSlots),
    pending: list(raw.pending).map((p) => ({ instanceId: text(p.instanceId), item: text(p.item) })),
    wallets: list(raw.wallets).map(walletOf),
    stacks: list(raw.stacks).map((k) => ({ item: text(k.item), count: num(k.count) })),
    owned: list(raw.owned).map((o) => ({ item: text(o.item), scope: textOrNull(o.scope) })),
    season: seasonOf(season),
    seasons,
    currentSeasons: Object.fromEntries(Object.entries(seasons).map(([track, sn]) => [track, sn ? sn.key : null])),
    purchaseBan: raw.purchaseBan === true,
    serverTime: text(raw.serverTime),
    stale,
  };
}

/** The group of a pending fill: a record from before slot groups names none and is the default group's. */
export function groupOf(fill: PendingFill): string {
  return fill.group ?? DEFAULT_SLOT_GROUP;
}

/** The slots of one group in the kept answer: the default group's are `slots`, every group's are in `slotGroups`. */
export function rawSlotsOf(inventory: Raw, group: string): Raw[] {
  const named = list(inventory.slotGroups).find((g) => g.key === group);
  if (named) return list(named.slots);
  return group === DEFAULT_SLOT_GROUP ? list(inventory.slots) : [];
}

/** The kept answer with `slot` written in its group (in `slots` too when it is the default group's). */
export function withSlot(inventory: Raw, slot: EconomySlot): Raw {
  const replace = (slots: Raw[]) => slots.map((s) => (s.index === slot.index ? { ...slot } : s));
  const next: Raw = { ...inventory };
  if (slot.group === DEFAULT_SLOT_GROUP) next.slots = replace(list(inventory.slots));
  if (Array.isArray(inventory.slotGroups)) next.slotGroups = list(inventory.slotGroups).map((g) => (g.key === slot.group ? { ...g, slots: replace(list(g.slots)) } : g));
  return next;
}

/** The kept inventory with a fill's answer written in (the slot, the wallet it charged), built from the copy as it is now. */
export function patched(current: Raw, result: SlotFillResult): Raw {
  const inventory = withSlot(current, result.slot);
  if (result.wallet) {
    const wallet = result.wallet;
    const wallets = list(inventory.wallets);
    inventory.wallets = wallets.some((w) => w.currency === wallet.currency)
      ? wallets.map((w) => (w.currency === wallet.currency ? { ...wallet } : w))
      : [...wallets, { ...wallet }];
  }
  return inventory;
}

