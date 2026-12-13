/**
 * Turns an unknown thrown value into a bounded, structured description safe to log.
 *
 * **The problem this fixes.** Every error site in this service logged
 * `{ err: error instanceof Error ? error.name : 'UnknownError' }` and nothing else. For a `pg`
 * error that name is literally the string `error`; for most application errors it is `Error`. So a
 * deadlock (SQLSTATE `40P01`, which this project has already had -- see
 * `progress/revision-lock-deadlock.md`), a pool timeout, a constraint violation and a null
 * dereference all produced the same line: `Request failed`. Fastify's own request log supplies the
 * route and status, so an operator could see *that* something 500'd and never *what*. The first
 * production incident would have been diagnosed from those lines.
 *
 * **Why the original was written that way, and why that instinct was right.** An error object can
 * carry request content -- `pg`'s `detail` on a unique violation reads
 * `Key (email)=(someone@example.com) already exists.`, and a screenplay's text must never reach the
 * logs. Logging the whole error object would leak exactly that. The mistake was not the caution; it
 * was that discarding everything also discarded the fields that cannot contain user content.
 *
 * So this is an **allowlist, not a redaction pass**: a field appears here only because it has been
 * established to carry schema identifiers, error codes, or code locations rather than data. Adding
 * a field is a deliberate act, and anything unrecognized is simply absent rather than passed
 * through. That is the same discipline `app.ts`'s `logStripeRequestFailure` already applies to
 * Stripe's errors -- "log a bounded, structured description, never the raw error object" --
 * generalized to every other error this service can throw.
 */

/**
 * `pg`'s error fields that are safe to log, verified field by field against the installed
 * `pg-protocol` parser (`dist/parser.js`, which assigns all seventeen from the server's error
 * response) rather than from memory:
 *
 *  - `severity` -- `ERROR`, `FATAL`, `PANIC`.
 *  - `code` -- the SQLSTATE. **The single most valuable field here**: `40P01` is a deadlock, `23505`
 *    a unique violation, `57014` a statement timeout, `53300` too many connections. Each one points
 *    at a different cause and a different fix.
 *  - `schema`, `table`, `column`, `dataType`, `constraint` -- identifiers from the schema. These
 *    name the object involved; none of them is a value from a row.
 *  - `routine` -- the Postgres C function that raised it (`_bt_check_unique`), which distinguishes
 *    causes that share a SQLSTATE.
 *
 * **Deliberately excluded, each because it can carry row data or SQL text**, and this list is
 * recorded so a later reader does not assume they were merely forgotten:
 *
 *  - `detail` -- interpolates the offending values (`Key (email)=(…) already exists.`).
 *  - `hint` -- Postgres composes these freely and they can quote values.
 *  - `internalQuery` -- the SQL text of an internal query.
 *  - `where` -- the PL/pgSQL context stack, which can include values.
 *  - `position` / `internalPosition` / `file` / `line` -- safe, but they locate a character offset
 *    in a statement or a line in Postgres's own C source, which has never helped diagnose an
 *    application fault. Left out as noise rather than as a hazard.
 */
const POSTGRES_SAFE_FIELDS = [
  'severity',
  'code',
  'schema',
  'table',
  'column',
  'dataType',
  'constraint',
  'routine',
] as const;

/**
 * Error classes whose `message` echoes the input that caused them, so the message is dropped while
 * the class name is kept.
 *
 * `message` is otherwise the most useful single field and is included by default -- a `TypeError`
 * reading `Cannot read properties of undefined (reading 'blocks')` is the whole diagnosis. The two
 * named here are the classes where that is not safe:
 *
 *  - `ZodError` -- its message is a JSON dump of every issue, including the offending values. A
 *    screenplay failing validation would put its text in the log. (These are answered as 400 before
 *    the 500 path, so this is defence for a `ZodError` thrown somewhere other than a route handler.)
 *  - `SyntaxError` -- `JSON.parse` quotes the input around the failure, so a malformed request body
 *    lands in the message.
 *
 * A denylist rather than an allowlist here, and the asymmetry with the field handling above is
 * deliberate: error *classes* are open-ended (every dependency can add one), so an allowlist would
 * silently drop the message of every class nobody thought to name, which is the failure this module
 * exists to fix. Error *fields* on a known class are a closed set, so an allowlist is affordable
 * there. The cost of this choice is that a new dependency could introduce an input-echoing message;
 * the length cap below bounds that, and `message` for a class not listed here is reviewed when it
 * first appears in a log rather than assumed.
 */
const INPUT_ECHOING_ERROR_NAMES: ReadonlySet<string> = new Set(['ZodError', 'SyntaxError']);

