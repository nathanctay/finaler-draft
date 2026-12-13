import { describe, expect, it, vi } from 'vitest';
import type { DescribedError } from './errorDescription.js';
import { createPostgresErrorEventRecorder, fingerprintError } from './errorEvents.js';

/**
 * The recorder's correctness is mostly about what it refuses to do. It runs inside an error
 * handler, on a request that has already failed, often while the database is the thing that is
 * wrong -- so the properties worth testing are that it cannot make any of that worse.
 */

const described = (overrides: Partial<DescribedError> = {}): DescribedError => ({
  name: 'Error',
  ...overrides,
});

type QueryMock = ReturnType<typeof vi.fn<(sql: string, values?: unknown[]) => Promise<unknown>>>;

function fakePool(query: QueryMock) {
  return { query } as unknown as Parameters<typeof createPostgresErrorEventRecorder>[0];
}

describe('fingerprintError', () => {
  it('gives two occurrences of one fault the same fingerprint', () => {
    // The whole point of the table's shape: a fault that fires ten thousand times is one row.
    const a = described({ code: '40P01', message: 'deadlock detected', stack: 'at save (x.ts:1)' });
    const b = described({ code: '40P01', message: 'deadlock detected', stack: 'at save (x.ts:1)' });
    const context = { event: 'request_failed', method: 'POST', route: '/api/screenplays/:id' };
    expect(fingerprintError(a, context)).toBe(fingerprintError(b, context));
  });

  it('ignores the message, so one fault does not fragment across wordings', () => {
    const context = { event: 'request_failed', route: '/api/projects' };
    expect(fingerprintError(described({ message: 'first wording' }), context)).toBe(
      fingerprintError(described({ message: 'second wording' }), context),
    );
  });

  it.each([
    [
      'the route',
      { event: 'request_failed', route: '/api/projects' },
      { event: 'request_failed', route: '/api/screenplays' },
    ],
    [
      'the method',
      { event: 'request_failed', method: 'GET' },
      { event: 'request_failed', method: 'POST' },
    ],
    ['the event', { event: 'request_failed' }, { event: 'auth_request_failed' }],
  ])('separates faults that differ by %s', (_label, first, second) => {
    expect(fingerprintError(described(), first)).not.toBe(fingerprintError(described(), second));
  });

  it('separates two bugs that share a class and a route by their throw site', () => {
    // Without the stack frame these would merge, and one bug would hide behind the other's count.
    const context = { event: 'request_failed', route: '/api/projects' };
    expect(fingerprintError(described({ stack: 'at listProjects (a.ts:10)' }), context)).not.toBe(
      fingerprintError(described({ stack: 'at renameProject (b.ts:20)' }), context),
    );
  });

  it('ignores the client route, so attacker-controlled input cannot multiply rows', () => {
    /*
     * **The property that makes it safe to record an unauthenticated header here at all.** The
     * client route is browser-supplied and unbounded in variety. If it were part of a fault's
     * identity, a caller could spray a thousand values at one fault and get a thousand rows,
     * breaking the single bound this table's design rests on -- so it is recorded as a detail of
     * the latest occurrence, like the request id and the actor, and never as identity.
     */
    const base = { event: 'request_failed', route: '/api/projects' };
    expect(fingerprintError(described(), { ...base, clientRoute: '/projects' })).toBe(
      fingerprintError(described(), { ...base, clientRoute: '/account' }),
    );
  });

  it('ignores the request id and the actor for the same reason', () => {
    // Both also vary per occurrence; either in the identity would make every single request its
    // own row, which is the per-request table this design deliberately is not.
    const base = { event: 'request_failed', route: '/api/projects' };
    expect(fingerprintError(described(), { ...base, requestId: 'req-1', userId: 'a' })).toBe(
      fingerprintError(described(), { ...base, requestId: 'req-2', userId: 'b' }),
    );
  });

  it('fits the column', () => {
    // `fingerprint` is varchar(64); a value longer than that would fail the insert at runtime.
    expect(fingerprintError(described(), { event: 'request_failed' })).toHaveLength(64);
  });
});

