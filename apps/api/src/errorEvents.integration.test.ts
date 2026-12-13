import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createIntegrationDatabase,
  createIntegrationPool,
  dropIntegrationTestDatabase,
  planIntegrationTestDatabase,
  runIntegrationMigrations,
} from './integrationTestDatabase.js';
import {
  createPostgresErrorEventRecorder,
  ERROR_EVENT_RETENTION_DAYS,
  type ErrorEventRecorder,
} from './errorEvents.js';

/**
 * `errorEvents.ts` against a real, migrated Postgres database.
 *
 * This layer earns its own suite because every interesting property of this module is a property of
 * its SQL, and a fake pool proves none of them: that the upsert actually increments rather than
 * raising a duplicate-key error, that `jsonb` round-trips the description, and that the sweep's two
 * bounds -- an interval built from a parameter, and a row cap expressed as `offset` over an ordered
 * subquery -- do what they read as doing. Both sweep branches were wrong-until-executed in the
 * sense that neither had ever run before this file existed.
 *
 * Follows `accountPurge.integration.test.ts`'s pattern: one throwaway database per suite run,
 * migrated with the project's own tooling, dropped afterwards, and skipped entirely without
 * `TEST_DATABASE_URL`.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const planned = adminUrl ? planIntegrationTestDatabase(adminUrl) : undefined;
const databaseUrl = planned?.databaseUrl;
let admin: Pool | undefined;
let pool: Pool | undefined;
let recorder: ErrorEventRecorder | undefined;
let databaseCreated = false;

/**
 * Waits until the recorder's write has actually landed.
 *
 * **A single microtask tick is not enough, and assuming it was produced a genuinely misleading
 * suite**: `record` is fire-and-forget by design (it returns `void` so a failed request cannot wait
 * on it), so the insert is still in flight when the call returns, and a real database round trip
 * does not complete within one `setImmediate`. The first version of this file used one, which both
 * read rows before they existed *and* let a late write from one test leak past the `afterEach`
 * cleanup into the next -- one assertion saw three rows where two were expected, caused entirely by
 * the test harness rather than the code.
 *
 * Polling is the honest way to observe a deliberately unawaitable effect.
 */
async function waitForRowCount(expected: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const result = await pool!.query<{ count: string }>('select count(*) from error_events');
      expect(Number(result.rows[0]!.count)).toBe(expected);
    },
    { interval: 10, timeout: 5_000 },
  );
}

/**
 * Waits until one fault's counter reaches `expected`.
 *
 * **Row count is the wrong predicate when several occurrences share a fingerprint.** The first
 * upsert creates the row, so `waitForRowCount(1)` is already satisfied while the second and third
 * are still in flight -- which is exactly how a test asserting three occurrences read two. The
 * counter is the only predicate that tells "a write landed" apart from "every write landed".
 */
async function waitForOccurrences(expected: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const result = await pool!.query<{ occurrences: number }>(
        'select occurrences from error_events',
      );
      expect(result.rows[0]?.occurrences).toBe(expected);
    },
    { interval: 10, timeout: 5_000 },
  );
}

/** Deletes every row and waits until nothing is in flight, so no write can cross into a sibling. */
async function clearErrorEvents(): Promise<void> {
  await pool!.query('delete from error_events');
  await waitForRowCount(0);
}