/**
 * Every Stripe SDK error class is treated as input-echoing.
 *
 * Not a guess: this repository already established it twice. `app.ts`'s `logStripeRequestFailure`
 * records that `.message` and `.raw` "can echo request content back", which is why it logs six
 * named structured fields instead; and the webhook route notes that a thrown
 * `StripeSignatureVerificationError` "carries the raw header and payload it failed to verify".
 *
 * Matched by name prefix rather than by `instanceof` so this module stays free of a Stripe import --
 * it is used by the account-purge CLI and other paths that have no billing dependency - and so a
 * Stripe error class added in a future SDK version is covered the day it appears rather than the
 * day somebody remembers to list it. Nothing is lost by the breadth: the billing paths that need
 * Stripe's detail already extract it through their own allowlist.
 */
function echoesInput(name: string): boolean {
  return INPUT_ECHOING_ERROR_NAMES.has(name) || name.startsWith('Stripe');
}

/**
 * Credential shapes scrubbed out of any string this module logs.
 *
 * **This exists because including `message` at all reverses a deliberate earlier decision**, and
 * that decision had a real concern behind it rather than mere caution: an error message is composed
 * by whoever threw it, so a library is free to interpolate a connection string -- password included
 * -- or a signing secret into one. `app.test.ts` encoded exactly that worry, asserting a thrown
 * message named `do-not-leak-connection-string` never reached the log.
 *
 * Suppressing every message answers that by making production undiagnosable, which is the defect
 * this module was written to fix. Scrubbing the shapes that are actually secret answers it without
 * that cost. Each pattern below matches a credential *format*, not content:
 *
 *  - a Postgres/Redis style URL with embedded credentials -- the `://user:password@host` part is
 *    what matters, so the whole URL goes;
 *  - Stripe's own key and signing-secret prefixes, which are documented and unmistakable;
 *  - `Bearer <token>` and JWT triples, the two shapes session and webhook tokens take here.
 *
 * This is a targeted secret scrubber, **not** a general content redactor. It cannot and does not
 * try to recognize a writer's screenplay text; that is handled by withholding the message of
 * input-echoing classes, by the length cap, and by not interpolating content into messages in the
 * first place (`packages/screenplay`'s `deriveCharacters` was changed in this slice for that
 * reason). Those three together are the protection; this list only closes the credential case.
 */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]*@[^\s]*/gi,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]+/g,
  /\bwhsec_[A-Za-z0-9+/=]+/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\beyJ[A-Za-z0-9._-]{10,}/g,
];

function scrubCredentials(value: string): string {
  let scrubbed = value;
  for (const pattern of CREDENTIAL_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, '[redacted]');
  }
  return scrubbed;
}

/** Long enough for a real diagnosis, short enough that no field can carry a document. */
const MAX_MESSAGE_LENGTH = 300;
/**
 * Stack frames kept. A stack is code locations -- file, function, line -- not data, which is why it
 * is safe to log in full; it is truncated only because the deepest frames are framework internals
 * that repeat on every error and would dominate the log line. Eight reaches application code from
 * any realistic throw site.
 */
const MAX_STACK_FRAMES = 8;

/**
 * Scrub first, then bound. The order matters: truncating first could cut a credential in half and
 * leave the front of it in place, past the point where a pattern would still match.
 */
function truncate(value: string, limit: number): string {
  const scrubbed = scrubCredentials(value);
  return scrubbed.length <= limit ? scrubbed : `${scrubbed.slice(0, limit)}…`;
}

/**
 * Only lines that are genuinely stack frames.
 *
 * **Selecting frames rather than skipping a header is the whole point, and the earlier version got
 * this wrong in a way that leaked.** A stack begins with `Name: message` and then its frames, so
 * dropping the first line looks equivalent -- until the message spans several lines. A `ZodError`'s
 * message is a multi-line JSON dump of every issue, so skipping one line left the rest of that JSON
 * sitting in the `stack` field: `message` was correctly withheld for the class and then handed back
 * through the next field along. A custom refinement message carrying a writer's text
 * (`bad value: <their text>`) reached the log that way, which is exactly the leak
 * `INPUT_ECHOING_ERROR_NAMES` exists to prevent.
 *
 * Found by reading a real startup-failure line, not by a test -- the suite only exercised Zod's
 * built-in issues, and those happen not to embed the offending value.
 *
 * `at ` is the discriminator: V8 writes every frame as `    at fn (file:line:col)`, and nothing in
 * a message head takes that form. A value with no frames at all yields `undefined` rather than a
 * `stack` field that contains no stack.
 */
const STACK_FRAME = /^\s*at\s/;

function describeStack(stack: string | undefined): string | undefined {
  if (stack === undefined) return undefined;
  const frames = stack
    .split('\n')
    .filter((line) => STACK_FRAME.test(line))
    .slice(0, MAX_STACK_FRAMES)
    .map((line) => line.trim());
  return frames.length > 0 ? scrubCredentials(frames.join(' | ')) : undefined;
}

