import { CLOCK_FIELD, clockedWrite, cloudPath, latestClockMs, opClock, pushWrite, stripUndefined } from './sync';

describe('sync mapping (§19.4–19.5)', () => {
  it('maps records to the Firestore layout', () => {
    expect(cloudPath('households', 'h1', 'h1')).toBe('households/h1');
    expect(cloudPath('members', 'h1', 'm1')).toBe('households/h1/members/m1');
    expect(cloudPath('checkIns', 'h1', 'c1')).toBe('households/h1/checkIns/c1');
  });

  it('sends only changed fields, stamped with time and author', () => {
    const w = pushWrite({ collection: 'members', record_id: 'm1', household_id: 'h1', op: 'upsert', fields: JSON.stringify({ firstName: 'Mom', nickname: undefined }), created_at: 't1' }, 'u1');
    expect(w).toEqual({ path: 'households/h1/members/m1', data: { firstName: 'Mom', id: 'm1', updatedAt: 't1', updatedBy: 'u1' } });
  });

  it('deletes are soft', () => {
    const w = pushWrite({ collection: 'pets', record_id: 'p1', household_id: 'h1', op: 'delete', fields: null, created_at: 't2' }, 'u1');
    expect(w.data).toEqual({ id: 'p1', deletedAt: 't2', updatedAt: 't2', updatedBy: 'u1' });
  });

  it('strips undefined deeply', () => {
    expect(stripUndefined({ a: 1, b: undefined, c: { d: undefined, e: [1, { f: undefined }] } })).toEqual({ a: 1, c: { e: [1, {}] } });
  });
});

import { mergeSteps } from './sync';

describe('mergeSteps (§19.5)', () => {
  it('keeps every step once, credited to the earliest phone', () => {
    const mine = [{ stepId: 'a', at: '10:02', by: 'mom' }, { stepId: 'b', at: '10:05', by: 'mom' }];
    const theirs = [{ stepId: 'a', at: '10:01', by: 'dad' }, { stepId: 'c', at: '10:03', by: 'dad' }];
    expect(mergeSteps(mine, theirs)).toEqual([
      { stepId: 'a', at: '10:01', by: 'dad' },
      { stepId: 'c', at: '10:03', by: 'dad' },
      { stepId: 'b', at: '10:05', by: 'mom' },
    ]);
    expect(mergeSteps(undefined, mine)).toHaveLength(2);
  });
});

describe('mergeSteps gives the same answer on every phone', () => {
  const at = '2026-10-24T18:00:00.000Z';
  const a = [{ stepId: 's1', at, status: 'done' as const, byMemberId: 'm0' }];
  const b = [{ stepId: 's1', at, status: 'done' as const, byMemberId: 'm1' }];
  it('breaks an exact timestamp tie the same way in either merge order', () => {
    expect(mergeSteps(a, b)).toEqual(mergeSteps(b, a));
  });
  it('orders steps with equal times by step id', () => {
    const x = [{ stepId: 'b', at }, { stepId: 'a', at }];
    expect(mergeSteps(x, []).map((s) => s.stepId)).toEqual(['a', 'b']);
  });
});

describe('per-field clocks (§19.5)', () => {
  const c = (iso: string, id = 'x') => `${iso}|${id}`;
  const T1 = '2026-12-01T10:00:00.000Z';
  const T2 = '2026-12-01T10:05:00.000Z';

  it('writes every field of a record the server has no clocks for', () => {
    const w = clockedWrite(undefined, { id: 'm1', firstName: 'Mom', updatedAt: T1 }, c(T1));
    expect(w.data).toEqual({ id: 'm1', firstName: 'Mom', updatedAt: T1, [CLOCK_FIELD]: { firstName: c(T1), updatedAt: c(T1) } });
    expect(w.mergeFields).toEqual(['id', 'firstName', `${CLOCK_FIELD}.firstName`, 'updatedAt', `${CLOCK_FIELD}.updatedAt`]);
  });

  it('drops a field whose server value came from a newer edit, keeps the others', () => {
    const server = { id: 'm1', firstName: 'Newer', notes: 'n', [CLOCK_FIELD]: { firstName: c(T2) } };
    const w = clockedWrite(server, { id: 'm1', firstName: 'Older', notes: 'mine' }, c(T1));
    expect(w.data).toEqual({ id: 'm1', notes: 'mine', [CLOCK_FIELD]: { notes: c(T1) } });
  });

  it('writes nothing when every field is newer on the server', () => {
    const server = { id: 'm1', firstName: 'Newer', [CLOCK_FIELD]: { firstName: c(T2) } };
    expect(clockedWrite(server, { id: 'm1', firstName: 'Older' }, c(T1))).toEqual({ data: {}, mergeFields: [] });
  });

  it('breaks an exact time tie by op id, the same way on every phone', () => {
    const server = { id: 'm1', firstName: 'A', [CLOCK_FIELD]: { firstName: c(T1, 'a') } };
    expect(clockedWrite(server, { id: 'm1', firstName: 'B' }, c(T1, 'b')).data.firstName).toBe('B');
    expect(clockedWrite({ ...server, [CLOCK_FIELD]: { firstName: c(T1, 'b') } }, { id: 'm1', firstName: 'A' }, c(T1, 'a')).data).toEqual({});
  });

  it('ignores a stored clock more than a day ahead (a wrong or crafted clock cannot freeze a field)', () => {
    const server = { id: 's1', quantityHave: 9, [CLOCK_FIELD]: { quantityHave: c('2099-01-01T00:00:00.000Z') } };
    expect(clockedWrite(server, { id: 's1', quantityHave: 1 }, c(T1)).data.quantityHave).toBe(1);
  });

  it('always merges step lists, even from an older edit', () => {
    const server = { id: 's', stepsCompleted: [{ stepId: 'a', at: T2 }], [CLOCK_FIELD]: { stepsCompleted: c(T2) } };
    const w = clockedWrite(server, { id: 's', stepsCompleted: [{ stepId: 'b', at: T1 }] }, c(T1));
    expect((w.data.stepsCompleted as { stepId: string }[]).map((s) => s.stepId)).toEqual(['b', 'a']);
    expect(w.data[CLOCK_FIELD]).toEqual({});
  });

  it('never sends the clock map back as a field', () => {
    const w = pushWrite({ collection: 'members', record_id: 'm1', household_id: 'h1', op: 'upsert', fields: JSON.stringify({ firstName: 'Mom', [CLOCK_FIELD]: { firstName: 'z' } }), created_at: T1 }, 'u1');
    expect(w.data[CLOCK_FIELD]).toBeUndefined();
  });

  it('reads an op clock, falling back for ops queued before clocks existed', () => {
    expect(opClock({ created_at: T1, op_id: 'o1', clock: c(T2, 'o1') })).toBe(c(T2, 'o1'));
    expect(opClock({ created_at: T1, op_id: 'o1', clock: null })).toBe(c(T1, 'o1'));
  });

  it('finds the latest valid clock in a server document', () => {
    const now = Date.parse(T2);
    expect(latestClockMs({ [CLOCK_FIELD]: { a: c(T1), b: c(T2), z: c('2099-01-01T00:00:00.000Z') } }, now)).toBe(Date.parse(T2));
    expect(latestClockMs({}, now)).toBeNull();
  });
});