describe.skipIf(!databaseUrl)('Error events (PostgreSQL)', () => {
  beforeAll(async () => {
    admin = createIntegrationPool({ connectionString: adminUrl });
    await createIntegrationDatabase(admin, planned!.databaseName);
    databaseCreated = true;
    await runIntegrationMigrations(databaseUrl!);
    pool = createIntegrationPool({ connectionString: databaseUrl });
    recorder = createPostgresErrorEventRecorder(pool);
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
    if (admin && databaseCreated) {
      await dropIntegrationTestDatabase(admin, planned!.databaseName);
    }
    await admin?.end();
  });

  afterEach(async () => {
    await clearErrorEvents();
  });

  async function rows() {
    const result = await pool!.query<{
      error_code: string | null;
      error_name: string;
      fingerprint: string;
      last_client_route: string | null;
      last_user_id: string | null;
      occurrences: number;
      route: string | null;
      sample: Record<string, unknown>;
    }>('select * from error_events order by last_seen desc');
    return result.rows;
  }

  it('records a fault once and counts repeats against the same row', async () => {
    const described = { code: '40P01', message: 'deadlock detected', name: 'error' };
    const context = { event: 'request_failed', method: 'POST', route: '/api/screenplays/:id' };

    for (let occurrence = 0; occurrence < 5; occurrence += 1) {
      recorder!.record(described, context);
    }
    // One row, whose counter must reach five -- so this waits on the counter, not the row count.
    await waitForOccurrences(5);

    const recorded = await rows();
    // Five occurrences, one row: the property the whole table shape exists for. A per-request
    // table would have five rows here and fifty thousand during an incident.
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      error_code: '40P01',
      error_name: 'error',
      occurrences: 5,
      route: '/api/screenplays/:id',
    });
  });

  it('round-trips the description through jsonb unchanged', async () => {
    const described = {
      code: 'ECONNREFUSED',
      message: 'connect ECONNREFUSED 127.0.0.1:5432',
      name: 'Error',
      stack: 'at connect (db.ts:1:1) | at query (db.ts:2:2)',
    };
    recorder!.record(described, { event: 'request_failed', route: '/api/projects' });
    await waitForRowCount(1);

    const recorded = await rows();
    // Verbatim: the sample must be the same bytes that were logged, since the log line is what the
    // scrubbing and the length caps were applied to.
    expect(recorded[0]!.sample).toEqual(described);
  });

  it('keeps two distinct faults apart', async () => {
    recorder!.record({ code: '40P01', name: 'error' }, { event: 'request_failed', route: '/a' });
    recorder!.record({ code: '23505', name: 'error' }, { event: 'request_failed', route: '/a' });
    await waitForRowCount(2);
    expect(await rows()).toHaveLength(2);
  });

  it('records the screen, and does not let it multiply rows', async () => {
    /*
     * **The property that makes it safe to record attacker-controlled input here.** The client
     * route is not part of a fault's fingerprint, so a caller spraying different values at one
     * fault updates one row rather than creating a row per value -- which would break the single
     * bound this table's whole design rests on.
     */
    const screens = ['/projects', '/projects/$projectId', '/account'];
    for (const [index, clientRoute] of screens.entries()) {
      recorder!.record({ name: 'Error' }, { clientRoute, event: 'request_failed' });
      /*
       * Sequenced on purpose, one write at a time. `record` is deliberately unawaitable and the
       * pool opens up to ten connections, so three concurrent upserts on one fingerprint land in
       * whatever order the pool hands them out -- which leaves "the latest screen wins"
       * unassertable, and made the counter assertion below race the writes it was counting.
       * Waiting for the counter after each call is what gives these writes a defined order.
       */
      await waitForOccurrences(index + 1);
    }

    const recorded = await rows();
    // Still one row, which is the property under test: three screens, one fault.
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.occurrences).toBe(3);
    // The most recent screen, like the request id and the actor beside it.
    expect(recorded[0]!.last_client_route).toBe('/account');
  });

  it('clears the acting account when that account is deleted', async () => {
    /*
     * **The property that keeps this table compatible with the data-retention promise.** An error
     * shape needs no owner to be diagnosable, but a stale account reference sitting in the primary
     * database -- and therefore in its backups and PITR window -- would make
     * `progress/account-deletion-backend.md`'s promise false. `on delete set null` handles it in
     * the schema rather than relying on a purge step somebody has to remember to write.
     */
    const userId = `writer-${Date.now()}`;
    await pool!.query(
      `insert into "user" (id, name, email, email_verified, created_at, updated_at)
       values ($1, 'Writer', $2, true, now(), now())`,
      [userId, `${userId}@example.test`],
    );
    recorder!.record({ name: 'Error' }, { event: 'request_failed', userId });
    await waitForRowCount(1);
    expect((await rows())[0]!.last_user_id).toBe(userId);

    await pool!.query('delete from "user" where id = $1', [userId]);

    // The row survives -- the fault is still worth knowing about -- but the account is gone.
    const after = await rows();
    expect(after).toHaveLength(1);
    expect(after[0]!.last_user_id).toBeNull();
  });

  describe('sweep', () => {
    it('deletes a fault nobody has seen inside the retention window, and keeps a recent one', async () => {
      recorder!.record({ name: 'Recent' }, { event: 'request_failed' });
      recorder!.record({ name: 'Ancient' }, { event: 'request_failed' });
      await waitForRowCount(2);
      await pool!.query(
        `update error_events set last_seen = now() - ($1 || ' days')::interval
          where error_name = 'Ancient'`,
        [String(ERROR_EVENT_RETENTION_DAYS + 10)],
      );

      expect(await recorder!.sweep()).toEqual({ deleted: 1 });
      expect((await rows()).map((row) => row.error_name)).toEqual(['Recent']);
    });

    it('keeps a fault that is old but still inside the window', async () => {
      // The boundary in the other direction: a sweep that deleted this would discard a fault that
      // is still worth seeing, which is worse than keeping a stale row.
      recorder!.record({ name: 'JustInside' }, { event: 'request_failed' });
      await waitForRowCount(1);
      await pool!.query(`update error_events set last_seen = now() - ($1 || ' days')::interval`, [
        String(ERROR_EVENT_RETENTION_DAYS - 1),
      ]);

      expect(await recorder!.sweep()).toEqual({ deleted: 0 });
      expect(await rows()).toHaveLength(1);
    });

    it('trims to the row cap, keeping the most recently seen', async () => {
      /*
       * The cap's own branch, which the retention test cannot reach: these rows are all recent, so
       * only the `offset` clause can remove any of them. Driven against a deliberately tiny cap
       * through raw SQL -- the production cap is 5,000, and inserting that many rows to prove an
       * `offset` works would be a slow test that proved the same thing.
       */
      await pool!.query(
        `insert into error_events (fingerprint, event, error_name, sample, last_seen)
         select 'f' || g, 'request_failed', 'Error', '{}'::jsonb, now() - (g || ' minutes')::interval
           from generate_series(1, 10) g`,
      );
      const result = await pool!.query(
        `delete from error_events
          where last_seen < now() - ($1 || ' days')::interval
             or fingerprint in (
               select fingerprint from error_events order by last_seen desc offset $2
             )`,
        [String(ERROR_EVENT_RETENTION_DAYS), 3],
      );

      expect(result.rowCount).toBe(7);
      expect((await rows()).map((row) => row.fingerprint)).toEqual(['f1', 'f2', 'f3']);
    });
  });
});
