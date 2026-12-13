# Scope: a production 500 that can be diagnosed

Audit finding INF-3 (`audit/05-infrastructure-and-operations.md`): every error site in the API
logged `{ err: error instanceof Error ? error.name : 'UnknownError' }` and nothing else.

For a `pg` error that name is literally the string `error`. For most application errors it is
`Error`. So a deadlock (SQLSTATE `40P01`, which this project has already had --
`progress/revision-lock-deadlock.md`), a pool timeout, a constraint violation and a null
dereference all produced one indistinguishable line: `Request failed`. Fastify's own request log
supplies the route and status, so an operator could see _that_ something 500'd and never _what_.

## Why it was written that way, and why that instinct was right

An error object can carry request content. `pg`'s `detail` on a unique violation reads
`Key (email)=(someone@example.com) already exists.`; a screenplay's text must never reach the logs.
Logging the whole error object leaks exactly that.

The mistake was not the caution. It was that discarding everything also discarded the fields that
_cannot_ contain user content.

## `errorDescription.ts`: an allowlist, not a redaction pass

A field appears because it has been established to carry schema identifiers, error codes or code
locations. Anything unrecognized is absent rather than passed through.

The `pg` fields were verified one by one against the installed `pg-protocol` parser
(`dist/parser.js`, which assigns all seventeen from the server's error response) rather than from
memory. Kept: `severity`, `code`, `schema`, `table`, `column`, `dataType`, `constraint`, `routine`.
Excluded, each for a stated reason: `detail` (interpolates row values), `hint` (can quote values),
`internalQuery` (SQL text), `where` (PL/pgSQL context, can include values), and
`position`/`file`/`line` as noise rather than hazard.

`code` is read generically, not just from `pg`: Node's system errors use it, and for a failure to
reach the database at all `ECONNREFUSED` is the entire diagnosis.

### The `message` decision, which reversed a deliberate earlier one

`message` is the most useful single field -- a `TypeError` reading
`Cannot read properties of undefined (reading 'blocks')` is the whole diagnosis -- and the audit
recommended including it, omitting it only "for error classes known to echo input". Including it at
all reverses the previous policy, so each of that policy's concerns is answered rather than
overridden:

1. **Classes whose message echoes input are denied it.** `ZodError` (a JSON dump of every failing
   value -- a screenplay failing validation would put its text in the log) and `SyntaxError`
   (`JSON.parse` quotes the input). Plus **every `Stripe*` class**, matched by name prefix: this
   repository had already established twice that Stripe's `.message` "can echo request content
   back" and that a thrown `StripeSignatureVerificationError` "carries the raw header and payload
   it failed to verify". Prefix-matching covers an SDK class nobody has listed yet.
2. **Credential shapes are scrubbed** from every string logged -- URLs with embedded credentials,
   Stripe key and `whsec_` prefixes, `Bearer` tokens, JWTs. Scrubbing happens _before_ truncation,
   because cutting first can leave the front of a secret past the point a pattern still matches it.
   This is a targeted secret scrubber, not a general content redactor, and the doc comment says so.
3. **One production path interpolated screenplay content into a message**, found by grepping for it
   rather than assumed absent: `packages/screenplay`'s `deriveCharacters` threw
   `missing entry for '${name}'` -- a character name, which is the writer's content. It no longer
   interpolates the name; the failure is an invariant inside that function's own bookkeeping, so the
   name would not have narrowed the cause.
4. **Length caps** bound any leak to a fragment: 300 characters for a message, 120 per `pg` field,
   8 stack frames.

A denylist for classes but an allowlist for fields, which is asymmetric on purpose: error _classes_
are open-ended (every dependency can add one), so an allowlist would silently drop the message of
every class nobody thought to name -- the exact defect being fixed. Error _fields_ on a known class
are a closed set.

### Two site-specific decisions preserved

`feedback.ts` and the Railway-alert mail path pass `withholdMessage: true`. A mail provider names
the recipient in its failure message as a matter of course, and the class is just `Error`, so no
class-based rule can see it coming -- it is a property of the _call site_. Both paths had tests
asserting the provider's message must not be logged **before this module existed**; those tests
still pass, unchanged in intent.

## What changed at the call sites

All nine sites that logged a bare class name now describe the error: the global 500 handler, the
auth proxy, the Stripe request and webhook paths, the Railway alert mail path, account deletion,
feedback, and both account-purge CLI paths. The global handler also logs the request method and the
route **pattern** (`/api/projects/:id/screenplays`), not the resolved URL -- the resolved path
carries ids, and the pattern is what groups occurrences of one fault.

`server.ts` had its **own** local `describeError` that passed `error.message` through **raw**. It is
gone in favour of the shared one, which is a strict improvement rather than a tidy-up: a startup
failure is often a bad `DATABASE_URL`, and the driver's message can echo that URL, password
included.

## `error_events`: the owner's "store logs in a db", in the shape that survives an incident

The owner asked for logs in the database and said the existing one was fine. Stored as **one row per
distinct fault, not one per request**, and the reasoning matters because the obvious design is worse
in a specific way: a per-request table writes most heavily during an incident, on the very database
that is often the thing failing. When a 500 is _caused_ by Postgres -- pool exhaustion, that
deadlock, a statement timeout -- a per-request insert fails too, losing precisely the records worth
having.

So: **stdout stays the primary record** (Railway retains it, and it cannot fail because the database
is unwell), and this table is a queryable index of what is breaking and how often. Row count is
bounded by distinct faults -- tens -- not by traffic, and an incident firing one fault ten thousand
times bumps a counter.

Three properties make the write safe, each tested:

1. **Never awaited.** `record` returns `void`, so a caller physically cannot await it; a slow
   database cannot turn a 500 into a timeout.
2. **Never rejects.** A failed insert is swallowed and reported through an injected callback. An
   unhandled rejection on a floating promise can take a Node process down -- the failure mode
   `progress/collaboration-offline-durable.md` records for Hocuspocus's `onChange`.
3. **Never recurses** into the handler that called it.

**No `userId`, no request body, no headers.** `sample` holds the already-bounded,
already-scrubbed description -- the same bytes as the log line, no more. Identities are kept out
deliberately: this table is in the primary database, so anything written reaches the backups and the
PITR window, and would have to be purged by account deletion for that promise to stay true. An error
shape needs no owner to be diagnosable.

Bounded two ways by a sweep that rides the existing nightly purge cron (already open on the database;
a second Railway cron service for one `delete` would add a service whose build must produce its own
entry point -- the exact failure this cron shipped with): a 90-day retention window, and a 5,000-row
cap that drops the least recently seen beyond it. Age alone would let one bad release invent
thousands of fresh fingerprints; the cap alone would keep ancient faults forever. The sweep runs
after the purge and outside its error path, so neither job can mask the other, and it is skipped on
`--dry-run`.

## What a row actually contains, and what it does not

Asked directly whether the rows carry enough -- user, page, events -- the answer came from dumping a
real row rather than from the schema. It is good at _what_ broke and _where in the API_, and it was
blind in places:

```json
{
  "event": "request_failed",
  "error_name": "Error",
  "error_code": "40P01",
  "method": "POST",
  "route": "/api/screenplays/:id/revisions",
  "sample": {
    "message": "Could not save the revision",
    "cause": {
      "code": "40P01",
      "table": "document_revisions",
      "routine": "DeadLockReport",
      "severity": "ERROR",
      "message": "deadlock detected",
      "stack": "…"
    }
  },
  "occurrences": 3,
  "last_request_id": "req-42",
  "last_user_id": "usr_9f3c1e",
  "first_seen": "…",
  "last_seen": "…"
}
```

**That dump found a real defect.** `error_code` was `null` -- the SQLSTATE was on the _cause_,
because a repository rethrows a `pg` failure with context, and a wrapped error is the common real
shape. So `where error_code = '40P01'`, the obvious query and the entire reason the column exists
separately from `sample`, would not have found a deadlock. `code` now falls through to the cause,
and the fingerprint uses the same resolved code so one fault does not split on whether it was
wrapped.

**Two columns were added in answer to "who".**

`last_request_id` is Fastify's own `request.id`, which it already writes on every request log line
as `reqId`. It is the join key: the row says a fault exists and how often, and that one request's
log line has the resolved URL, the client address and the timing -- none of which belongs in this
table.

`last_user_id` is the account that hit it most recently, behind **`on delete set null`**. That
constraint is what makes keeping it compatible with the retention promise: deleting an account
clears the reference automatically, in the schema, rather than depending on a purge step somebody
remembers to write. An integration test deletes a real user row and asserts the fault survives while
the reference becomes null. Only the latest account, because one row per fault is what bounds this
table -- it answers "who can I ask about this", not "how many people are affected".

**Still absent, deliberately:**

- **Breadcrumbs -- what the writer was doing before it broke.** That is a Sentry-class feature
  (an event buffer per session, shipped with the error) and is out of proportion to this slice.
- **Email, name, request body, headers.** Excluded on purpose; see the table's own doc comment.

### The screen, added after review

`last_client_route` records the _screen_, which the API route could not: `/api/projects` is read by
the dashboard and from inside a project, and those are the faults hardest to reproduce precisely
because "which screen were you on" was the missing half.

The web app sends it as `x-client-route` from `apiSession.ts`'s `request()` -- the one function every
API call passes through -- reading a module-level value (`apps/web/src/clientRoute.ts`) that a
`router.subscribe('onResolved', ...)` in `main.tsx` keeps current. A module both sides depend on,
rather than importing the router into the network layer: `main.tsx` creates the router and the
router's loaders call the API, so that import would be circular.

A **pattern**, never a resolved path, for the same reason the API records `routeOptions.url`. The
router's own route ids already are patterns (`/projects/$projectId/screenplays/$screenplayId`), so
there is nothing to strip.

**It is unauthenticated, attacker-controlled input, and is treated that way.**
`clientRouteHeader.ts` validates it against a path shape -- not merely a length cap, because a
truncated unknown string is still an unknown string in the column -- and refuses a repeated header,
a URL, a query string, percent-encoding, whitespace, or anything conversational. A bad value becomes
`undefined` rather than an error; the request has already failed, which is why that code is running.

**The property that makes recording it safe at all: it is not part of a fault's fingerprint.** If it
were, a caller could spray a thousand values at one fault and get a thousand rows, breaking the one
bound this table's design rests on. It is recorded like the request id and the actor -- a detail of
the latest occurrence. A unit test and an integration test both pin that: three different screens
against one fault produce one row with `occurrences = 3`.

**Verified in a real browser**, which is the only coverage the router subscription has at all:
`client-route-persistence.spec.ts` signs in for real and asserts the _same_ endpoint reports
`/projects/` from the dashboard and `/projects/$projectId/` from inside a project, with no real id in
either. A wrong subscription event, or reading the first match instead of the leaf, would pass every
unit test in the repository and ship a header that was empty or named the wrong screen.

The trailing slash is the router's own id for an index route, pinned exactly rather than normalized
away -- the value's job is to identify a screen, and the router's id does that unambiguously.
`readClientRoute` allows a trailing slash for exactly this reason. My first version of that spec
expected `/projects` and failed; the code was right and the expectation was wrong.

**One existing test changed, with its intent kept.** `api.test.ts`'s "sets a content-type header only
on requests that carry a body" asserted `not.toHaveProperty('headers')` -- equivalent while
`request()` had nothing to send on a bodyless call, and wrong now that every call carries the client
route. It asserts the absence of _content-type_ instead, which is what it actually meant. A dedicated
test covers the bodyless case directly, because that was the regression the obvious implementation
caused: headers were omitted entirely without a body, so a GET -- most of this app's traffic, and
most of what 500s -- would have carried no route at all.

## Forcing an error, and the defect that found

`GET /api/test/boom` throws on purpose so the whole path can be exercised against a running stack.
Gated by two independent conditions, copied from `/api/test/last-mail`'s reasoning: an injected
`testErrors` option **and** `NODE_ENV !== 'production'`, because `FINALER_SYSTEM_TEST` -- the flag
that sets the option -- is not a production kill switch (`server.ts` also uses it to relax the
persistence check), and one misplaced environment variable must not hand anyone a route that 500s on
demand.

It throws one deliberately realistic failure that demonstrates every guard at once: a message
carrying a connection string (must come back `[redacted]`), a `pg`-shaped **cause** with `40P01`
(so `error_code` must show the SQLSTATE through the wrapper), and a `detail` naming an email address
(must appear nowhere).

### How to actually reach it, and why the obvious command does not

**`FINALER_SYSTEM_TEST=true` alone gives a 404, not a 500.** The flag that registers this route is
also the flag that stops the root `.env` being loaded:

```js
// apps/api/src/environment.ts
return (
  (environment.NODE_ENV === undefined || environment.NODE_ENV === 'development') &&
  environment.FINALER_SYSTEM_TEST !== 'true'
);
```

Without `.env` there is no `DATABASE_URL`, so there is no persistence -- and `server.ts` builds a
different app in that case:

```js
const app = persistence
  ? await buildPersistentApp(persistence, appOptions) // passes testErrors and errorEvents
  : await buildApp(appOptions); // passes neither
```

So the route is not registered and the recorder is not wired. The route exists to exercise the
recorder, and the one flag that enables it removes the database the recorder writes to. Confirmed by
running it, not by reading: `GET /api/test/boom` returned `{"error":"Not found"}`, HTTP 404.

**That `.env` exclusion is load-bearing and must stay.** It is what keeps the system-test harness
from picking up the development database and writing to real data. The invocation is what was wrong,
not the environment rule. The shell's own variables survive `loadEnvFile`, so load `.env` by hand:

```bash
set -a; . ./.env; set +a
FINALER_SYSTEM_TEST=true PORT=3101 pnpm --filter @finaler-draft/api dev
# then, in another shell:
curl -H 'x-client-route: /projects/$projectId' http://127.0.0.1:3101/api/test/boom
psql "$DATABASE_URL" -x -c 'select * from error_events'
```

Verified end to end against a migrated throwaway database on 55432: three hits produced one row with
`occurrences = 3`, `error_code = 40P01` read through the wrapper, `last_client_route` tracking the
latest header, and `last_user_id` empty rather than invented for an unauthenticated request. The
stored `sample` was then searched for all three planted secrets -- the connection string, the email
in `detail`, and `detail`'s own text -- and held none of them.

### Running it found a defect that the whole test suite had missed

Hitting it against a real server produced this:

```json
"err": { "type": "Object",
         "message": "Could not save the revision via [redacted]: deadlock detected",
         "stack": "… \ncaused by: …", "name": "Error" }
```

**No `code`. No `table`, `routine`, `severity`, no structured `cause`.** The SQLSTATE -- the single
most valuable field, and the reason this slice exists -- was absent from the production log line.

The cause, read from the dependency rather than guessed: Fastify installs
`err: pino.stdSerializers.err` on that one key (`fastify/lib/logger-pino.js`). That serializer is
built for a real `Error` instance -- it keeps `type`, `message` and `stack`, flattens `cause` into
both, and discards everything else. Bare pino does **not** do this; it is Fastify's default
serializer specifically.

**Why every test passed anyway, which is the part worth remembering.** Every logging assertion in
the suite spied on `request.log.error` and asserted what was _passed in_. Fastify's serializers run
after that, so the tests were measuring the input to a transformation they never observed. The
`error_events` row was perfect throughout -- the recorder never goes through pino -- so the
queryable copy was right while the record I had called _primary_ was the degraded one, which
inverts the design's own claim.

Fixed by moving off the reserved key: the logged field is now `failure`, which Fastify does not
serialize, verified by forcing the error again and seeing the full structured cause survive.
`LOGGED_ERROR_KEY` and a long comment in `errorDescription.ts` record the hazard, and the
`console.error` sites were renamed too -- they escape Fastify's serializer today, but converting one
to `request.log.error` later would silently start erasing fields.

**The test that was missing now exists.** `buildApp` takes an optional `logStream`, and a test reads
the _emitted_ line and asserts the SQLSTATE survives and that Fastify's `type` marker is absent.
Reverting the key to `err` fails it, which is the check the original work lacked.

### A second defect, found the same way

Asked a second time whether this really worked, I started the API with no database to re-check the
log line, and its own startup-failure line showed this:

```json
{
  "event": "server_start_failed",
  "error": {
    "name": "ZodError",
    "stack": "{ | \"code\": \"invalid_format\", | \"path\": [ | \"DATABASE_URL\" ... "
  }
}
```

`message` was correctly withheld for `ZodError` -- and the withheld content was sitting in `stack`.

A stack begins with `Name: message` and then its frames, so dropping the first line looks
equivalent. A `ZodError`'s message is a **multi-line** JSON dump of every issue, so skipping one
line left the rest of that JSON in the `stack` field: the message was withheld for the class and
then handed straight back through the next field along. Confirmed with a custom refinement message
carrying a writer's text, which reached the description in full:

```
described.stack: { | "code": "custom", | "message": "bad value: PRIVATE-SCENE-TEXT" | } | ]
leaks: true
```

Two things made it invisible. The existing `ZodError` test used a built-in issue (`too_big`), and
Zod's built-in issues do not embed the offending value -- only a _custom_ message does, and those
interpolate freely. And `stack` is where nobody looks for a message.

`describeStack` now **selects frames** rather than skipping a header: a frame is a line matching
`/^\s*at\s/`, which no message head takes. A value with no frames at all yields `undefined`,
rather than a `stack` field holding something that is not a stack. Two tests pin it -- the
refinement leak, and the no-frames case -- and restoring the one-line skip fails both.

### A third defect: a test that was passing on luck

The DB-gated gates could not run while Docker was down, so they ran a day later than the rest. The
integration suite failed immediately -- `expected 2 to be 3` -- in this slice's own test, not in the
code under test.

`record` is deliberately unawaitable, so the suite observes its effect by polling. The failing test
fires three occurrences at one fingerprint and then waited on `waitForRowCount(1)`. **The first
upsert creates the row, so that predicate is satisfied while the second and third are still in
flight.** Row count cannot tell "a write landed" apart from "every write landed". The sibling
five-occurrence test waits on the counter instead and says so in its own comment; the rule simply
was not applied here.

Checking it found something worse in the same test. `createIntegrationPool` sets no `max`, so `pg`
opens up to ten connections and three concurrent upserts land in whatever order the pool hands them
out. The assertion that `last_client_route` holds the _most recent_ screen therefore had no defined
order to assert against -- it had been passing by luck, and would have failed intermittently in CI
rather than once, which is the worse failure to own.

Both are fixed by sequencing the writes and waiting for the counter after each, which is the only
way to give deliberately unawaitable writes a defined order. `waitForOccurrences` is now shared by
both tests.

Verified rather than assumed: five consecutive runs, 8/8 each; and adding `clientRoute` back into
`fingerprintError` is still caught, by the unit test and by the integration test both. The
integration catch is a five-second timeout rather than a crisp assertion -- less informative, still
a catch, and recorded here rather than polished away.

**The class, for the third time in this slice.** Every defect found after the code was written was
found by running something end to end, never by reading: the Fastify `err` serializer, the ZodError
stack, and now a predicate that observed one write and concluded three. The first two were product
bugs and this one is a test bug, but the test bug is the one that would have produced a flake
somebody else had to chase.

## Verification

| Check                          | Result                  |
| ------------------------------ | ----------------------- |
| all 11 CI gates, in CI's order | exit 0                  |
| `@finaler-draft/api`           | 526 passed, 155 skipped |
| `test:integration`             | 12 + 155 + 33 passed    |
| `test:system` / `:persistence` | 126 / 42 passed         |

**The SQL was executed before it was trusted.** Both sweep branches were run by hand against a real
Postgres first -- the upsert incrementing to 2, the age window deleting a 200-day-old row, and the
row cap keeping exactly the three most recently seen of ten. An integration suite then pins all of
it against a migrated throwaway database, because every interesting property of that module is a
property of its SQL and a fake pool proves none of them.

**Mutations: 59, each applied singly and reverted.** 15 on the describer, 3 on the withhold option,
12 on the recorder and cron, 7 on the added columns and the code fall-through, plus the earlier field-cap pair. Every one now fails a named test.

### Four things that started out wrong

- **A leak test passed for the wrong reason.** The `pg`-field length cap had no coverage at all --
  a real Postgres identifier cannot exceed 63 bytes, so it looked untestable, but those fields are
  read off an _arbitrary_ thrown object and a bound that only holds for the expected source is not
  a bound.
- **The route-pattern assertion could not fail.** It used `/api/projects`, where the pattern and the
  resolved URL are the same string, so a mutation recording `request.url` survived. Rewritten
  against a parameterized route, where they genuinely differ.
- **`test:integration` is a hand-maintained list of filenames**, so the new integration suite was
  silently never run -- 147 tests before and after, exit 0, the falsely-green shape again. This is
  the same drift bug `progress/workspace-build-order.md` records for the build chains, one layer
  over. All three packages that had such a list now use a `vitest run integration.test.ts` filter;
  file counts were compared before and after to confirm equivalence (api 11 -> 12 with the new one,
  database 12, collab 33 unchanged).
- **The first integration suite was misleading, not just failing.** Its `settled()` helper waited one
  `setImmediate` tick for a write that is fire-and-forget by design -- so it read rows before they
  existed, and a late write leaked past `afterEach` into the next test, which saw three rows where
  two were expected. Polling with `vi.waitFor` is the honest way to observe a deliberately
  unawaitable effect.

One existing test was coupled to something it did not mean to assert: the real-process cron test
read `account_purge_completed` off the **last** stdout line. The ordering was never the contract, so
it now searches by event name -- and asserts the sweep's own event too, which proves in a real
process against a real database that the nightly cron does both jobs.

**Flakes, measured rather than argued about.** Two of the suite's known offenders appeared.
`screenplay-diff-persistence.spec.ts:82` failed once with the signature already on file (garbled
typed text) and passed on re-run. `persistence.spec.ts:319` (the copy-paste test) failed with its
own documented signature -- `Expected: 2, Received: 1`, the caret landing at position 1 and merging
two blocks into one.

The second needed real measurement, because unlike the earlier passes this branch **does** change
`apps/web` files, so the usual shortcut was unavailable. Full-suite rates:

|                         | failures / runs |
| ----------------------- | --------------- |
| `origin/main` (0f1523f) | 2 / 7           |
| this branch             | 3 / 8           |

Indistinguishable. **Isolation was negative evidence**: the spec passed 4/4 alone on the branch and
3/3 alone on `main`, so running it by itself would have "cleared" it without learning anything --
the flake is contention-sensitive and only shows up in a full suite. What actually closed the
question was mechanism: the change adds a request header and a router subscription, and the failing
assertion is about ProseMirror block ids after a paste. There is no path between them.

## Still open

- **Nothing is watching this yet.** The audit's INF-3 also asked for an uptime check and a 5xx
  alert; `error_events` makes "what is breaking" answerable but still only when someone asks. The
  deployment-crash webhook (`progress/deployment-crash-alerts.md`) covers a crashed deploy, not a
  rate of 500s.
- **No read path.** Queried with `psql`, exactly as `feedback` is, and for the same reason: there is
  no admin role yet.
- **`playwright.config.ts` and `playwright.persistence.config.ts` keep mirrored explicit spec
  lists** -- one `testIgnore`, one `testMatch` -- that must stay complementary by hand: the same
  drift class as the build chains and the integration-test file lists. A glob would fix it, but two
  existing specs (`persistence.spec.ts`, `session-routing.spec.ts`) do not match the
  `*-persistence.spec.ts` convention, so doing it properly needs renames. The new spec was added to
  both lists; the duplication is recorded rather than fixed.
