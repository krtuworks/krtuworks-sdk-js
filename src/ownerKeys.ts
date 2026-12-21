import { ANONYMOUS } from './playerData.js';

/**
 * The one list of the key families that belong to one owner. The key is `krtu:<clientId>:<family><owner>` and the owner ends at the next `:`
 * (a queue's records follow it). A new queue of what the device keeps for a player is a line here, and a test fails while it is missing: the fence of
 * an erasure and the sweep of what a deleted account left know an owner's data only by this list.
 */
const OWNED_BY_KEY: readonly string[] = [
  'announcements:',
  'bugs:',
  'bugsFixed:',
  'crashes:',
  'crashesFixed:',
  'economy:',
  'entitlements:',
  'events:',
  'levels:',
  'linkReminder:',
  'optout:',
  'presence:',
  'progress:',
];

/** Families whose key does not name the owner: the record carries it as `owner`. */
const OWNED_BY_RECORD: readonly string[] = ['upload:'];

/** The family of a lane's save counter: `uploadOrder:<JSON list: owner, slot, device>`. */
export const UPLOAD_ORDER_FAMILY = 'uploadOrder:';

/** The owner at the head of a JSON list in a key (`["<owner>", ...]`), or null for anything else. */
function headOfJsonList(rest: string): string | null {
  try {
    const head = (JSON.parse(rest) as unknown[])[0];
    return typeof head === 'string' ? head : null;
  } catch {
    return null;
  }
}

/** Families whose key carries the owner inside a JSON text after the prefix, each with the way to read it out. */
const OWNED_IN_JSON_KEY: ReadonlyArray<{ family: string; ownerOf: (rest: string) => string | null }> = [{ family: UPLOAD_ORDER_FAMILY, ownerOf: headOfJsonList }];

/** What every key of one SDK instance starts with. */
export function clientPrefix(clientId: string): string {
  return `krtu:${clientId}:`;
}

/** The families whose key carries the owner (key prefixes, owner not yet appended): the test of the key shape reads them. */
export function ownedByKey(clientId: string): string[] {
  return OWNED_BY_KEY.map((family) => clientPrefix(clientId) + family);
}

/** The families whose key holds the owner inside a JSON text (key prefixes): the test of the key shape reads them. */
export function ownedInJsonKey(clientId: string): string[] {
  return OWNED_IN_JSON_KEY.map((f) => clientPrefix(clientId) + f.family);
}

/** The families whose record carries the owner (key prefixes). */
export function ownedByRecord(clientId: string): string[] {
  return OWNED_BY_RECORD.map((family) => clientPrefix(clientId) + family);
}

/** The owner a key names (in a plain family, or inside the JSON of a family that holds it so), or null when it is not of an owner's family (or the owner is the anonymous one: it is never erased). */
export function ownerOfKey(clientId: string, key: string): string | null {
  const rest = key.startsWith(clientPrefix(clientId)) ? key.slice(clientPrefix(clientId).length) : null;
  if (rest === null) return null;
  const family = OWNED_BY_KEY.find((f) => rest.startsWith(f));
  const json = OWNED_IN_JSON_KEY.find((f) => rest.startsWith(f.family));
  const owner = family !== undefined ? (rest.slice(family.length).split(':')[0] ?? '') : json ? (json.ownerOf(rest.slice(json.family.length)) ?? '') : '';
  return owner === '' || owner === ANONYMOUS ? null : owner;
}

/** Whether the owner of the record under `key` is only in the record. */
export function ownedByRecordKey(clientId: string, key: string): boolean {
  return OWNED_BY_RECORD.some((family) => key.startsWith(clientPrefix(clientId) + family));
}

/** The owner a record names (`owner`) for a family whose key does not. */
function ownerOfRecord(clientId: string, key: string, value: unknown): string | null {
  if (!ownedByRecordKey(clientId, key)) return null;
  const owner = typeof value === 'object' && value !== null ? (value as { owner?: unknown }).owner : undefined;
  return typeof owner === 'string' && owner !== '' && owner !== ANONYMOUS ? owner : null;
}

/** The owner a write is made for, or null when it names none (a write of a record that names no owner costs no look at the store). */
export function ownerOfWrite(clientId: string, key: string, value: unknown): string | null {
  return ownerOfKey(clientId, key) ?? ownerOfRecord(clientId, key, value);
}

/** Where the permanent mark "this account is erased" of an owner is kept: named by a hash, so the store keeps no id of the deleted account. */
export function erasedPrefix(clientId: string): string {
  return `${clientPrefix(clientId)}erased:`;
}
