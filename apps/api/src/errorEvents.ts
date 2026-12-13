import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { DescribedError } from './errorDescription.js';

/**
 * Records production errors into `error_events`, aggregated by fingerprint.
 *
 * **What this is and is not.** It is a queryable index of what is breaking and how often. It is
 * *not* the log: stdout is, and that ordering is deliberate rather than incidental. The errors most
 * worth capturing include the ones where Postgres is itself the fault -- pool exhaustion, the
 * advisory-lock deadlock this project has already had, a statement timeout -- and in exactly those
 * cases a database write fails too. A recorder that were the primary record would lose precisely
 * the incidents it existed for. So every call here is best-effort on top of a log line that has
 * already been written.
 *
 * Three properties make that safe, and each is tested:
 *
 *  1. **Never awaited on the request path.** `record` returns `void` and is called without `await`
 *     from the error handler. A slow or hanging database cannot turn a 500 into a timeout, and a
 *     request that already failed does not fail more slowly because of bookkeeping.
 *  2. **Never throws, and never rejects.** A failed insert is swallowed. The thing it must not do
 *     is reject on a floating promise, which in Node is an unhandled rejection and can take the
 *     process down -- the exact failure mode `progress/collaboration-offline-durable.md` records
 *     for Hocuspocus's `onChange`.
 *  3. **Never recurses.** Its own failure is reported through the injected `onRecordFailure`
 *     callback, not by throwing into the error handler that called it.
 */

/**
 * How many distinct error shapes to keep. Reached only by a codebase with thousands of distinct
 * faults, which would be its own emergency -- the cap exists because "bounded in principle" is not
 * the same as bounded, and this project has already been bitten by a table nobody pruned (the
 * unpruned 622 KB checkpoint rows in `progress/collaboration-offline-durable.md`).
 */
export const MAX_ERROR_EVENT_ROWS = 5_000;

/** How long a fault nobody has seen is kept. Long enough to cover a quiet release cycle. */
export const ERROR_EVENT_RETENTION_DAYS = 90;

export interface ErrorEventContext {
  readonly event: string;
  readonly method?: string | undefined;
  readonly route?: string | undefined;
  /**
   * Fastify's own `request.id`, which it also puts on every request log line as `reqId`. This is
   * the join key: the row says a fault exists and how often, and the log line for this particular
   * occurrence has the rest -- the resolved URL, the client address, the timing. Per-process and
   * reset by a restart, so it identifies an occurrence within a deploy rather than forever.
   */
  readonly requestId?: string | undefined;
  /**
   * The account that hit this fault **most recently**, not every account that has.
   *
   * One row per fault is what keeps this table bounded, so there is room for one actor, and the
   * latest is the useful one -- it is the occurrence whose surroundings can still be checked.
   * Breadth ("how many people are affected") is deliberately not answered here; the counter answers
   * "how often", and the log lines answer the rest.
   *
   * Stored behind `on delete set null`, which is what makes keeping it compatible with the
   * account-deletion promise: deleting an account clears it from this table automatically rather
   * than relying on a purge step somebody has to remember.
   */
  readonly userId?: string | undefined;
  /**
   * The screen the most recent occurrence came from, from the browser's `x-client-route` header.
   *
   * **Deliberately absent from `fingerprintError` below.** It is client-supplied and therefore
   * unbounded in variety; including it in a fault's identity would let a caller multiply rows at
   * will, breaking the one property that keeps this table small.
   */
  readonly clientRoute?: string | undefined;
}

export interface ErrorEventRecorder {
  /**
   * Fire-and-forget by design: returns `void`, not a promise, so a caller physically cannot await
   * it and no `void`-prefixed call site is needed to express that.
   */
  record(described: DescribedError, context: ErrorEventContext): void;
  /** Deletes faults past the retention window and trims to the row cap. */
  sweep(): Promise<{ deleted: number }>;
}

