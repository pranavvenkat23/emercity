import { arrayUnion, doc, runTransaction, setDoc, type Firestore } from 'firebase/firestore';

import { clockedWrite, opClock, pushWrite, type QueuedOp } from '@/domain/sync';

/**
 * Pushes one queued edit (§19.4–19.5). In a transaction, reads the server's
 * copy and writes only the fields this edit is the newest for (per-field
 * clocks), merging step lists. Kept free of app state so the sync tests
 * run this exact code. Throws on failure; the caller keeps the op queued.
 */
export async function pushOp(fs: Firestore, op: QueuedOp, uid: string): Promise<void> {
  const w = pushWrite(op, uid);
  const clock = opClock(op);
  await runTransaction(fs, async (tx) => {
    const ref = doc(fs, w.path);
    const cur = await tx.get(ref);
    const plan = clockedWrite(cur.exists() ? cur.data() : undefined, w.data, clock);
    // Every field already holds a newer edit: nothing to write.
    if (plan.mergeFields.length) tx.set(ref, plan.data, { mergeFields: plan.mergeFields });
  });
  if (op.collection === 'households') {
    await setDoc(doc(fs, 'users', uid), { householdIds: arrayUnion(op.record_id) }, { merge: true });
  }
}