describe('createPostgresErrorEventRecorder', () => {
  it('upserts, so a repeated fault increments rather than inserting again', async () => {
    const query: QueryMock = vi.fn(async () => ({ rowCount: 1 }));
    createPostgresErrorEventRecorder(fakePool(query)).record(described({ code: '40P01' }), {
      event: 'request_failed',
      method: 'POST',
      route: '/api/projects',
    });
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    const [sql, values] = query.mock.calls[0]!;
    expect(sql).toContain('on conflict (fingerprint) do update');
    expect(sql).toContain('occurrences = error_events.occurrences + 1');
    expect(values![1]).toBe('request_failed');
    expect(values![2]).toBe('Error');
    expect(values![3]).toBe('40P01');
    expect(values![4]).toBe('POST');
    expect(values![5]).toBe('/api/projects');
  });

  it("records the cause's code when a wrapper has none, so the column is queryable", () => {
    /*
     * The defect a real row exposed. A repository rethrows a `pg` failure with context, so the
     * SQLSTATE lives on the cause -- and the first version recorded `error_code = null` for a
     * deadlock whose cause carried `40P01`. `where error_code = '40P01'`, the obvious query and the
     * whole reason this column exists apart from `sample`, would not have found it.
     */
    const query: QueryMock = vi.fn(async () => ({ rowCount: 1 }));
    createPostgresErrorEventRecorder(fakePool(query)).record(
      described({ cause: { code: '40P01', name: 'error' }, message: 'Could not save' }),
      { event: 'request_failed' },
    );
    expect(query.mock.calls[0]![1]![3]).toBe('40P01');
  });

  it('prefers the outer code when the error has one of its own', () => {
    const query: QueryMock = vi.fn(async () => ({ rowCount: 1 }));
    createPostgresErrorEventRecorder(fakePool(query)).record(
      described({ cause: { code: '40P01', name: 'error' }, code: 'ECONNREFUSED' }),
      { event: 'request_failed' },
    );
    expect(query.mock.calls[0]![1]![3]).toBe('ECONNREFUSED');
  });

  it('records the screen for the latest occurrence', () => {
    const query: QueryMock = vi.fn(async () => ({ rowCount: 1 }));
    createPostgresErrorEventRecorder(fakePool(query)).record(described(), {
      clientRoute: '/projects/$projectId/screenplays/$screenplayId',
      event: 'request_failed',
    });
    const [sql, values] = query.mock.calls[0]!;
    expect(values![9]).toBe('/projects/$projectId/screenplays/$screenplayId');
    expect(sql).toContain('last_client_route = excluded.last_client_route');
  });

  it('records the request id and the acting account for the latest occurrence', () => {
    const query: QueryMock = vi.fn(async () => ({ rowCount: 1 }));
    createPostgresErrorEventRecorder(fakePool(query)).record(described(), {
      event: 'request_failed',
      requestId: 'req-42',
      userId: 'writer-1',
    });
    const values = query.mock.calls[0]![1]!;
    expect(values[7]).toBe('req-42');
    expect(values[8]).toBe('writer-1');
  });

  it('stores nulls, not undefined, when there is no actor or request id', () => {
    // An unauthenticated 500 has no actor to name. `undefined` would be sent as the literal string
    // by some drivers; `null` is what the nullable column means.
    const query: QueryMock = vi.fn(async () => ({ rowCount: 1 }));
    createPostgresErrorEventRecorder(fakePool(query)).record(described(), {
      event: 'request_failed',
    });
    const values = query.mock.calls[0]![1]!;
    expect(values[7]).toBeNull();
    expect(values[8]).toBeNull();
  });

  it('overwrites the request id and actor on a repeat, so they describe the latest occurrence', () => {
    const query: QueryMock = vi.fn(async () => ({ rowCount: 1 }));
    createPostgresErrorEventRecorder(fakePool(query)).record(described(), {
      event: 'request_failed',
      requestId: 'req-1',
    });
    const [sql] = query.mock.calls[0]!;
    expect(sql).toContain('last_request_id = excluded.last_request_id');
    expect(sql).toContain('last_user_id = excluded.last_user_id');
  });

  it('writes the description verbatim, adding nothing of its own', () => {
    // The sample must be the same bytes that were logged: already bounded, already scrubbed. If
    // this module enriched it, the table could hold something the log line did not.
    const query: QueryMock = vi.fn(async () => ({ rowCount: 1 }));
    const payload = described({ code: 'ECONNREFUSED', message: 'connect refused' });
    createPostgresErrorEventRecorder(fakePool(query)).record(payload, {
      event: 'request_failed',
    });
    expect(JSON.parse(query.mock.calls[0]![1]![6] as string)).toEqual(payload);
  });

  it('returns before the write resolves, so a failed request never waits on it', () => {
    /*
     * The property that keeps a slow database from turning a 500 into a timeout. `record` returns
     * `void`, so this is enforced by the type as well -- there is nothing a caller could await.
     */
    let settle: (() => void) | undefined;
    const query: QueryMock = vi.fn(
      async () => new Promise((resolve) => (settle = () => resolve({ rowCount: 1 }))),
    );
    const recorder = createPostgresErrorEventRecorder(fakePool(query));
    expect(recorder.record(described(), { event: 'request_failed' })).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(1);
    settle?.();
  });

  it('never rejects when the write fails, and reports it instead', async () => {
    /*
     * The failure that matters most: the 500 being recorded is often *caused* by the database, so
     * this write fails exactly when it is most needed. An unhandled rejection on a floating promise
     * can take a Node process down -- the failure mode
     * `progress/collaboration-offline-durable.md` records for Hocuspocus's `onChange` -- so this
     * must swallow and report, never escalate.
     */
    const failure = new Error('too many connections');
    const query: QueryMock = vi.fn(async () => Promise.reject(failure));
    const onRecordFailure = vi.fn();
    const unhandled = vi.fn();
    process.once('unhandledRejection', unhandled);

    expect(() =>
      createPostgresErrorEventRecorder(fakePool(query), { onRecordFailure }).record(described(), {
        event: 'request_failed',
      }),
    ).not.toThrow();

    await vi.waitFor(() => expect(onRecordFailure).toHaveBeenCalledWith(failure));
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
    process.off('unhandledRejection', unhandled);
  });

  it('does not require a failure callback at all', async () => {
    // Absent callback must still swallow, or an app wired without one crashes on the first
    // database hiccup.
    const query: QueryMock = vi.fn(async () => Promise.reject(new Error('down')));
    expect(() =>
      createPostgresErrorEventRecorder(fakePool(query)).record(described(), {
        event: 'request_failed',
      }),
    ).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
  });

  describe('sweep', () => {
    it('bounds the table by both age and row count', async () => {
      const query: QueryMock = vi.fn(async () => ({ rowCount: 7 }));
      const result = await createPostgresErrorEventRecorder(fakePool(query)).sweep();
      const [sql, values] = query.mock.calls[0]!;
      expect(sql).toContain('delete from error_events');
      // Age alone would let one bad release invent thousands of fresh fingerprints; the row cap
      // alone would keep ancient faults forever. Both, or neither bound holds.
      expect(sql).toContain('last_seen < now() -');
      expect(sql).toContain('offset $2');
      expect(values).toEqual(['90', 5000]);
      expect(result).toEqual({ deleted: 7 });
    });

    it('reports zero rather than undefined when the driver gives no count', async () => {
      const query: QueryMock = vi.fn(async () => ({ rowCount: null }));
      expect(await createPostgresErrorEventRecorder(fakePool(query)).sweep()).toEqual({
        deleted: 0,
      });
    });
  });
});