/**
 * The identity of a *fault*, not of an occurrence.
 *
 * The top stack frame is included because two unrelated bugs can raise the same error class on the
 * same route, and merging them would hide one behind the other's counter. It stays bounded: a
 * codebase has finitely many throw sites. Everything that varies per request -- ids, timestamps,
 * messages -- is excluded, which is what makes a repeated fault land on one row.
 */
/**
 * The error's own code, or its cause's.
 *
 * **A wrapped error is the common real shape, and reading only the outer `code` made the queryable
 * column useless for it.** A repository rethrows a `pg` failure with context, so the SQLSTATE lives
 * on the cause: the first version of this table recorded `error_code = null` for a deadlock whose
 * cause carried `40P01`, which means `where error_code = '40P01'` -- the obvious query, and the
 * reason the column is separate from `sample` at all -- would not have found it.
 */
function queryableCode(described: DescribedError): string | undefined {
  return described.code ?? described.cause?.code;
}

export function fingerprintError(described: DescribedError, context: ErrorEventContext): string {
  const topFrame = described.stack?.split(' | ')[0] ?? '';
  const identity = [
    context.event,
    described.name,
    queryableCode(described) ?? '',
    context.method ?? '',
    context.route ?? '',
    topFrame,
  ].join(' ');
  return createHash('sha256').update(identity).digest('hex').slice(0, 64);
}

export interface CreateErrorEventRecorderOptions {
  /**
   * Called when the recorder's own write fails. Injected rather than logged directly so this
   * module cannot reach for the logger that is already reporting the error it was handed -- and so
   * a test can observe that a failed write is noticed rather than silently dropped.
   */
  readonly onRecordFailure?: ((error: unknown) => void) | undefined;
}

export function createPostgresErrorEventRecorder(
  pool: Pool,
  options: CreateErrorEventRecorderOptions = {},
): ErrorEventRecorder {
  const { onRecordFailure } = options;

  return {
    record(described, context) {
      const fingerprint = fingerprintError(described, context);
      /*
       * `on conflict do update` is what keeps this bounded: the ten-thousandth occurrence of a
       * fault is an increment, not a row. `sample` is overwritten with the most recent description
       * rather than kept as the first -- when a fault is being investigated, the latest occurrence
       * is the one whose surroundings can still be checked.
       */
      pool
        .query(
          `insert into error_events
             (fingerprint, event, error_name, error_code, method, route, sample,
              last_request_id, last_user_id, last_client_route)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           on conflict (fingerprint) do update set
             occurrences = error_events.occurrences + 1,
             last_seen = now(),
             sample = excluded.sample,
             last_request_id = excluded.last_request_id,
             last_user_id = excluded.last_user_id,
             last_client_route = excluded.last_client_route`,
          [
            fingerprint,
            context.event,
            described.name,
            queryableCode(described) ?? null,
            context.method ?? null,
            context.route ?? null,
            JSON.stringify(described),
            context.requestId ?? null,
            context.userId ?? null,
            context.clientRoute ?? null,
          ],
        )
        .catch((error: unknown) => {
          // Swallowed on purpose. The log line this error was already written to is the record
          // that matters, so failing here must not escalate. Reported through the callback so it is
          // visible rather than silent, and never rethrown.
          onRecordFailure?.(error);
        });
    },

    async sweep() {
      /*
       * Two bounds in one statement, because they answer different risks: the retention window
       * drops faults nobody has seen in a long time, and the row cap drops the least recently seen
       * beyond the cap however recent they are. The cap is what makes this table's size
       * independent of how many distinct faults a bad release invents.
       */
      const result = await pool.query(
        `delete from error_events
          where last_seen < now() - ($1 || ' days')::interval
             or fingerprint in (
               select fingerprint from error_events
               order by last_seen desc
               offset $2
             )`,
        [String(ERROR_EVENT_RETENTION_DAYS), MAX_ERROR_EVENT_ROWS],
      );
      return { deleted: result.rowCount ?? 0 };
    },
  };
}