export interface DescribedError {
  readonly name: string;
  readonly message?: string | undefined;
  readonly code?: string | undefined;
  readonly statusCode?: number | undefined;
  readonly stack?: string | undefined;
  readonly severity?: string | undefined;
  readonly schema?: string | undefined;
  readonly table?: string | undefined;
  readonly column?: string | undefined;
  readonly dataType?: string | undefined;
  readonly constraint?: string | undefined;
  readonly routine?: string | undefined;
  /** One level of `cause`, described by these same rules. */
  readonly cause?: DescribedError | undefined;
}

export interface DescribeErrorOptions {
  /**
   * Drops `message` regardless of the error's class.
   *
   * For a call site where the error comes from a service this process handed somebody's contact
   * details to -- a transactional-email provider, above all. A mail failure names the recipient in
   * its message as a matter of course (`Resend is down: could not deliver to writer@example.com`),
   * and the class is just `Error`, so the class-based rule cannot see it coming. That is a property
   * of the *call site*, not of the error, which is why it is a parameter rather than another entry
   * in the denylist.
   *
   * `feedback.ts` and the Railway-alert mail path both use it, each with a test that already
   * asserted the provider's message must not be logged before this module existed. `name`, `code`
   * and `stack` still come through, so an operator still learns whether the provider refused the
   * request, timed out, or was unreachable.
   */
  readonly withholdMessage?: boolean | undefined;
}

function describe(error: unknown, depth: number, withholdMessage: boolean): DescribedError {
  if (!(error instanceof Error)) {
    /*
     * A thrown non-Error. The *type* is reported rather than the value: `throw 'a string'` is
     * legal, and that string could be anything, including content. `typeof` names the shape without
     * repeating it, which is enough to tell an operator they are looking at a throw site that needs
     * fixing rather than a real error.
     */
    return { name: `NonError(${typeof error})` };
  }

  const record = error as unknown as Record<string, unknown>;

  /** A field is read only when it holds a non-empty string, so nothing structural reaches the log. */
  const text = (key: string, limit: number): string | undefined => {
    const value = record[key];
    return typeof value === 'string' && value !== '' ? truncate(value, limit) : undefined;
  };

  const postgres: Record<string, string> = {};
  for (const field of POSTGRES_SAFE_FIELDS) {
    if (field === 'code') continue;
    const value = text(field, 120);
    if (value !== undefined) postgres[field] = value;
  }

  const message =
    !withholdMessage && !echoesInput(error.name) && error.message !== ''
      ? truncate(error.message, MAX_MESSAGE_LENGTH)
      : undefined;
  /*
   * `code` is read generically rather than from `pg` alone: Node's own system errors use it
   * (`ECONNREFUSED`, `ETIMEDOUT`, `ERR_MODULE_NOT_FOUND`), and for a failure to reach the database
   * at all that string is the entire diagnosis. Guarded as a string so a numeric or object `code`
   * from some other library cannot smuggle a structure into the log line.
   */
  const code = text('code', 120);
  const statusCode = typeof record.statusCode === 'number' ? record.statusCode : undefined;
  const stack = describeStack(error.stack);
  /*
   * One level of `cause`, and one only. A wrapped error is where the real reason usually lives --
   * a repository method that rethrows with context keeps the SQLSTATE only on the cause -- so
   * dropping it would leave the same gap this module exists to close. Bounded at one level because
   * a cause chain can be arbitrarily long, and a log line that can grow without limit is its own
   * problem.
   */
  const cause =
    depth === 0 && record.cause !== undefined && record.cause !== null
      ? describe(record.cause, depth + 1, withholdMessage)
      : undefined;

  return {
    name: error.name,
    ...postgres,
    ...(cause === undefined ? {} : { cause }),
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
    ...(stack === undefined ? {} : { stack }),
    ...(statusCode === undefined ? {} : { statusCode }),
  };
}

/**
 * **Never log this under the key `err` through Fastify's logger.** Fastify installs
 * `pino.stdSerializers.err` on that one key (`fastify/lib/logger-pino.js`: `err:
 * pino.stdSerializers.err`), which is built for a real `Error` instance: it keeps `type`, `message`
 * and `stack`, flattens `cause` into both of those, and **discards every other field** -- so a
 * described error logged as `err` loses the SQLSTATE, the table, the constraint and the structured
 * cause, which is the entire reason this module exists.
 *
 * That is not a hypothetical. The first version of this work logged `{ err: describeError(error) }`
 * and every test passed, because the tests spied on `request.log.error` and asserted what was
 * *passed in*. Forcing a real 500 against a running server showed the emitted line carrying
 * `"type": "Object"` and no `code` at all. Use `failure`, which Fastify does not serialize, and see
 * `app.test.ts`'s "emits the described error" test, which reads a real log stream rather than a spy.
 */
export const LOGGED_ERROR_KEY = 'failure';

export function describeError(error: unknown, options: DescribeErrorOptions = {}): DescribedError {
  return describe(error, 0, options.withholdMessage === true);
}
