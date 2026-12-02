import type { StoredCollection } from '@/data/record-store';

/**
 * Pure pieces of cloud sync (§19.4–19.5, §24.5). The service layer wires
 * them to Firestore.
 *
 * Layout: households/{hid} holds the household record; every other record
 * lives at households/{hid}/{collection}/{id}. (The spec nests check-ins and
 * step events under sessions; they are kept flat here so listeners and
 * rules stay simple. The spec calls the layout a sketch.)
 */
export function cloudPath(collection: StoredCollection, householdId: string, id: string): string {
  return collection === 'households' ? `households/${id}` : `households/${householdId}/${collection}/${id}`;
}

/** Firestore rejects undefined; drop it (recursively) before writing. */
export function stripUndefined<T>(v: T): T {
  if (Array.isArray(v)) return v.map(stripUndefined) as T;
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).map(([k, x]) => [k, stripUndefined(x)])) as T;
  }
  return v;
}

/** Fields only this phone needs; never sent to the cloud. */
const LOCAL_ONLY = new Set<string>([]);

export interface QueuedOp {
  collection: string;
  record_id: string;
  household_id: string;
  op: 'upsert' | 'delete';
  fields: string | null;
  created_at: string;
  op_id?: string;
  /** Hybrid clock of the edit (see opClock); null for ops queued before clocks existed. */
  clock?: string | null;
}

/**
 * The merge write for a queued op. Field-level: only the fields this phone
 * changed are sent, so two people editing different fields of one record
 * both keep their changes; the same field is last-writer-wins (§19.5).
 * Deletes are soft (§19.5): the record stays 30 days with deletedAt set.
 */
export function pushWrite(op: QueuedOp, uid: string): { path: string; data: Record<string, unknown> } {
  const path = cloudPath(op.collection as StoredCollection, op.household_id, op.record_id);
  if (op.op === 'delete') {
    return { path, data: { id: op.record_id, deletedAt: op.created_at, updatedAt: op.created_at, updatedBy: uid } };
  }
  const fields = (op.fields ? JSON.parse(op.fields) : {}) as Record<string, unknown>;
  const data = Object.fromEntries(Object.entries(fields).filter(([k]) => !LOCAL_ONLY.has(k) && k !== CLOCK_FIELD));
  return { path, data: stripUndefined({ ...data, id: op.record_id, updatedAt: op.created_at, updatedBy: uid }) };
}

// ───────── Per-field clocks (§19.5 last-writer-wins, by when the edit was made) ─────────

/**
 * Server-side map { field: clock } recording which edit last set each field.
 * Without it, field updates were applied in the order they reached the
 * server, so an edit made offline and pushed late overwrote a newer one.
 */
export const CLOCK_FIELD = '_clock';

/**
 * A stored clock this far ahead of the incoming edit is treated as invalid,
 * so a phone with a wildly wrong clock (or a crafted value) cannot freeze a
 * field. Honest clock differences are far smaller.
 */
export const MAX_CLOCK_AHEAD_MS = 24 * 3_600_000;

/**
 * Clock of a queued edit: hybrid time (never behind any clock this phone has
 * seen, never behind its own previous edit) then the op id, so two edits
 * never tie. Compared as strings: the ISO prefix sorts by time.
 */
export function opClock(op: Pick<QueuedOp, 'created_at' | 'op_id' | 'clock'>): string {
  return op.clock ?? `${op.created_at}|${op.op_id ?? ''}`;
}

/** Milliseconds of a clock's time part (NaN if unreadable). */
export const clockMs = (clock: string): number => Date.parse(clock.split('|')[0]);

/**
 * The part of a pushed write that should reach the server, given the
 * server's current document. A field is written only if this edit is newer
 * than the edit that last set it; each written field records this edit's
 * clock. Step lists are always merged (§19.5), never replaced. Returns no
 * fields when every field already holds a newer edit.
 */
export function clockedWrite(
  current: Record<string, unknown> | undefined,
  data: Record<string, unknown>,
  clock: string,
): { data: Record<string, unknown>; mergeFields: string[] } {
  const stored = (current?.[CLOCK_FIELD] ?? {}) as Record<string, unknown>;
  const limit = clockMs(clock) + MAX_CLOCK_AHEAD_MS;
  const out: Record<string, unknown> = {};
  const clocks: Record<string, string> = {};
  const fields: string[] = [];
  for (const [f, v] of Object.entries(data)) {
    if (f === 'id' || f === CLOCK_FIELD) continue;
    const prev = stored[f];
    const newer = typeof prev !== 'string' || !(clockMs(prev) <= limit) || prev < clock;
    if (f === 'stepsCompleted') {
      out[f] = mergeSteps(current?.stepsCompleted as { stepId: string; at: string }[] | undefined, v as { stepId: string; at: string }[] | undefined);
      fields.push(f);
      if (newer) {
        clocks[f] = clock;
        fields.push(`${CLOCK_FIELD}.${f}`);
      }
      continue;
    }
    if (!newer) continue;
    out[f] = v;
    clocks[f] = clock;
    fields.push(f, `${CLOCK_FIELD}.${f}`);
  }
  if (!fields.length) return { data: {}, mergeFields: [] };
  return { data: { ...out, id: data.id, [CLOCK_FIELD]: clocks }, mergeFields: ['id', ...fields] };
}

/** Latest valid clock time in a server document, for advancing this phone's hybrid clock. */
export function latestClockMs(doc: Record<string, unknown>, nowMs: number): number | null {
  const stored = doc[CLOCK_FIELD];
  if (!stored || typeof stored !== 'object') return null;
  let best: number | null = null;
  for (const c of Object.values(stored as Record<string, unknown>)) {
    if (typeof c !== 'string') continue;
    const t = clockMs(c);
    if (Number.isFinite(t) && t <= nowMs + MAX_CLOCK_AHEAD_MS && (best == null || t > best)) best = t;
  }
  return best;
}

/** True if a push failure will never succeed by retrying (rules said no). */
export function isPermanentPushError(code: string | undefined): boolean {
  return code === 'permission-denied' || code === 'invalid-argument' || code === 'failed-precondition';
}

/**
 * §19.5 "Step marked done on two phones: done once; credit to the first
 * timestamp." Union by step, keeping the earliest entry. A step one phone
 * un-marked stays marked if another phone recorded it (a done step is
 * never silently lost).
 */
export function mergeSteps<T extends { stepId: string; at: string }>(a: T[] | undefined, b: T[] | undefined): T[] {
  const best = new Map<string, T>();
  for (const s of [...(a ?? []), ...(b ?? [])]) {
    const prev = best.get(s.stepId);
    if (!prev || earlier(s, prev)) best.set(s.stepId, s);
  }
  return [...best.values()].sort((x, y) => cmp(x.at, y.at) || cmp(x.stepId, y.stepId));
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Earliest timestamp wins; an exact tie is broken by content so every phone picks the same entry. */
function earlier<T extends { at: string }>(s: T, prev: T): boolean {
  if (s.at !== prev.at) return s.at < prev.at;
  return canonical(s) < canonical(prev);
}

/** JSON with sorted keys, so two phones that built the same entry differently compare equal. */
const canonical = (x: object) => JSON.stringify(x, Object.keys(x).sort());
