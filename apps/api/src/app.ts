import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import {
  screenplaySchema,
  screenplayBlockSchema,
  titlePageSchema,
} from '@finaler-draft/screenplay';
import {
  DEFAULT_API_RATE_LIMIT_MAX,
  DEFAULT_API_RATE_LIMIT_WINDOW_MS,
} from '@finaler-draft/server-config';
import Fastify, { type FastifyRequest } from 'fastify';
import { fromNodeHeaders } from 'better-auth/node';
import {
  type ZodTypeProvider,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import Stripe from 'stripe';
import { z } from 'zod';
import {
  EDITABLE_SLOT_COOLDOWN_MS,
  EntitlementLimitError,
  resolveEditableScreenplayId,
  tierForSubscriptionStatus,
  type EntitlementSnapshot,
} from '@finaler-draft/entitlements';
import { mintConnectionToken, CONNECTION_TOKEN_TTL_MS } from '@finaler-draft/collab-token';
import type { EntitlementStore } from './entitlementStore.js';
import { describeError } from './errorDescription.js';
import { CLIENT_ROUTE_HEADER, readClientRoute } from './clientRouteHeader.js';
import type { ErrorEventRecorder } from './errorEvents.js';
import type { MailMessage } from '@finaler-draft/auth-server/mail';
import {
  FEEDBACK_RATE_LIMIT_WINDOW_MS,
  FEEDBACK_SUBMISSIONS_PER_HOUR,
  submitFeedbackInput,
  type FeedbackStore,
} from './feedback.js';
import {
  ForbiddenError,
  type ProjectStore,
  createProjectInput,
  createScreenplayInput,
  renameInput,
} from './projects.js';
import { createRevisionInput, type RevisionStore } from './revisions.js';
import { restoreRevisionInput, type RestoreStore } from './restore.js';
import { type AccountDeletionStore } from './accountDeletion.js';
import {
  changeRoleInput,
  inviteInput,
  NO_ACCOUNT_MESSAGE,
  respondToInvitationInput,
  transferOwnershipInput,
  type SharingScope,
  type SharingStore,
} from './sharing.js';
import {
  createCheckoutSession,
  createPortalSession,
  fetchBillingPlans,
  type BillingPort,
} from './stripeCheckout.js';
import type { StripeIpAllowlist } from './stripeIpAllowlist.js';
import type { SubscriptionProjection, SubscriptionStore } from './stripeSubscriptions.js';
import { dispatchStripeEvent } from './stripeWebhook.js';
import {
  RAILWAY_WEBHOOK_SECRET_HEADER,
  createRailwayAlertDedupe,
  isAlertableRailwayEvent,
  railwayAlertDedupeKey,
  railwayAlertSubject,
  railwayAlertText,
  railwayWebhookEventSchema,
  secretsMatch,
  type RailwayAlertsPort,
} from './railwayAlerts.js';

export interface AuthPort {
  baseUrl: string;
  handler(request: Request): Promise<Response>;
  getActorId(headers: Headers): Promise<string | null>;
  /**
   * The exact allowlist Better Auth itself trusts (`BETTER_AUTH_URL` plus the optional
   * `CLIENT_ORIGIN`; see `createAuth` in auth.ts, which builds and returns this same array).
   * `isTrustedOrigin` below compares an incoming `Origin` header's full origin against this
   * list rather than against the request's own `Host` header -- see that function's comment
   * for why the `Host`-based check this replaced was actually broken.
   */
  trustedOrigins: readonly string[];
  /**
   * Account deletion's defense-in-depth recheck (progress/account-deletion-backend.md), called
   * immediately after `getActorId` resolves a non-null id, below. Deleting an account already
   * deletes every `session` row for it outright, inside the same transaction that sets
   * `user.deleted_at` -- ordinarily sufficient on its own, since `getActorId` resolves through
   * that same `session` table and a deleted row simply fails to resolve on the very next request.
   *
   * This exists for the one case that leaves: a session created by a sign-in racing the deletion
   * transaction's own session-delete step (after it runs, before `deleted_at` is set) is not
   * caught by either half of that transaction, and the sign-in-time refusal
   * (`packages/auth-server/src/index.ts`'s `databaseHooks.session.create.before`) checks the
   * identical column at a moment that can itself be mid-race. Both gaps close the instant this
   * check runs on the very next request through this hook, which is why "defense in depth" here
   * means a second, independent check of the same fact, not a second *mechanism* -- there being
   * no cache or session state anywhere in this stack that would otherwise need its own invalidation.
   *
   * Optional, matching every other capability on this interface and in `BuildAppOptions`: absent
   * means this recheck is not performed, not performed-and-denying. `server.ts` always supplies a
   * real implementation; tests that build a fake `AuthPort` and have no reason to exercise this
   * path are not forced to add a no-op for it, the same reasoning `StripeWebhookPort.ipAllowlist`
   * already applies to its own optional check.
   */
  isAccountDeleted?(actorId: string): Promise<boolean>;
}

/**
 * The webhook route's dependencies (app.ts's `POST /api/webhooks/stripe` registration below).
 * `client` is typed down to just `webhooks` and `subscriptions` -- the only members this route (by
 * way of `dispatchStripeEvent`) calls (`client.webhooks.constructEvent` for signature
 * verification, `client.subscriptions.retrieve` for the BIL-1/BIL-2 fix's authoritative read) --
 * rather than the full `Stripe` class. `webhooks` alone used to be enough, before
 * `dispatchStripeEvent` needed to retrieve a subscription instead of trusting the event payload;
 * widened deliberately, not to the whole client, so a test can still supply a client built from
 * nothing but a signing secret plus a stub `subscriptions.retrieve`, rather than a full, real,
 * API-key-bearing instance.
 */
export interface StripeWebhookPort {
  client: Pick<Stripe, 'webhooks' | 'subscriptions'>;
  webhookSecret: string;
  store: SubscriptionStore;
  /**
   * Typed down to just `isAllowed` -- the only member this route calls -- for the same testing
   * reason as `client` above: a test can supply a trivial stub instead of the full
   * `createStripeIpAllowlist` machinery (refresh timers, network fetches). Omitted entirely
   * means no IP check is enforced -- see stripeIpAllowlist.ts for why an unenforced allowlist
   * (not just an "always allow" one) is the correct default until a real one is wired up.
   */
  ipAllowlist?: Pick<StripeIpAllowlist, 'isAllowed'> | undefined;
}

/**
 * Backs `POST /api/collab/connection-token` -- the replacement for cookie-based WebSocket
 * authentication (progress/collaboration-plan.md's connection-tokens slice). `secret` is
 * `COLLAB_TOKEN_SECRET`, the same one `apps/collab`'s own `verifyToken` (server.ts) must be
 * configured with, or every token this route mints would fail to verify there. Deliberately a
 * bare secret, not a richer port: minting has no other dependency (no database, no third-party
 * client) -- `@finaler-draft/collab-token`'s `mintConnectionToken` is a pure function of this
 * secret, the authenticated actor's id, and the current time, all three already in scope at the
 * route's own call site.
 */
export interface CollabTokenPort {
  secret: string;
}

export interface BuildAppOptions {
  serveClient?: boolean;
  clientRoot?: URL;
  auth?: AuthPort;
  projects?: ProjectStore;
  /**
   * Backs `GET /api/entitlement` and `PUT /api/entitlement/editable-screenplay` -- the read/write
   * surface a later slice's UI needs to show and change a restricted account's single editable
   * screenplay. Entitlement *enforcement* itself does not live here: it is wired into `projects`
   * directly (see server.ts, which wraps `createPostgresProjectStore` in
   * `createEntitlementEnforcedProjectStore` before ever handing it to `buildApp`), so that every
   * write to a screenplay is gated whether or not this option -- or any route below -- exists.
   * This option only powers the two routes that report and change entitlement *state*.
   */
  entitlements?: EntitlementStore;
  stripe?: StripeWebhookPort | undefined;
  /**
   * Backs `POST /api/webhooks/railway` -- the deployment-crash alert route
   * (progress/deployment-crash-alerts.md, `railwayAlerts.ts`). Absent means the route is not
   * registered at all, matching `stripe`/`billing`/`collab` above: `server.ts` only constructs
   * this when `RAILWAY_WEBHOOK_SECRET` and `ALERT_MAIL_TO` are both configured, so a deployment
   * without them simply has no endpoint here rather than one that accepts an unauthenticated
   * caller.
   */
  railwayAlerts?: RailwayAlertsPort | undefined;
  /**
   * Backs `POST /api/billing/checkout-session`, `POST /api/billing/portal-session`, and
   * `GET /api/billing/subscription` -- the purchase, manage-billing, and billing-status-read entry
   * points this slice adds. Deliberately a separate option from `stripe` above rather than reusing
   * the same port: `stripe`'s `client` is narrowed to `Pick<Stripe, 'webhooks' | 'subscriptions'>`
   * because the webhook route only ever verifies an already-received event and (as of the
   * BIL-1/BIL-2 fix) retrieves the subscription it names, while these routes
   * only ever *create* Checkout/Portal sessions (or read this app's own `subscriptions` projection,
   * never Stripe directly) and never see a webhook payload -- two disjoint capabilities of the same
   * underlying `Stripe` client, each narrowed to exactly what its own routes call (see
   * `BillingPort` in stripeCheckout.ts). `server.ts` constructs one real `Stripe` instance and
   * passes it into both options, so this split costs nothing at runtime; it only keeps each route's
   * test surface minimal.
   */
  billing?: BillingPort | undefined;
  /**
   * A cheap, side-effect-free database reachability probe (e.g. `select 1`), wired to `/api/health`
   * when persistence is configured. Railway only consults the healthcheck endpoint while gating a
   * new deployment's rollout -- confirmed against Railway's own documentation, it is never polled
   * again once a deployment is live -- so this cannot turn a transient database blip into a restart
   * of an already-healthy running deployment. It can only stop a deployment with missing migrations
   * or an unreachable database from ever being marked healthy in the first place.
   */
  databaseReady?: () => Promise<boolean>;
  /**
   * Exposes the most recent message sent to a given address. Registered only under
   * `FINALER_SYSTEM_TEST` (see server.ts's `buildPersistentApp`) -- it is the one seam that lets
   * a Playwright spec, which has no way to inject a fake `MailPort` the way a Vitest test does,
   * complete the real `/api/auth/verify-email` (or reset) exchange against a real, just-issued
   * token. The alternative -- writing straight to the `email_verified` column -- would leave
   * `requireEmailVerification` itself unexercised by every browser-driven suite, which is exactly
   * the "quietly configured off" failure mode progress/transactional-email.md warns against. It
   * must never be reachable outside system-test mode: `undefined` here means the route below is
   * not registered at all, not that it is registered and denies.
   */
  testMail?: { latestTo(to: string): MailMessage | undefined } | undefined;
  /**
   * Registers `GET /api/test/boom`, which throws on purpose so the error-logging path
   * (`errorDescription.ts`) and the `error_events` recorder can be exercised against a real
   * running stack rather than only in tests.
   *
   * Gated exactly like `testMail` above and for the same reason -- two independent conditions. This
   * option alone is not enough: `FINALER_SYSTEM_TEST`, the flag that sets it upstream, is not a
   * production kill switch (`server.ts` also uses it to relax the persistence check), so one
   * misplaced environment variable must not be enough to hand anyone a route that returns 500 on
   * demand. The route additionally refuses to exist under `NODE_ENV=production`.
   */
  testErrors?: boolean | undefined;
  /**
   * Where log output goes. Injected only by tests that need to assert on the *emitted* line rather
   * than on what was handed to the logger -- see the `logger` block below for why that distinction
   * has already cost a real defect.
   */
  logStream?: { write(line: string): void } | undefined;
  /**
   * Backs `POST /api/collab/connection-token`. `undefined` here means the route is not
   * registered at all (mirroring `stripe`/`billing`'s own "absent means no route" contract) --
   * the correct behaviour for any environment without `COLLAB_TOKEN_SECRET` configured, the same
   * gate `stripeConfigured` applies to the billing routes in server.ts.
   */
  collab?: CollabTokenPort | undefined;
  /**
   * The global per-client request cap (plan.md: "a global request cap, so a single client cannot
   * exhaust the API regardless of endpoint" -- distinct from Better Auth's own rate limiter in
   * `auth.ts`, which only ever sees `/api/auth/*`; reading its installed source confirmed nothing
   * else is covered without this). Defaults to the real production values from
   * `@finaler-draft/server-config` when omitted -- not to a number sized for test convenience.
   * A caller that legitimately needs a different cap (the persistence integration suite drives
   * one shared app instance through far more requests, in the same window, than any real client
   * would) raises it explicitly here at its own call site instead of this default being loosened
   * to accommodate it.
   */
  rateLimit?: { max: number; timeWindowMs: number };
  /**
   * Backs `GET /api/screenplays/:id/revisions`, `GET /api/screenplays/:id/revisions/:revisionId`,
   * `GET /api/screenplays/:id/revisions/:revisionId/diff`, and
   * `POST /api/screenplays/:id/revisions` -- collaboration slice 4a's durable revision history and
   * read-only historical preview, plus slice 4b's screenplay-aware diff. See `revisions.ts`'s own
   * module comment for why this is a separate option from `projects` (it never touches the live
   * Yjs document, and its own authorization shape -- membership-only for reads, diffs, and
   * exports, owner/editor for naming a milestone -- is not identical to `ProjectStore`'s).
   */
  revisions?: RevisionStore;
  /**
   * Backs `POST /api/screenplays/:id/revisions/:revisionId/restore` -- collaboration slice 5's
   * restore-as-current epoch cutover (plan.md's "Restore as current"). A separate option from
   * `revisions` for the same reason `revisions` is separate from `projects`: its authorization is
   * narrower (owner/editor only, never a reviewer, and never a read), and it is the one route in
   * this file that changes which collaboration document is live. Absent means the route is not
   * registered at all, matching every other optional store here.
   */
  restore?: RestoreStore;
  /**
   * Backs the whole invitations/membership surface -- the inviter-side sharing views and
   * invite/role-change/remove/revoke writes under `/api/projects/:id/...` and
   * `/api/screenplays/:id/...`, plus the invitee-side `/api/invitations` list and accept/decline.
   *
   * A separate option from `projects` for the same reason `revisions` and `restore` are: its
   * authorization is a different question (who may *grant* access, which is project owner-or-editor
   * for both scopes, never a screenplay-scoped role -- see `sharing.ts`'s module comment), and it
   * is the only store here that writes membership at all. Absent means none of these routes is
   * registered, matching every other optional store.
   */
  sharing?: SharingStore;
  /**
   * Backs `POST /api/feedback` -- the "Send feedback" capture path. No other route is ever
   * registered for this store: there is deliberately no `GET` anywhere that reads from it. See
   * `feedback.ts`'s own module comment for why that absence is the whole of the security property
   * the owner asked for, and `feedbackNoReadPath.test.ts` for how it is proven against this app's
   * real, enumerated route tree.
   *
   * Absent means the route is not registered at all, matching every other optional store here --
   * though unlike `stripe`/`billing`/`collab`, this one is never gated behind whether an email
   * *destination* is configured (`server.ts` always constructs it whenever persistence exists):
   * the database insert this route performs is authoritative and does not depend on where, or
   * whether, the best-effort notification email goes.
   */
  feedback?: FeedbackStore;
  /**
   * Records 500s into `error_events`, aggregated by fingerprint, so there is something queryable
   * to ask "what is breaking" of -- the audit's second INF-3 point, that nothing was watching the
   * logs at all.
   *
   * Optional, and absent in tests that do not care: stdout remains the primary record either way
   * (see `errorEvents.ts` for why that ordering is deliberate), so an app built without this is
   * fully diagnosable, just not queryable.
   */
  errorEvents?: ErrorEventRecorder;
  /**
   * Account deletion (progress/account-deletion-backend.md). Backs
   * `GET /api/account/owned-projects-with-collaborators` (the read-only precheck) and
   * `POST /api/account/delete` (the one entry point, gated by the body's own
   * `deleteOwnedProjectsWithCollaborators` flag -- see `accountDeletion.ts`'s module comment for
   * why that flag lives on the request rather than being inferred). Both routes act on
   * `request.actorId!` alone: there is no second account a caller can name, the identical
   * `.strict()`-input discipline `checkoutSessionInput`'s own comment explains for the same
   * reason.
   *
   * Absent means neither route is registered, matching every other optional store here. There is
   * deliberately no UI calling either route yet (slice D, out of this slice's scope) -- the same
   * shape `feedback.ts`'s own "no caller in the product yet" gap took before its Help-menu entry
   * point was built.
   */
  accountDeletion?: AccountDeletionStore;
}

const idParam = z.object({ id: z.string().uuid() });
export const MAX_SCREENPLAY_REQUEST_BODY_BYTES = 16 * 1024 * 1024;

/**
 * Same-site sibling-origin CSRF defense (plan.md's session-verification section: every request
 * that carries identity is re-verified server-side). `SameSite=Lax` cookies stop fully cross-site
 * requests but not a request from a sibling origin on the same registrable domain -- a different
 * subdomain, or a different port on localhost -- since `SameSite` reasons about the *site*, not
 * the exact origin.
 *
 * This compares the `Origin` header against a fixed allowlist (`trustedOrigins`, built once in
 * `createAuth` from `BETTER_AUTH_URL` and the optional `CLIENT_ORIGIN` -- the same list Better
 * Auth itself trusts) rather than against the request's own `Host` header. An earlier version of
 * this function compared `Origin`'s host against `Host` instead, on the theory that the SPA and
 * API always share an origin. That theory holds in production (both are served from the same
 * Fastify process) but not in the documented `pnpm dev` workflow: Vite's dev proxy forwards
 * `/api` requests to the API with `changeOrigin: true`, which rewrites the outgoing `Host` header
 * to the API's own host (`localhost:3001`) while leaving the browser's original `Origin` header
 * (`http://localhost:5173`) untouched. Every authenticated write in local development was
 * therefore rejected with 403 -- not a forged-request rejection, the legitimate case failing.
 * Comparing against a fixed allowlist instead of the request's own (proxy-rewritable) `Host`
 * header fixes that without weakening the check: `Host` was never a trustworthy signal here in
 * the first place, since a reverse proxy is free to rewrite it.
 *
 * The full origin (scheme included) is compared, not just the host: unlike `request.protocol`
 * (which reflects the connection this process actually terminates, plain HTTP behind Railway's
 * proxy even when the browser connected over HTTPS), the `Origin` header itself is set by the
 * browser from the page's real origin and is not rewritten by the proxy, so comparing its scheme
 * is safe and `BETTER_AUTH_URL`'s own enforced HTTPS-in-production is naturally honored.
 *
 * A request with no `Origin` header is judged by method, not waved through unconditionally.
 * Current browsers attach `Origin` to same-origin fetch/XHR requests using POST/PUT/PATCH/DELETE
 * without exception, so an unsafe method arriving with no `Origin` at all is not the legitimate
 * case this function needs to protect -- it is refused. A safe method (GET/HEAD) is a different
 * story: browsers omit `Origin` on ordinary same-origin reads (plain navigations included), and
 * this route group is read from as well as written to (`GET /api/projects` and friends share this
 * same `preValidation` hook), so requiring `Origin` on those would 403 the entire signed-in
 * workspace the moment a real browser does what real browsers do. This is precisely how the
 * owner's projects page loaded correctly on an unfamiliar port -- a GET with no `Origin` is
 * supposed to pass -- while the 403 he then saw on sign-out (a POST, correctly carrying an
 * `Origin` that didn't match `trustedOrigins`) was this guard working as designed, not this gap.
 *
 * Failing closed on "unsafe method, absent Origin" does mean every write exercised through
 * Fastify's own `.inject()` test helper (which sends no `Origin` unless a test sets one) now
 * needs an explicit `Origin` header to reach 200 -- the test suites were updated accordingly
 * rather than left to rely on the old blanket allowance.
 *
 * This is deliberately narrower than a full CSRF-token scheme; it closes the specific attack an
 * audit of this repository demonstrated (a forged `Origin` reaching a restore handler and
 * succeeding), not every conceivable request-forgery vector.
 */
function isTrustedOrigin(
  originHeader: string | undefined,
  trustedOrigins: readonly string[],
  method: string,
) {
  if (!originHeader) return method === 'GET' || method === 'HEAD';
  try {
    return trustedOrigins.includes(new URL(originHeader).origin);
  } catch {
    return false;
  }
}

// Success response schemas mirror the ProjectStore interface's return types field for field.
// Declaring a schema for a shape whose fields don't match the real return value would silently
// strip fields (or throw a 500 on mismatch), so each one is a direct mirror of its ProjectStore
// method's return type rather than a hand-written guess. The nested `screenplay` field reuses the
// exact `screenplaySchema` that already validated the same data on write, so re-validating it
// here on the way out cannot reject or strip anything that wasn't already rejected before it
// reached the database.
//
// Every route below also lists its error status codes with `errorResponseSchema`, even though
// their bodies were never schema-validated before this refactor. That is not optional: once a
// route declares any `response` schema, Fastify's typed reply narrows `.code()` to only the
// status codes present in that schema, so a route that both succeeds and fails needs every status
// code it sends listed, not just the success one. `errorResponseSchema` matches the existing
// `{ error: string }` bodies exactly, so this changes nothing observable — it only makes the
// handler's existing error replies type-checked, too.
const errorResponseSchema = z.object({ error: z.string() });
const projectListItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  updatedAt: z.string(),
  role: z.string(),
});
const createProjectResponseSchema = z.object({ id: z.string(), title: z.string() });
const screenplayListItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  updatedAt: z.string(),
  // See `screenplayResponseSchema.role` -- same field, same purpose, for the per-row three-dot
  // menu on the project page rather than the editor's File menu.
  role: z.enum(['owner', 'editor', 'reviewer']),
});
const createScreenplayResponseSchema = z.object({ id: z.string() });
const screenplayResponseSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  screenplay: screenplaySchema,
  // Collaboration slice 5: the screenplay's current collaboration epoch
  // (`screenplays.current_epoch`). The browser needs it for two things it cannot do without it --
  // naming the Hocuspocus document it connects to (`<screenplayId>:<epoch>`, see
  // `@finaler-draft/config`'s `formatCollabDocumentName`) and keying its own `y-indexeddb`
  // database, which is what keeps a pre-restore document's offline work from merging into the
  // restored one -- and for the `epoch` every epoch-gated write below must carry.
  currentEpoch: z.number().int().min(0),
  // The screenplay-invitations slice: the viewer's own effective role on this screenplay, resolved
  // by the same lateral that authorized the read. The editor's File menu uses it to decide whether
  // "Share…" is offered at all; it never gates a write, which stays the server's decision on every
  // path.
  role: z.enum(['owner', 'editor', 'reviewer']),
});
// Shared by both projects and screenplays: rename and restore both return the resource's
// current id and title, and delete returns just the id it acted on. One schema per shape rather
// than four near-identical ones, since the two resources' responses are structurally identical.
const renameResponseSchema = z.object({ id: z.string(), title: z.string() });
const deleteResponseSchema = z.object({ id: z.string() });
// The dashboard's "Shared with you" section -- every screenplay this actor reaches only through
// screenplay-scoped membership. See `ProjectStore.listSharedScreenplays` for why these arrive as
// screenplays rather than as projects, and why that is what keeps project-level controls away from
// someone who cannot use them.
const sharedScreenplaySchema = z.object({
  id: z.string(),
  title: z.string(),
  updatedAt: z.string(),
  projectId: z.string(),
  projectTitle: z.string(),
  role: z.enum(['owner', 'editor', 'reviewer']),
});
const deletedProjectSchema = z.object({
  id: z.string(),
  title: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string(),
});
const deletedScreenplaySchema = z.object({
  id: z.string(),
  title: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string(),
  projectId: z.string(),
  projectTitle: z.string(),
});
const deletedResponseSchema = z.object({
  projects: z.array(deletedProjectSchema),
  screenplays: z.array(deletedScreenplaySchema),
});
// Mirrors `RevisionStore`'s own `RevisionListItem`/`RevisionDetail` shapes field for field, the
// same convention every schema in this file follows. `previewMetadata` is `z.unknown()`
// deliberately -- it is a display convenience (`documentRevisions.previewMetadata`'s own schema
// comment), never something a client branches its own correctness on, so this route never grows a
// reason to pin its exact shape the way every other field here is pinned.
const revisionListItemSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum([
    'named',
    'idle_session',
    'structural_change',
    'export',
    // Collaboration slice 5's two kinds. A revision list shows them like any other entry -- a
    // restore and the head it replaced are part of a screenplay's history, not metadata about it.
    'restore',
    'pre_restore',
  ]),
  label: z.string().nullable(),
  authoredBy: z.string().nullable(),
  createdAt: z.string(),
  previewMetadata: z.unknown(),
});
const revisionDetailSchema = revisionListItemSchema.extend({
  screenplayId: z.string().uuid(),
  screenplay: screenplaySchema,
});
// `created` distinguishes "this call inserted a new revision" from "the screenplay's canonical
// hash hadn't changed, so the existing latest revision was returned instead" -- see
// `revisions.ts`'s own `CreateResult` comment. `POST /api/screenplays/:id/revisions` always
// answers 200, never 201: whether a new row was actually written is exactly what `created` tells
// the caller, so the status code does not also have to carry that distinction.
const createRevisionResponseSchema = revisionListItemSchema.extend({ created: z.boolean() });

// Collaboration slice 4b's screenplay-aware diff. Mirrors `@finaler-draft/screenplay`'s
// `diffScreenplays` return type (`ScreenplayDiff`) field for field, the same convention every
// other schema in this file follows for its own domain type -- reusing the package's own
// `screenplayBlockSchema`/`titlePageSchema` for the `before`/`after` payloads rather than a second,
// hand-mirrored shape for either, since both are already the real validation boundary for that
// exact data.
const identifiedDiffStatusSchema = z.enum(['added', 'removed', 'matched']);
const screenplayBlockDiffEntrySchema = z.object({
  id: z.string().uuid(),
  status: identifiedDiffStatusSchema,
  moved: z.boolean(),
  changed: z.boolean(),
  elementTypeChanged: z.boolean(),
  textChanged: z.boolean(),
  beforeIndex: z.number().optional(),
  afterIndex: z.number().optional(),
  before: screenplayBlockSchema.optional(),
  after: screenplayBlockSchema.optional(),
});
const screenplaySceneDiffEntrySchema = z.object({
  id: z.string(),
  area: z.enum(['scene', 'preamble']),
  status: identifiedDiffStatusSchema,
  moved: z.boolean(),
  beforeIndex: z.number().optional(),
  afterIndex: z.number().optional(),
  beforeHeadingText: z.string().optional(),
  afterHeadingText: z.string().optional(),
  beforeSceneNumber: z.string().optional(),
  afterSceneNumber: z.string().optional(),
  headingTextChanged: z.boolean(),
  blocks: z.array(screenplayBlockDiffEntrySchema),
});
const titlePageDiffEntrySchema = z.object({
  id: z.string().uuid(),
  status: identifiedDiffStatusSchema,
  moved: z.boolean(),
  changed: z.boolean(),
  beforeIndex: z.number().optional(),
  afterIndex: z.number().optional(),
  before: titlePageSchema.optional(),
  after: titlePageSchema.optional(),
});
// `before`/`after` hold one `DocumentSettings` field's value each, which is a number, a boolean,
// or (`pageNumberStyle`) one of two literal strings -- a plain union, not `z.unknown()`, since the
// set of possible values is small and known.
const documentSettingsDiffEntrySchema = z.object({
  field: z.enum([
    'characterIndentIn',
    'parentheticalIndentIn',
    'parentheticalWidthIn',
    'pageNumberStyle',
    'sceneNumbersEnabled',
    'autoMoreContinued',
  ]),
  before: z.union([z.number(), z.string(), z.boolean()]),
  after: z.union([z.number(), z.string(), z.boolean()]),
});
const screenplayDiffSchema = z.object({
  titleChanged: z.boolean(),
  titleBefore: z.string(),
  titleAfter: z.string(),
  documentSettingsChanges: z.array(documentSettingsDiffEntrySchema),
  titlePages: z.array(titlePageDiffEntrySchema),
  blocks: z.array(screenplayBlockDiffEntrySchema),
  scenes: z.array(screenplaySceneDiffEntrySchema),
  isEmpty: z.boolean(),
});
// `id` is a plain string, not `.uuid()`: the one non-revision value it ever takes is the literal
// `'current'` (`RevisionDiffSide`'s own comment) when a diff was taken against the live document
// rather than a second stored revision.
const revisionDiffSideSchema = z.object({
  id: z.string(),
  kind: z.enum(['named', 'idle_session', 'structural_change', 'export']).nullable(),
  label: z.string().nullable(),
  createdAt: z.string().nullable(),
});
// `olderScreenplay`/`newerScreenplay` are the two canonical projections the diff was computed from,
// reusing `screenplaySchema` itself rather than a mirrored shape -- see `RevisionDiffResult`'s own
// comment in `revisions.ts` for why the inline diff view needs whole documents and why fetching them
// separately would be a consistency bug rather than a saving.
const revisionDiffResponseSchema = z.object({
  screenplayId: z.string().uuid(),
  older: revisionDiffSideSchema,
  newer: revisionDiffSideSchema,
  diff: screenplayDiffSchema,
  olderScreenplay: screenplaySchema,
  newerScreenplay: screenplaySchema,
});

// Mirrors `RestoreStore`'s own `RestoreSuccess` field for field. `created` is `false` for the
// idempotent replay of an already-committed restore -- see `restore.ts`'s own comment; a replay is a
// 200 carrying the original restore's identity, never a second cutover and never an error.
const restoreResponseSchema = z.object({
  epoch: z.number().int().min(0),
  previousEpoch: z.number().int().min(0),
  restoreRevisionId: z.string().uuid(),
  canonicalHash: z.string(),
  previousHeadRevisionId: z.string().uuid().nullable(),
  created: z.boolean(),
});
// Mirrors `describeEntitlement`'s return shape below field for field, for the same reason every
// other response schema in this file mirrors its handler's actual return value: a schema whose
// fields don't match would silently strip data rather than fail loudly.
const entitlementResponseSchema = z.object({
  tier: z.enum(['paid', 'restricted']),
  editableScreenplayId: z.string().nullable(),
  candidateScreenplayIds: z.array(z.string()),
  slotUpdatedAt: z.string().nullable(),
  cooldownEndsAt: z.string().nullable(),
});
const switchEditableScreenplayInput = z.object({ screenplayId: z.string().uuid() }).strict();
const switchEditableScreenplayResponseSchema = z.object({
  screenplayId: z.string(),
  updatedAt: z.string(),
});
// Mirrors the route handler's own return shape below field for field, same convention as every
// other response schema in this file. `expiresAt` is advisory only -- `apps/web`'s
// `HocuspocusProvider` never reads it; it exists so a caller (or a future diagnostic) can see the
// token's lifetime without decoding the JWT itself.
const connectionTokenResponseSchema = z.object({ token: z.string(), expiresAt: z.string() });
// `.strict()`: an unknown field (most pointedly a `userId` naming a different actor) is rejected
// with 400 rather than silently ignored. This is the whole answer to "a user cannot create a
// billing session for another user" -- the route always acts on `request.actorId!`, the
// authenticated session's own id, and the request body has no field capable of naming anyone
// else in the first place.
const checkoutSessionInput = z.object({ plan: z.enum(['monthly', 'annual']) }).strict();
const checkoutSessionResponseSchema = z.object({ url: z.string() });
const portalSessionResponseSchema = z.object({ url: z.string() });
// Mirrors `stripeSubscriptions.ts`'s `SubscriptionStatus` union exactly (kept in sync by hand, the
// same convention that file's own doc comment establishes for its Postgres enum) -- a specific,
// closed enum here rather than a bare `z.string()`, matching this codebase's general discipline
// for wire shapes that have a known, finite set of values.
const billingSubscriptionStatusSchema = z.enum([
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
]);
// Backs `GET /api/billing/subscription` -- the Manage Subscription page's data source (see that
// route's own comment for why this is a new, narrow endpoint rather than folding these fields
// into `GET /api/entitlement`). `subscription: null` means no `subscriptions` row exists at all
// (never subscribed); a lapsed or canceled account still returns a non-null `subscription` with
// its last-known `status`, distinguishing "never subscribed" from "subscribed once."
const billingSubscriptionResponseSchema = z.object({
  subscription: z
    .object({
      plan: z.enum(['monthly', 'annual', 'unknown']),
      status: billingSubscriptionStatusSchema,
      currentPeriodEnd: z.string(),
      cancelAtPeriodEnd: z.boolean(),
      canceledAt: z.string().nullable(),
    })
    .nullable(),
});
// Backs `GET /api/billing/plans` -- real Stripe amounts for the pricing cards
// (routes/billing.subscription.tsx), so the annual saving shown there is derived from actual
// configured prices rather than a hardcoded percentage. `amount` mirrors Stripe's own
// `unit_amount` exactly (the smallest unit of `currency`, e.g. cents for USD).
const planPriceSchema = z.object({
  amount: z.number(),
  currency: z.string(),
  interval: z.string().nullable(),
});
const billingPlansResponseSchema = z.object({ monthly: planPriceSchema, annual: planPriceSchema });

// The screenplay-invitations slice. Mirrors `sharing.ts`'s own `SharingView`/`IncomingInvitation`
// shapes field for field, the same convention every schema in this file follows -- a schema whose
// fields did not match would silently strip data rather than fail loudly.
//
// `email` appears on the inviter-side member and invitation lists but *not* on the invitee-side
// list below. That asymmetry is deliberate: the inviter-side viewer is an owner/editor managing a
// project they can already share, and the address is the identity they themselves typed to invite
// someone (and the only thing that distinguishes two collaborators with the same display name).
// The invitee has typed nothing and needs nothing: their list carries the inviter's display name
// only.
const sharedRoleResponseSchema = z.enum(['editor', 'reviewer']);
const sharingMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(['owner', 'editor', 'reviewer']),
  scope: z.enum(['project', 'screenplay']),
});
const sharingInvitationSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  email: z.string(),
  role: sharedRoleResponseSchema,
  createdAt: z.string(),
});
const sharingViewResponseSchema = z.object({
  members: z.array(sharingMemberSchema),
  invitations: z.array(sharingInvitationSchema),
});
// One schema for every outcome of `POST .../invitations`, discriminated on `outcome`, rather than
// a 2xx body plus several error codes. Only `'no-account'`, `'self'` and `'already-member'` could
// plausibly have been status codes, and all three are *successful* evaluations of a legitimate
// request by an authorized inviter -- nothing failed, the answer is simply "that would not do what
// you meant." Returning them as data is what lets the dialog say precisely which one happened; a
// shared 4xx would have had the client parsing prose to tell them apart.
const inviteResponseSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('invited'),
    created: z.boolean(),
    invitation: sharingInvitationSchema,
  }),
  z.object({
    outcome: z.literal('already-member'),
    role: z.enum(['owner', 'editor', 'reviewer']),
    scope: z.enum(['project', 'screenplay']),
  }),
  z.object({ outcome: z.literal('no-account'), message: z.string() }),
  z.object({ outcome: z.literal('self') }),
]);
const memberChangeResponseSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('changed'), role: z.enum(['owner', 'editor', 'reviewer']) }),
  z.object({ outcome: z.literal('removed') }),
  z.object({ outcome: z.literal('not-a-member') }),
  z.object({ outcome: z.literal('owner-immutable') }),
]);
// Mirrors `sharing.ts`'s own `TransferOwnershipOutcome` field for field, the same convention
// every response schema in this file follows. `'not-a-member'` and `'already-owner'` are 200
// bodies rather than 4xx codes, matching `memberChangeResponseSchema`'s identical treatment of
// `'not-a-member'`/`'owner-immutable'` just above -- both are successful evaluations of a
// legitimate request by the project's actual owner, not failures.
const transferOwnershipResponseSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('transferred'), newOwnerId: z.string() }),
  z.object({ outcome: z.literal('not-a-member') }),
  z.object({ outcome: z.literal('already-owner') }),
]);
const incomingInvitationSchema = z.object({
  id: z.string().uuid(),
  role: sharedRoleResponseSchema,
  createdAt: z.string(),
  projectId: z.string().uuid(),
  projectTitle: z.string(),
  screenplayId: z.string().uuid().nullable(),
  screenplayTitle: z.string().nullable(),
  invitedByName: z.string().nullable(),
});
const respondToInvitationResponseSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('accepted'),
    projectId: z.string().uuid(),
    screenplayId: z.string().uuid().nullable(),
    role: sharedRoleResponseSchema,
  }),
  z.object({ outcome: z.literal('declined') }),
  z.object({ outcome: z.literal('not-pending') }),
]);
const revokeInvitationResponseSchema = z.object({ outcome: z.literal('revoked') });

// The "Send feedback" capture path. Mirrors `SubmittedFeedback` (feedback.ts) field for field,
// the same convention every other response schema in this file follows -- there is deliberately
// no richer shape to return here (no echoed body, no echoed context): the caller already has
// both, and the response's only job is confirming the row now exists and saying when.
const feedbackResponseSchema = z.object({ id: z.string().uuid(), createdAt: z.string() });

// Account deletion. Mirrors `accountDeletion.ts`'s own `OwnedProjectWithCollaborators` and
// `DeleteAccountOutcome` field for field, the same convention every response schema in this file
// follows. `'stripe-cancellation-failed'` has no entry here at all -- see the route itself for why
// that outcome maps to a 502 (`errorResponseSchema`), the identical status every other
// Stripe-request failure in this file already uses, rather than a third branch of this union.
const ownedProjectWithCollaboratorsSchema = z.object({ id: z.string().uuid(), title: z.string() });
const ownedProjectsWithCollaboratorsResponseSchema = z.object({
  projects: z.array(ownedProjectWithCollaboratorsSchema),
});
const deleteAccountInput = z.object({ deleteOwnedProjectsWithCollaborators: z.boolean() }).strict();
const deleteAccountResponseSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('deleted') }),
  z.object({
    outcome: z.literal('owned-projects-have-collaborators'),
    projects: z.array(ownedProjectWithCollaboratorsSchema),
  }),
]);

/**
 * Pure projection from an `EntitlementSnapshot` to the wire shape `GET /api/entitlement` returns.
 * `cooldownEndsAt` is derived here, not left for a client to compute from `slotUpdatedAt` plus a
 * hardcoded interval of its own -- the interval lives in exactly one place
 * (`entitlements.ts`'s `EDITABLE_SLOT_COOLDOWN_MS`), and a client re-deriving it would be a second
 * place that constant would need to change in lockstep.
 */
function describeEntitlement(snapshot: EntitlementSnapshot) {
  const tier = tierForSubscriptionStatus(snapshot.subscriptionStatus);
  return {
    tier,
    editableScreenplayId: tier === 'restricted' ? resolveEditableScreenplayId(snapshot) : null,
    candidateScreenplayIds: tier === 'restricted' ? [...snapshot.candidateScreenplayIds] : [],
    slotUpdatedAt: snapshot.slot ? snapshot.slot.updatedAt.toISOString() : null,
    cooldownEndsAt:
      tier === 'restricted' && snapshot.slot
        ? new Date(snapshot.slot.updatedAt.getTime() + EDITABLE_SLOT_COOLDOWN_MS).toISOString()
        : null,
  };
}

/**
 * Pure projection from a raw `subscriptions` row (slice 1's projection, kept current by the
 * webhook -- never read live from Stripe) to the wire shape `GET /api/billing/subscription`
 * returns. `GET /api/entitlement` deliberately doesn't carry this: it answers "what can this actor
 * do" (tier, the editable slot) for the free-tier/lapse mechanics, while this answers "what does
 * this actor's Stripe subscription actually look like" for the Manage Subscription page
 * (routes/billing.subscription.tsx) -- two different questions with two different shapes, and
 * folding billing detail into the authorization-shaped endpoint would have bloated it for a
 * concern only one page needs. A new, narrow `/api/billing/*` route (alongside this slice's other
 * two) is cleaner than extending `/api/entitlement` for that reason.
 *
 * Deliberately narrower than the full `SubscriptionProjection`: `stripeCustomerId` and
 * `stripeSubscriptionId` are Stripe-internal identifiers the browser has no use for and no reason
 * to receive (least-privilege data exposure). `subscription: null` means no row exists at all
 * (never subscribed) -- distinct from a lapsed/canceled account, which still returns a non-null
 * `subscription` carrying its last-known `status`, so the page can tell the two apart.
 */
function describeBillingSubscription(
  row: SubscriptionProjection | undefined,
  priceIds: { monthly: string; annual: string },
) {
  if (!row) return { subscription: null };
  return {
    subscription: {
      plan:
        row.stripePriceId === priceIds.monthly
          ? ('monthly' as const)
          : row.stripePriceId === priceIds.annual
            ? ('annual' as const)
            : ('unknown' as const),
      status: row.status,
      currentPeriodEnd: row.currentPeriodEnd.toISOString(),
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
      canceledAt: row.canceledAt ? row.canceledAt.toISOString() : null,
    },
  };
}

/**
 * Logs an operator-diagnosable line when Stripe itself rejects a request this process made to
 * it -- distinct from, and more specific than, the generic top-level error handler below
 * (`request.log.error({ err: error.name }, 'Request failed')`), which was the entire problem
 * this exists to fix. Running this branch against a real Stripe sandbox, both Checkout buttons
 * returned a bare 400 with no way to tell why; the actual cause (Stripe refusing
 * `automatic_tax: { enabled: true }` because the account's Tax Settings have no origin address
 * configured yet -- an account-configuration prerequisite, not a bug in this code, see plan.md's
 * Tax section) took directly checking the account's `/v1/tax/settings` to find, because nothing
 * server-side named it.
 *
 * `StripeError`'s own `type`, `rawType`, `code`, `param`, `requestId`, `statusCode`, and `doc_url`
 * name a failure precisely enough to diagnose from the log line alone, and are genuinely safe to
 * log: unlike `.message` or `.raw` (which can echo request content back) or `.headers`, none of
 * those six fields carry anything from this request's own body. `type` and `rawType` are two
 * different things, both worth having -- confirmed against the installed SDK's own source
 * (`Error.js`): `type` is the specific error *class* Stripe's SDK constructed
 * (`StripeInvalidRequestError`, `StripeCardError`, ...), which is what Stripe's own error-handling
 * documentation is organized around, while `rawType` is the broader category the raw HTTP response
 * reported (`invalid_request_error`, `card_error`, ...). This is the same "log a bounded,
 * structured description, never the raw error object" discipline stripeWebhook.ts's
 * signature-rejection logging already established, applied to the other direction (a request
 * *this* server made to Stripe, not one Stripe made to us).
 */
function logStripeRequestFailure(request: FastifyRequest, operation: string, error: unknown): void {
  if (error instanceof Stripe.errors.StripeError) {
    request.log.error(
      {
        event: 'stripe_request_failed',
        operation,
        stripeErrorType: error.type,
        stripeErrorRawType: error.rawType,
        stripeErrorCode: error.code,
        stripeErrorParam: error.param,
        stripeRequestId: error.requestId,
        stripeStatusCode: error.statusCode,
        stripeDocUrl: error.doc_url,
      },
      'Stripe rejected a request this server made',
    );
    return;
  }
  request.log.error(
    {
      event: 'stripe_request_failed',
      operation,
      failure: describeError(error),
    },
    'A billing request failed for a reason other than a Stripe API rejection',
  );
}

export async function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    bodyLimit: MAX_SCREENPLAY_REQUEST_BODY_BYTES,
    logger: {
      level: process.env.NODE_ENV === 'production' ? 'info' : 'warn',
      redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers.set-cookie'],
      /*
       * A test seam, and one worth the surface it costs: Fastify wraps the logger with its own
       * serializers, so what a handler *passes* to `log.error` and what actually reaches stdout are
       * different objects. Asserting on a spy proves only the former -- which is exactly how a
       * defect that erased the SQLSTATE from every production log line passed a full test suite.
       * With a stream injected, a test can read the emitted line.
       */
      ...(options.logStream ? { stream: options.logStream } : {}),
    },
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // Global per-client cap, ahead of every route including `/api/auth/*` and `/api/health` --
  // "regardless of endpoint" per plan.md, and Better Auth's own limiter (auth.ts) never sees
  // anything outside `/api/auth/*` to begin with. `fastify-plugin` (which this plugin uses
  // internally) breaks the usual encapsulation, so this applies to every route the whole app
  // registers -- not just ones declared after this line -- but it is registered first anyway so
  // that is never load-bearing.
  await app.register(fastifyRateLimit, {
    max: options.rateLimit?.max ?? DEFAULT_API_RATE_LIMIT_MAX,
    timeWindow: options.rateLimit?.timeWindowMs ?? DEFAULT_API_RATE_LIMIT_WINDOW_MS,
    // Railway's edge sends the client's real address as `X-Real-IP`; Fastify's own `request.ip`
    // reflects the proxy's address instead unless `trustProxy` is configured, which this app does
    // not do. Left at the plugin's own default key (`request.ip`), every request behind Railway's
    // proxy would collapse onto one shared bucket -- exactly the failure mode already fixed for
    // Better Auth's own rate limiter in auth.ts (`advanced.ipAddress.ipAddressHeaders`), for the
    // identical reason.
    keyGenerator(request) {
      const realIp = request.headers['x-real-ip'];
      return typeof realIp === 'string' ? realIp : request.ip;
    },
    // Scoped to the API. This cap exists to bound work that reaches the application and the
    // database; static asset serving does neither, and counting it spends the budget on the wrong
    // thing. One page load pulls the bundle, the stylesheet and several font files, so an
    // all-routes cap is consumed by ordinary browsing -- a writer reloading a few times in a
    // minute can exhaust it, and the browser system suite did exactly that, exhausting it partway
    // through a run and failing whichever test happened to be last.
    //
    // Note this is deliberately not the same boundary as the origin guard's (`/api/projects`,
    // `/api/screenplays`, `/api/deleted`): `/api/auth/*` must be capped too, and is the endpoint
    // that most needs it.
    allowList: (request) => !request.url.startsWith('/api'),
  });
  // See the `onSend` hook below: this marks a reply as "serving index.html via the SPA
  // fallback" structurally, so the no-cache override there does not depend on sniffing a
  // Content-Type header that a 304 response is free to omit.
  app.decorateReply('indexFallback', false);
  const typedApp = app.withTypeProvider<ZodTypeProvider>();
  app.setErrorHandler((error, request, reply) => {
    if (error.statusCode === 413) return reply.code(413).send({ error: 'Request too large' });
    // @fastify/rate-limit (registered above) throws rather than replying directly, so its 429
    // would otherwise fall into the generic 4xx branch below and come back as the misleading
    // "Invalid request" -- nothing about a rate-limited request was invalid.
    if (error.statusCode === 429) return reply.code(429).send({ error: 'Too many requests' });
    // The whole workspace resolves a single zod v4 install (verified via `pnpm prune` and the
    // lockfile: apps/api and @finaler-draft/screenplay both depend on the identical pinned
    // version, and pnpm dedupes them to one copy in the store), so `instanceof` reliably
    // recognizes a ZodError raised from either package's `.parse()` calls. A prior string-based
    // `error.name === 'ZodError'` fallback existed only to bridge two distinct ZodError classes
    // from two different zod majors coexisting in one process; that hazard no longer exists, so
    // the fallback was removed rather than kept as unexplained defense in depth.
    if (error instanceof z.ZodError) return reply.code(400).send({ error: 'Invalid request' });
    if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500)
      return reply.code(error.statusCode).send({ error: 'Invalid request' });
    /*
     * **The one line a production incident will be diagnosed from.** It used to carry the error's
     * class name and nothing else, which for a `pg` error is literally `error` and for most
     * application errors is `Error` -- so a deadlock, a pool timeout, a constraint violation and a
     * null dereference were indistinguishable. `describeError` supplies a bounded allowlist
     * (SQLSTATE, constraint, routine, stack, one level of `cause`) while still refusing the fields
     * that can carry row data; see `errorDescription.ts` for which fields, and why each.
     *
     * The route is logged alongside it rather than left to Fastify's own request line, so one grep
     * for this event yields both the failure and where it happened. The route *pattern* is used,
     * not the resolved URL: the resolved path carries ids, and the pattern is what groups repeated
     * occurrences of the same fault.
     */
    // Described once and used twice: the log line and the `error_events` row must agree, and
    // describing twice would also walk the stack and run the scrubber twice per failure.
    const described = describeError(error);
    const context = {
      event: 'request_failed' as const,
      method: request.method,
      // The screen, from the browser's own header -- validated, because it is untrusted input.
      clientRoute: readClientRoute(request.headers[CLIENT_ROUTE_HEADER]),
      requestId: request.id,
      route: request.routeOptions.url ?? 'unmatched',
      // Present only once the authentication hook has run, which is exactly right: a 500 from an
      // unauthenticated route has no actor to name, and guessing one would be worse than a null.
      userId: request.actorId,
    };
    request.log.error({ ...context, failure: described }, 'Request failed');
    /*
     * Deliberately not awaited, and deliberately after the log line. The log is the record; this is
     * the index. `record` returns `void` rather than a promise precisely so this call site cannot
     * accidentally make a failed request wait on a database write -- see `errorEvents.ts`.
     */
    options.errorEvents?.record(described, context);
    return reply.code(500).send({ error: 'Internal server error' });
  });
  app.addHook('onSend', async (request, reply) => {
    // Every response under /api/ carries or reflects authenticated state (screenplay titles,
    // project membership, even the shape of an auth error), so plan.md requires this explicitly
    // rather than leaving it to a CDN's content-type heuristics -- see "Consequences that must
    // be honored" in the deployment topology section, which cites a real Railway CDN
    // misconfiguration incident as the reason this is not optional. Keyed on the URL prefix
    // alone, so it applies uniformly to success and error responses alike, including routes
    // registered later in this function.
    if (request.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'private, no-store');
      return;
    }
    // index.html is the one file the static plugin below serves whose content changes without
    // its URL changing -- unlike a content-hashed asset, a new deploy still answers at `/`. It
    // must never be served `immutable`, unlike everything else that plugin serves.
    //
    // This cannot be done through `@fastify/static`'s own `setHeaders` option: reading its
    // installed source (serveFileHandler in @fastify/static's index.js) shows `setHeaders` runs,
    // then the plugin unconditionally calls `reply.headers(headers)` with its own computed
    // Cache-Control immediately afterward, clobbering whatever `setHeaders` set. An `onSend` hook
    // runs later in the reply lifecycle, after the route handler (and the plugin's own header
    // assignment) has already completed, so it is the layer this can actually be overridden from.
    //
    // Identified structurally (request URL for the two paths the plugin serves index.html at
    // directly, plus the `indexFallback` reply decorator the SPA-fallback handler below sets),
    // not by sniffing the response's Content-Type header. An earlier version of this hook keyed
    // off `Content-Type: text/html`, which works for a normal 200 but not for a conditional
    // request that revalidates to 304: reading `@fastify/send`'s installed source (the
    // `@fastify/send` dependency `@fastify/static` uses internally) shows its 304 path explicitly
    // deletes `Content-Type` from the response before sending it (see `send.js`'s
    // `sendNotModified`). A content-type sniff therefore silently stopped applying to every
    // conditionally-revalidated request for index.html, leaving the plugin's default
    // `public, max-age=31536000, immutable` policy in place instead -- letting a browser cache
    // the app shell, and any embedded security code, as immutable for a year. Checking the
    // request/response shape instead of a header that a valid HTTP response is free to omit
    // closes that gap for every status code index.html can be served with, 200 or 304 alike.
    if (
      options.serveClient &&
      (request.url === '/' || request.url === '/index.html' || reply.indexFallback)
    ) {
      reply.header('Cache-Control', 'no-cache');
    }
  });
  typedApp.get(
    '/api/health',
    {
      schema: {
        response: {
          200: z.object({ status: z.literal('ok') }),
          503: z.object({ status: z.literal('unavailable') }),
        },
      },
    },
    async (_request, reply) => {
      if (options.databaseReady && !(await options.databaseReady())) {
        return reply.code(503).send({ status: 'unavailable' as const });
      }
      return { status: 'ok' as const };
    },
  );

  // See `BuildAppOptions.testMail`'s comment: this route exists at all only under
  // `FINALER_SYSTEM_TEST`, never in a real deployment, and it is registered here -- ahead of the
  // actor-authorization hook below -- deliberately unauthenticated, the same as `/api/health`: a
  // Playwright spec reads it before it has a session to authenticate with (it needs the
  // verification link to *get* a session in the first place).
  // Two independent conditions, deliberately. `options.testMail` alone is not enough: this route
  // returns the body of the most recent email sent to an address, which is how a Playwright spec
  // follows a real verification link -- and that body contains live password-reset and
  // verification tokens. `FINALER_SYSTEM_TEST`, the flag that sets `testMail` upstream, is not a
  // production kill switch: `server.ts` also uses it to *relax* the "persistence required in
  // production" check, so it is a variable that can plausibly be set in a production-shaped
  // environment. One misplaced environment variable must not be enough to serve account-recovery
  // tokens to anyone who asks, so the route additionally refuses to exist under
  // `NODE_ENV=production` regardless of what it was passed.
  /*
   * Throws a deliberately realistic failure, so that looking at one log line and one
   * `error_events` row shows every guard working at once:
   *
   *  - the **message** carries a connection string, which must come back `[redacted]`;
   *  - the **cause** is `pg`-shaped with `40P01`, so `error_code` must show the SQLSTATE even
   *    though the outer error has none -- the wrapped shape that was a real defect;
   *  - the cause's **`detail`** names an email address, which must not appear anywhere.
   *
   * Unauthenticated and registered ahead of the actor hook, like `/api/test/last-mail`: forcing an
   * error should not require a session, since the point is to inspect the logging.
   */
  if (options.testErrors === true && process.env.NODE_ENV !== 'production') {
    typedApp.get('/api/test/boom', {}, async () => {
      const databaseFailure = Object.assign(new Error('deadlock detected'), {
        code: '40P01',
        constraint: 'document_revisions_pkey',
        detail: 'Process 123 waits for ShareLock on a row held by writer@example.test',
        routine: 'DeadLockReport',
        schema: 'public',
        severity: 'ERROR',
        table: 'document_revisions',
      });
      throw new Error(
        'Could not save the revision via postgres://app:s3cr3t-p4ssw0rd@db.internal:5432/finaler',
        { cause: databaseFailure },
      );
    });
  }

  if (options.testMail && process.env.NODE_ENV !== 'production') {
    typedApp.get(
      '/api/test/last-mail',
      {
        schema: {
          querystring: z.object({ to: z.string() }),
          response: {
            200: z.object({ subject: z.string(), text: z.string() }),
            404: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const message = options.testMail!.latestTo(request.query.to);
        if (!message) return reply.code(404).send({ error: 'No mail recorded for that address' });
        return { subject: message.subject, text: message.text };
      },
    );
  }

  if (options.stripe) {
    const stripe = options.stripe;
    // Registered inside a child `register` context so the raw-body content type parser below is
    // scoped to this one route -- Fastify's plugin encapsulation means a parser added on `scoped`
    // shadows the parent app's default JSON parser only for routes registered on `scoped` itself,
    // never for routes registered directly on `app`/`typedApp` elsewhere in this function. This is
    // Fastify's own documented pattern for a webhook route that needs its raw body (plan.md:
    // "The webhook route needs the raw request body. Fastify's JSON parser will consume and
    // re-serialize the body, which invalidates the signature. Register a raw-body content type
    // parser scoped to that route only; do not disable JSON parsing globally").
    // `app.test.ts`'s "still parses JSON normally on a sibling route" test is what proves this
    // scoping actually holds, rather than this comment being the only evidence.
    await app.register(async (scoped) => {
      scoped.addContentTypeParser(
        'application/json',
        { parseAs: 'buffer' },
        (_request, body, done) => done(null, body),
      );
      scoped.post('/api/webhooks/stripe', async (request, reply) => {
        // Cheap defence-in-depth check ahead of the signature verification below (stripeIpAllowlist.ts's
        // module comment covers why this fails open rather than closed). Reuses the same
        // `x-real-ip`-first resolution as the global rate limiter's `keyGenerator` above, for the
        // identical reason: behind Railway's proxy, Fastify's own `request.ip` is the proxy's
        // address, not the caller's.
        const realIp = request.headers['x-real-ip'];
        const sourceIp = typeof realIp === 'string' ? realIp : request.ip;
        if (stripe.ipAllowlist && !stripe.ipAllowlist.isAllowed(sourceIp)) {
          request.log.warn(
            { event: 'stripe_webhook_ip_rejected' },
            "Rejected a webhook request from an IP outside Stripe's published range",
          );
          return reply.code(403).send({ error: 'Forbidden' });
        }
        const signatureHeader = request.headers['stripe-signature'];
        if (typeof signatureHeader !== 'string') {
          return reply.code(400).send({ error: 'Missing Stripe-Signature header' });
        }
        let event: Stripe.Event;
        try {
          // Verified before anything about the payload is trusted (plan.md: "Verify the webhook
          // signature on every event ... before parsing or acting on anything"). `request.body`
          // is the raw `Buffer` the content type parser above handed back, byte-identical to what
          // Stripe sent and signed -- never Fastify's own re-serialized JSON, which would not
          // match the signature.
          event = stripe.client.webhooks.constructEvent(
            request.body as Buffer,
            signatureHeader,
            stripe.webhookSecret,
          );
        } catch (error) {
          // Never logs the error object itself: `constructEvent`'s thrown
          // `StripeSignatureVerificationError` carries the raw header and payload it failed to
          // verify, which must not reach the logs. Same convention as the global error handler
          // above -- only the error's name.
          //
          // The message text itself carries an actionable hint, though, for the same reason
          // `logStripeRequestFailure` above exists: a bare "rejected" line here is a confusing
          // dead end from the outside. This route's most common real cause of rejection isn't an
          // attack -- it's a stale `STRIPE_WEBHOOK_SECRET`: `stripe listen` (the standard local
          // dev tool for receiving real events) prints a fresh `whsec_...` every time it starts,
          // and a leftover value from a previous session in `.env` produces exactly this
          // rejection with no indication of why. Naming that possibility directly turns a
          // confusing dead end into a one-line diagnosis, without logging anything from the
          // header or payload that caused it.
          request.log.warn(
            {
              event: 'stripe_webhook_signature_rejected',
              // `describeError` drops `message` for every `Stripe*` class, which is what keeps the
              // raw header and payload this error carries out of the log. The actionable hint
              // below is this route's own text, not the error's.
              failure: describeError(error),
            },
            'Rejected a webhook request with an invalid or missing signature -- if this is ' +
              'unexpected, check that STRIPE_WEBHOOK_SECRET matches the currently running ' +
              '`stripe listen` session (it prints a fresh whsec_ value every time it starts) or ' +
              'the signing secret configured for this endpoint in the Stripe Dashboard',
          );
          return reply.code(400).send({ error: 'Invalid signature' });
        }
        const outcome = await dispatchStripeEvent(stripe.store, stripe.client, event);
        request.log.info(
          { event: 'stripe_webhook_processed', type: event.type, outcome },
          'Processed a Stripe webhook event',
        );
        return reply.code(200).send({ received: true });
      });
    });
  }

  if (options.railwayAlerts) {
    const railwayAlerts = options.railwayAlerts;
    // One dedupe cache per `buildApp` call, i.e. one per running process in production (`server.ts`
    // calls this once) and one fresh instance per test -- see `createRailwayAlertDedupe`'s own
    // comment in railwayAlerts.ts for why an in-process cache, scoped to this route's closure
    // rather than threaded through `RailwayAlertsPort`, is the right lifetime for it.
    const dedupe = createRailwayAlertDedupe();
    // Deliberately not `typedApp`/a declared `schema.body`: this route's own shared-secret check
    // must run before anything about the body is trusted, and doing that ahead of a zod-schema
    // `preValidation` binding would need the same scoped-`register` dance `stripe`'s webhook route
    // uses for its raw-body parser. Simpler to keep this route's own ordering explicit and manual,
    // the same choice `stripeWebhook`'s route already made for its own (different) reason.
    app.post('/api/webhooks/railway', async (request, reply) => {
      // Checked first, before the body is parsed into anything this route trusts -- requirement 1
      // in progress/deployment-crash-alerts.md. This is the *entire* authentication boundary for
      // this route: Railway's webhook delivery carries no signature to verify (railwayAlerts.ts's
      // own module comment has the full reasoning for why there is nothing resembling
      // `stripeWebhook.ts`'s `constructEvent` here).
      const headerValue = request.headers[RAILWAY_WEBHOOK_SECRET_HEADER];
      if (
        !secretsMatch(
          railwayAlerts.secret,
          typeof headerValue === 'string' ? headerValue : undefined,
        )
      ) {
        // Never logs the supplied header value, or even whether one was supplied at all --
        // matching `stripeWebhook`'s own never-log-the-rejected-credential discipline. A log line
        // that confirmed "a header was present but wrong" would hand a prober exactly the signal
        // this check exists to deny.
        request.log.warn(
          { event: 'railway_webhook_secret_rejected' },
          'Rejected a Railway webhook request with a missing or incorrect shared-secret header',
        );
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      const parsed = railwayWebhookEventSchema.safeParse(request.body);
      if (!parsed.success) {
        request.log.warn(
          { event: 'railway_webhook_payload_rejected' },
          'Rejected a Railway webhook request whose payload did not match the documented shape',
        );
        return reply.code(400).send({ error: 'Invalid payload' });
      }
      const webhookEvent = parsed.data;

      if (!isAlertableRailwayEvent(webhookEvent)) {
        // 2xx and no email -- requirement 3. Alerting on a successful deploy, a build starting,
        // or a removal trains the reader to ignore this inbox, which is the same failure as never
        // building the route at all.
        request.log.info(
          { event: 'railway_webhook_acknowledged', type: webhookEvent.type },
          'Acknowledged a Railway webhook event that is not alertable',
        );
        return reply.code(200).send({ received: true });
      }

      const dedupeKey = railwayAlertDedupeKey(webhookEvent);
      if (dedupe.hasSeen(dedupeKey)) {
        // Still 2xx: from Railway's side this delivery is indistinguishable from one that was
        // handled normally, and acknowledging it as such is what stops the retry, not a 4xx/5xx
        // that would invite yet another one.
        request.log.info(
          { event: 'railway_webhook_deduplicated', type: webhookEvent.type },
          'Suppressed a duplicate deployment alert -- likely a retried delivery',
        );
        return reply.code(200).send({ received: true });
      }

      try {
        await railwayAlerts.mail.send({
          to: railwayAlerts.mailTo,
          subject: railwayAlertSubject(webhookEvent),
          text: railwayAlertText(webhookEvent),
        });
      } catch (error) {
        // 5xx, deliberately -- requirement 7. Unlike `feedback.ts`, where the database row is
        // authoritative and the notification email is best-effort, the email *is* the entire
        // point of this route. Returning 200 here would tell Railway's bounded retry the alert
        // was delivered when it was not, reproducing the exact silent failure this route exists
        // to close.
        request.log.error(
          {
            event: 'railway_webhook_mail_failed',
            // Same reasoning as `feedback.ts`: a mail-send failure can name the recipient.
            failure: describeError(error, { withholdMessage: true }),
          },
          'Failed to send a deployment alert email',
        );
        return reply.code(502).send({ error: 'Failed to send the deployment alert email' });
      }

      // Marked seen only now, after the send has actually succeeded -- never before attempting
      // it. See `RailwayAlertDedupe`'s own comment for why marking it earlier would let a
      // transient mail failure permanently suppress the very retry that was Railway's only
      // mechanism for getting the alert out at all.
      dedupe.markSeen(dedupeKey);
      request.log.info(
        { event: 'railway_webhook_alert_sent', type: webhookEvent.type },
        'Sent a deployment alert email',
      );
      return reply.code(200).send({ received: true });
    });
  }

  if (options.auth) {
    app.route({
      method: ['GET', 'POST'],
      url: '/api/auth/*',
      async handler(request, reply) {
        try {
          // Better Auth receives a web `Request` and so has no access to the socket -- it can only
          // resolve a client IP from a header. `auth.ts` points it at `x-real-ip`, which Railway's
          // proxy sends; nothing sends it on a direct connection, and Better Auth's fallback when
          // no address resolves is a **single shared bucket per path for every client combined**
          // (confirmed in the installed `api/rate-limiter/index.mjs`: `NO_TRUSTED_IP_KEY`). That is
          // worse than no limit -- one abusive client exhausts it and locks out everyone -- and it
          // is what the owner saw locally as "Rate limiting could not determine a client IP".
          //
          // Filling it in from Fastify's own view of the connection, and only when absent, restores
          // per-client buckets wherever there is no proxy. Behind Railway the header is already
          // present and is left exactly as received.
          //
          // Known limitation, unchanged by this and worth stating plainly: a client that reaches
          // the API directly can still set `x-real-ip` itself and rotate it to evade the limit.
          // Closing that needs `advanced.ipAddress.trustedProxies` so the header is only believed
          // from a known proxy, which is a deployment-topology decision rather than a code one.
          const forwardedHeaders = fromNodeHeaders(request.headers);
          if (!forwardedHeaders.has('x-real-ip') && request.ip) {
            forwardedHeaders.set('x-real-ip', request.ip);
          }
          const response = await options.auth!.handler(
            new Request(new URL(request.raw.url ?? request.url, options.auth!.baseUrl).toString(), {
              method: request.method,
              headers: forwardedHeaders,
              ...(request.method === 'GET' || request.method === 'HEAD'
                ? {}
                : { body: JSON.stringify(request.body) }),
            }),
          );
          response.headers.forEach((value, key) => reply.header(key, value));
          return reply.code(response.status).send(response.body ? await response.text() : null);
        } catch (error) {
          request.log.error(
            // The audit named this site alongside the global handler: a 500 out of the auth
            // proxy used to say only `Error`, which covers a Better Auth fault, a failed
            // database round trip and an unreachable mail provider alike. Credentials are in
            // the request *body*, which is never logged -- not in the error description.
            { event: 'auth_request_failed', failure: describeError(error) },
            'Authentication request failed',
          );
          return reply.code(500).send({ error: 'Authentication failed' });
        }
      },
    });
  }

  // Every option whose routes sit behind the authenticated-actor hook below must be listed here,
  // or the hook is not registered at all and those routes run with `request.actorId` undefined --
  // not denied, *unauthenticated*. `restore` and `sharing` were both missing from this condition
  // (the first a latent gap: `server.ts` always supplies `projects` too, so the hook always
  // registered in production and the omission never showed). `sharingRoutes.test.ts`'s
  // "requires an authenticated session" case builds an app with `sharing` as the *only* store and
  // is what makes this list's completeness an asserted property rather than a coincidence of how
  // `server.ts` happens to wire things.
  if (
    options.auth &&
    (options.projects ||
      options.entitlements ||
      options.billing ||
      options.collab ||
      options.revisions ||
      options.restore ||
      options.sharing ||
      options.feedback ||
      options.accountDeletion)
  ) {
    // Runs as `preValidation`, not `preHandler`. Fastify's request lifecycle runs
    // preValidation -> schema validation -> preHandler -> the route handler, and before this
    // refactor every id/body check was a manual `.parse()` call inside the handler, i.e. later
    // than `preHandler`. So an unauthenticated request with a malformed id or body has always
    // been rejected for authentication first (401), never for validation (400). Declaring
    // `params`/`body` as route schemas moves validation ahead of `preHandler`; keeping this check
    // in `preValidation` (ahead of validation too) is what keeps that precedence, and that
    // precedence, byte-identical to before.
    //
    // `/api/entitlement`, `/api/billing`, and `/api/collab` share this hook rather than getting
    // their own: they carry the same authenticated-actor and same-origin requirements as every
    // other route here, and reporting entitlement state, minting a Checkout/Portal session, or
    // minting a connection token without knowing which actor is asking would defeat the point of
    // any of them -- the connection token in particular *is* this route's assertion of "this is
    // the actor the browser's own session cookie names," the one fact `apps/collab` can no longer
    // read off that cookie directly once `app` and `collab` are on two different hosts.
    app.addHook('preValidation', async (request, reply) => {
      if (
        !request.url.startsWith('/api/projects') &&
        !request.url.startsWith('/api/screenplays') &&
        !request.url.startsWith('/api/deleted') &&
        !request.url.startsWith('/api/entitlement') &&
        !request.url.startsWith('/api/billing') &&
        !request.url.startsWith('/api/collab') &&
        // The screenplay-invitations slice's two invitee-side prefixes. They carry the identical
        // authenticated-actor and same-origin requirements as everything else here, and for the
        // sharing routes specifically that is load-bearing rather than incidental: the invite
        // endpoint reports honestly whether an address has an account, which is only defensible
        // because reaching it at all requires an authenticated session (this hook) *and*
        // owner-or-editor membership on the project (`sharing.ts`'s own check). The inviter-side
        // routes sit under `/api/projects` and `/api/screenplays`, already listed above.
        !request.url.startsWith('/api/invitations') &&
        !request.url.startsWith('/api/shared-screenplays') &&
        // The "Send feedback" capture path. Carries the same authenticated-actor and same-origin
        // requirements as every other route here -- there is no anonymous path to support (the
        // brief is explicit: the one entry point is the signed-in Help menu), and the row this
        // route writes is attributed to `request.actorId`, never to anything a caller could name
        // in the body.
        !request.url.startsWith('/api/feedback') &&
        // Account deletion. Carries the same authenticated-actor and same-origin requirements as
        // every other route here, and both routes act on `request.actorId!` alone -- there is no
        // second account either one could be asked to name.
        !request.url.startsWith('/api/account')
      )
        return;
      // Checked ahead of the session lookup: a forged cross-origin request is rejected outright
      // rather than paying for a database-backed session check first.
      if (!isTrustedOrigin(request.headers.origin, options.auth!.trustedOrigins, request.method))
        return reply.code(403).send({ error: 'Cross-origin request rejected' });
      const actorId = await options.auth!.getActorId(fromNodeHeaders(request.headers));
      if (!actorId) return reply.code(401).send({ error: 'Authentication required' });
      // Account deletion's defense-in-depth recheck -- see `AuthPort.isAccountDeleted`'s own
      // comment for why this exists alongside, rather than instead of, the session-delete and
      // sign-in-refusal mechanisms that make it unreachable in the overwhelmingly common case.
      // Answered the identical way an absent session already is (a bare 401), never a reason
      // distinguishable from "not authenticated at all" -- a caller holding a session cookie for
      // a deleted account learns nothing from this response that a caller with no cookie at all
      // would not also see.
      if (options.auth!.isAccountDeleted && (await options.auth!.isAccountDeleted(actorId))) {
        return reply.code(401).send({ error: 'Authentication required' });
      }
      request.actorId = actorId;
    });
  }

  if (options.auth && options.collab) {
    const collabSecret = options.collab.secret;
    // The one route that closes the gap this whole slice exists for: the browser still has a
    // valid Better Auth session cookie against `app` (the `preValidation` hook above just proved
    // it), and that session is what authorizes minting a token scoped to a different purpose --
    // connecting to `apps/collab` -- rather than forwarding the session cookie itself, which
    // `apps/collab` cannot even receive once the two services are on different hosts. Deliberately
    // carries no role or entitlement: `apps/collab/src/authenticate.ts`'s
    // `resolveConnectionAuthorization` re-resolves both from the database at connection time,
    // exactly as it did before this slice, so this route's only job is asserting *who* is asking.
    typedApp.post(
      '/api/collab/connection-token',
      { schema: { response: { 200: connectionTokenResponseSchema } } },
      async (request) => {
        const now = new Date();
        const token = await mintConnectionToken(collabSecret, request.actorId!, now);
        return {
          token,
          expiresAt: new Date(now.getTime() + CONNECTION_TOKEN_TTL_MS).toISOString(),
        };
      },
    );
  }

  if (options.auth && options.entitlements) {
    const entitlementsStore = options.entitlements;
    typedApp.get(
      '/api/entitlement',
      { schema: { response: { 200: entitlementResponseSchema } } },
      async (request) =>
        describeEntitlement(await entitlementsStore.getSnapshot(request.actorId!, new Date())),
    );
    typedApp.put(
      '/api/entitlement/editable-screenplay',
      {
        schema: {
          body: switchEditableScreenplayInput,
          response: {
            200: switchEditableScreenplayResponseSchema,
            404: errorResponseSchema,
            409: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await entitlementsStore.switchEditableScreenplay(
          request.actorId!,
          request.body.screenplayId,
          new Date(),
        );
        if (result.outcome === 'not-a-candidate')
          return reply.code(404).send({ error: 'Screenplay not found' });
        if (result.outcome === 'cooldown')
          return reply.code(409).send({
            error: 'The editable screenplay was changed recently; try again once the cooldown ends',
          });
        return { screenplayId: result.screenplayId, updatedAt: result.updatedAt.toISOString() };
      },
    );
  }

  if (options.auth && options.billing) {
    const billing = options.billing;
    typedApp.post(
      '/api/billing/checkout-session',
      {
        schema: {
          body: checkoutSessionInput,
          response: { 200: checkoutSessionResponseSchema, 502: errorResponseSchema },
        },
      },
      async (request, reply) => {
        try {
          return await createCheckoutSession(billing, request.actorId!, request.body.plan);
        } catch (error) {
          logStripeRequestFailure(request, 'checkout_session', error);
          return reply.code(502).send({ error: 'Could not start checkout. Try again shortly.' });
        }
      },
    );
    typedApp.post(
      '/api/billing/portal-session',
      {
        schema: {
          response: {
            200: portalSessionResponseSchema,
            404: errorResponseSchema,
            502: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        try {
          const result = await createPortalSession(billing, request.actorId!);
          if (result.outcome === 'no-customer') {
            return reply
              .code(404)
              .send({ error: 'No billing account yet. Subscribe first to manage billing.' });
          }
          return { url: result.url };
        } catch (error) {
          logStripeRequestFailure(request, 'portal_session', error);
          return reply
            .code(502)
            .send({ error: 'Could not open billing management. Try again shortly.' });
        }
      },
    );
    typedApp.get(
      '/api/billing/subscription',
      { schema: { response: { 200: billingSubscriptionResponseSchema } } },
      async (request) =>
        describeBillingSubscription(
          await billing.store.getSubscriptionForUser(request.actorId!),
          billing.priceIds,
        ),
    );
    typedApp.get(
      '/api/billing/plans',
      { schema: { response: { 200: billingPlansResponseSchema, 502: errorResponseSchema } } },
      async (request, reply) => {
        try {
          return await fetchBillingPlans(billing);
        } catch (error) {
          logStripeRequestFailure(request, 'billing_plans', error);
          return reply.code(502).send({ error: 'Could not load pricing. Try again shortly.' });
        }
      },
    );
  }

  if (options.auth && options.projects) {
    typedApp.get(
      '/api/projects',
      { schema: { response: { 200: z.array(projectListItemSchema) } } },
      async (request) => options.projects!.listProjects(request.actorId!),
    );
    typedApp.post(
      '/api/projects',
      { schema: { body: createProjectInput, response: { 201: createProjectResponseSchema } } },
      async (request, reply) =>
        reply
          .code(201)
          .send(await options.projects!.createProject(request.actorId!, request.body.title)),
    );
    typedApp.patch(
      '/api/projects/:id',
      {
        schema: {
          params: idParam,
          body: renameInput,
          response: {
            200: renameResponseSchema,
            403: errorResponseSchema,
            404: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await options.projects!.renameProject(
          request.actorId!,
          request.params.id,
          request.body.title,
        );
        if (result === 'missing') return reply.code(404).send({ error: 'Project not found' });
        // 'Project owner access required', not 'editor': the owner-only-rename slice
        // (progress/owner-only-rename.md) narrowed renameProject from owner-or-editor to
        // owner-only, matching deleteProject/restoreProject below -- this message must say so, or
        // an editor refused here would read a sentence that names a bar they actually clear.
        if (result === 'forbidden')
          return reply.code(403).send({ error: 'Project owner access required' });
        return result;
      },
    );
    typedApp.delete(
      '/api/projects/:id',
      {
        schema: {
          params: idParam,
          response: {
            200: deleteResponseSchema,
            403: errorResponseSchema,
            404: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await options.projects!.deleteProject(request.actorId!, request.params.id);
        if (result === 'missing') return reply.code(404).send({ error: 'Project not found' });
        if (result === 'forbidden')
          return reply.code(403).send({ error: 'Project owner access required' });
        return result;
      },
    );
    typedApp.post(
      '/api/projects/:id/restore',
      {
        schema: {
          params: idParam,
          response: {
            200: renameResponseSchema,
            403: errorResponseSchema,
            404: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await options.projects!.restoreProject(request.actorId!, request.params.id);
        if (result === 'missing') return reply.code(404).send({ error: 'Project not found' });
        if (result === 'forbidden')
          return reply.code(403).send({ error: 'Project owner access required' });
        return result;
      },
    );
    typedApp.get(
      '/api/projects/:id/screenplays',
      { schema: { params: idParam, response: { 200: z.array(screenplayListItemSchema) } } },
      async (request) => options.projects!.listScreenplays(request.actorId!, request.params.id),
    );
    typedApp.post(
      '/api/projects/:id/screenplays',
      {
        schema: {
          params: idParam,
          body: createScreenplayInput,
          response: {
            201: createScreenplayResponseSchema,
            402: errorResponseSchema,
            403: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        try {
          return reply
            .code(201)
            .send(
              await options.projects!.createScreenplay(
                request.actorId!,
                request.params.id,
                request.body,
              ),
            );
        } catch (error) {
          // Checked ahead of `ForbiddenError`: entitlement enforcement (server.ts wraps
          // `options.projects` in `createEntitlementEnforcedProjectStore` before it ever reaches
          // here) throws its own distinct error type specifically so a billing-driven refusal is
          // never reported to the client -- or logged -- as a plain membership failure.
          //
          // 402 Payment Required, not 403: this slice adds a client (the free-tier limit prompt,
          // see routes/projects/$projectId/index.tsx) that needs to react specifically to "you
          // must pay to do this" and never to a plain membership failure -- the two used to share
          // 403 (set in slice 2, before any client needed to tell them apart), which is
          // indistinguishable without inspecting the message text. 402 is the status HTTP actually
          // reserves for this, and the distinction is real: 403 still means "you have no rights
          // here regardless of billing," 402 means "you have rights here, but not on the free
          // tier."
          if (error instanceof EntitlementLimitError)
            return reply.code(402).send({ error: error.message });
          if (error instanceof ForbiddenError)
            return reply.code(403).send({ error: 'Project editor access required' });
          throw error;
        }
      },
    );
    typedApp.get(
      '/api/screenplays/:id',
      {
        schema: {
          params: idParam,
          response: { 200: screenplayResponseSchema, 404: errorResponseSchema },
        },
      },
      async (request, reply) => {
        const screenplay = await options.projects!.getScreenplay(
          request.actorId!,
          request.params.id,
        );
        if (screenplay === 'missing')
          return reply.code(404).send({ error: 'Screenplay not found' });
        return screenplay;
      },
    );
    // The whole-document `PUT /api/screenplays/:id` this route group used to expose here is
    // deleted, along with the `version` column and 409 conflict handling it protected
    // (collaboration slice 1: the canonical screenplay is a projection of the Yjs document
    // `apps/collab` maintains, not a thing clients `PUT` -- see `progress/collaboration-slice-1.md`
    // and plan.md's "Collaboration, history, and restoration", which anticipates exactly this
    // deletion). Screenplay *content* is now written only through the Hocuspocus WebSocket
    // connection; this REST surface still reads it (`GET` above) and still manages the
    // library-level metadata below (rename, delete, restore).
    typedApp.patch(
      '/api/screenplays/:id',
      {
        schema: {
          params: idParam,
          body: renameInput,
          response: {
            200: renameResponseSchema,
            403: errorResponseSchema,
            404: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await options.projects!.renameScreenplay(
          request.actorId!,
          request.params.id,
          request.body.title,
        );
        if (result === 'missing') return reply.code(404).send({ error: 'Screenplay not found' });
        // 'Screenplay owner access required', not 'editor': narrowed from owner-or-editor by the
        // owner-only-rename slice (progress/owner-only-rename.md) -- see renameProject's own
        // comment above for the full reasoning, which applies identically here.
        if (result === 'forbidden')
          return reply.code(403).send({ error: 'Screenplay owner access required' });
        return result;
      },
    );
    typedApp.delete(
      '/api/screenplays/:id',
      {
        schema: {
          params: idParam,
          response: {
            200: deleteResponseSchema,
            403: errorResponseSchema,
            404: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await options.projects!.deleteScreenplay(
          request.actorId!,
          request.params.id,
        );
        if (result === 'missing') return reply.code(404).send({ error: 'Screenplay not found' });
        // Owner-only, narrowed by the owner-only-rename slice -- see renameScreenplay above.
        if (result === 'forbidden')
          return reply.code(403).send({ error: 'Screenplay owner access required' });
        return result;
      },
    );
    typedApp.post(
      '/api/screenplays/:id/restore',
      {
        schema: {
          params: idParam,
          response: {
            200: renameResponseSchema,
            403: errorResponseSchema,
            404: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await options.projects!.restoreScreenplay(
          request.actorId!,
          request.params.id,
        );
        if (result === 'missing') return reply.code(404).send({ error: 'Screenplay not found' });
        // Owner-only, narrowed by the owner-only-rename slice -- see renameScreenplay above.
        if (result === 'forbidden')
          return reply.code(403).send({ error: 'Screenplay owner access required' });
        return result;
      },
    );
    // Not `/api/projects/deleted`: `/api/projects/:id` already owns that path shape, so
    // `deleted` would bind as `:id` and fail UUID validation with a 400 before this handler
    // ever ran. Powers the Deleted page — see the ProjectStore.listDeleted interface comment
    // for how each collection is scoped to what the actor may actually restore.
    typedApp.get(
      '/api/deleted',
      { schema: { response: { 200: deletedResponseSchema } } },
      async (request) => options.projects!.listDeleted(request.actorId!),
    );
    // Not `/api/projects/shared-screenplays`, for exactly the reason `/api/deleted` is not
    // `/api/projects/deleted`: `/api/projects/:id` already owns that path shape, so the literal
    // segment would bind as `:id` and fail UUID validation with a 400 before this handler ran.
    // Its prefix is listed in the `preValidation` hook above alongside `/api/invitations`.
    typedApp.get(
      '/api/shared-screenplays',
      { schema: { response: { 200: z.array(sharedScreenplaySchema) } } },
      async (request) => options.projects!.listSharedScreenplays(request.actorId!),
    );
  }

  if (options.auth && options.revisions) {
    typedApp.get(
      '/api/screenplays/:id/revisions',
      {
        schema: {
          params: idParam,
          response: { 200: z.array(revisionListItemSchema), 404: errorResponseSchema },
        },
      },
      async (request, reply) => {
        const result = await options.revisions!.listRevisions(request.actorId!, request.params.id);
        if (result === 'missing') return reply.code(404).send({ error: 'Screenplay not found' });
        return result;
      },
    );
    // Historical preview's one addressable route (`revisionScreenplayId`/`revisionId` in a URL is
    // safe addressable state; screenplay text is not -- plan.md). The response carries the
    // revision's own immutable `screenplay`, never anything from the live, mutable
    // `screenplays.canonical_screenplay` row.
    typedApp.get(
      '/api/screenplays/:id/revisions/:revisionId',
      {
        schema: {
          params: idParam.extend({ revisionId: z.string().uuid() }),
          response: { 200: revisionDetailSchema, 404: errorResponseSchema },
        },
      },
      async (request, reply) => {
        const result = await options.revisions!.getRevision(
          request.actorId!,
          request.params.id,
          request.params.revisionId,
        );
        if (result === 'missing') return reply.code(404).send({ error: 'Revision not found' });
        return result;
      },
    );
    // Collaboration slice 4b's screenplay-aware diff. Compares `:revisionId`'s own immutable
    // canonical projection against either another stored revision (`?against=<uuid>`) or, with no
    // query param at all, the screenplay's *current* live projection -- the comparison
    // `plan.md`'s restore flow needs ("An authorized owner/editor previews a screenplay-aware diff
    // and confirms the target revision") without this route building restore itself. Membership-
    // only, the same bar the two routes above already set: a diff is read-only.
    typedApp.get(
      '/api/screenplays/:id/revisions/:revisionId/diff',
      {
        schema: {
          params: idParam.extend({ revisionId: z.string().uuid() }),
          querystring: z.object({ against: z.string().uuid().optional() }).strict(),
          response: { 200: revisionDiffResponseSchema, 404: errorResponseSchema },
        },
      },
      async (request, reply) => {
        const result = await options.revisions!.getRevisionDiff(
          request.actorId!,
          request.params.id,
          request.params.revisionId,
          request.query.against,
        );
        if (result === 'missing') return reply.code(404).send({ error: 'Revision not found' });
        return result;
      },
    );
    typedApp.post(
      '/api/screenplays/:id/revisions',
      {
        schema: {
          params: idParam,
          body: createRevisionInput,
          response: {
            200: createRevisionResponseSchema,
            403: errorResponseSchema,
            404: errorResponseSchema,
            // Collaboration slice 5's stale-epoch rejection on the HTTP write path -- see
            // `createRevisionInput`'s own comment in `revisions.ts`.
            409: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await options.revisions!.createRevision(
          request.actorId!,
          request.params.id,
          request.body,
        );
        if (result === 'missing') return reply.code(404).send({ error: 'Screenplay not found' });
        if (result === 'forbidden')
          return reply.code(403).send({ error: 'Screenplay editor access required' });
        if (result === 'stale-epoch')
          return reply.code(409).send({
            error:
              'This screenplay was restored to an earlier revision. Reload before saving a revision.',
          });
        return result;
      },
    );
  }
  if (options.auth && options.restore) {
    // Collaboration slice 5. Nested under the revision being restored rather than hung off the
    // screenplay: `POST /api/screenplays/:id/restore` already exists and means something entirely
    // different (undoing a *soft delete* -- `ProjectStore.restoreScreenplay`), and two unrelated
    // operations sharing one path would be a defect waiting to be written, not a tidy coincidence.
    typedApp.post(
      '/api/screenplays/:id/revisions/:revisionId/restore',
      {
        schema: {
          params: idParam.extend({ revisionId: z.string().uuid() }),
          body: restoreRevisionInput,
          response: {
            200: restoreResponseSchema,
            402: errorResponseSchema,
            403: errorResponseSchema,
            404: errorResponseSchema,
            409: errorResponseSchema,
            422: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await options.restore!.restoreRevision(
          request.actorId!,
          request.params.id,
          request.params.revisionId,
          request.body,
        );
        if (result === 'missing') return reply.code(404).send({ error: 'Revision not found' });
        if (result === 'forbidden')
          return reply.code(403).send({ error: 'Screenplay editor access required' });
        // 402, not 403, for the identical reason the free-tier screenplay limit answers 402 (see
        // `POST /api/projects/:id/screenplays` above): the account has rights here, just not on its
        // current tier, and the client shows an upgrade path rather than a dead end.
        if (result === 'entitlement-required')
          return reply.code(402).send({
            error:
              'Restoring a revision needs edit access to this screenplay. Make it your editable screenplay, or upgrade.',
          });
        if (result === 'unreadable-revision')
          return reply
            .code(422)
            .send({ error: 'This revision cannot be opened in the editor and was not restored.' });
        if (result === 'request-id-conflict')
          return reply
            .code(409)
            .send({ error: 'This restore request identifier belongs to another screenplay.' });
        if (result === 'stale-epoch')
          return reply.code(409).send({
            error: 'This screenplay has already moved on to a newer version. Reload and try again.',
          });
        return result;
      },
    );
  }
  if (options.auth && options.sharing) {
    const sharing = options.sharing;
    // One pair of handlers per operation, each reached from two routes that differ only in how the
    // scope is read out of the URL -- `sharing.ts` takes a `SharingScope`, so a project-scoped and a
    // screenplay-scoped invite are the same code path with the same authorization, not two
    // implementations that could drift. The alternative (one route taking the scope in the body)
    // was rejected: the scope decides who may act and what is granted, and a body field is the
    // wrong place for that.
    const memberParams = idParam.extend({
      // Better Auth user ids are opaque strings, not UUIDs (`user.id` is `text`), so this is
      // deliberately not `.uuid()`. Bounded rather than unbounded: an id is an identifier here, and
      // nothing this API issues approaches this length.
      userId: z.string().min(1).max(255),
    });
    const sharingViewSchema = {
      params: idParam,
      response: {
        200: sharingViewResponseSchema,
        403: errorResponseSchema,
        404: errorResponseSchema,
      },
    } as const;
    const inviteSchema = {
      params: idParam,
      body: inviteInput,
      response: {
        200: inviteResponseSchema,
        403: errorResponseSchema,
        404: errorResponseSchema,
      },
    } as const;
    const changeRoleSchema = {
      params: memberParams,
      body: changeRoleInput,
      response: {
        200: memberChangeResponseSchema,
        403: errorResponseSchema,
        404: errorResponseSchema,
      },
    } as const;
    const removeMemberSchema = {
      params: memberParams,
      response: {
        200: memberChangeResponseSchema,
        403: errorResponseSchema,
        404: errorResponseSchema,
      },
    } as const;

    // `'missing'` is 404 and `'forbidden'` is 403 throughout, the same information-hiding
    // convention the rest of this API uses: a non-member asking about a project gets the answer a
    // stranger gets, while a project *reviewer* -- who demonstrably can see the project -- gets a
    // 403 that admits it exists but not that they may share it.
    function scopeReplies<T>(
      reply: { code(status: 403 | 404): { send(body: { error: string }): T } },
      result: unknown,
    ): T | undefined {
      if (result === 'missing') return reply.code(404).send({ error: 'Not found' });
      if (result === 'forbidden')
        return reply.code(403).send({ error: 'Project editor access required to share' });
      return undefined;
    }

    for (const [path, toScope] of [
      [
        '/api/projects/:id/sharing',
        (id: string): SharingScope => ({ kind: 'project', projectId: id }),
      ],
      [
        '/api/screenplays/:id/sharing',
        (id: string): SharingScope => ({ kind: 'screenplay', screenplayId: id }),
      ],
    ] as const) {
      typedApp.get(path, { schema: sharingViewSchema }, async (request, reply) => {
        const result = await sharing.listSharing(request.actorId!, toScope(request.params.id));
        const refusal = scopeReplies(reply, result);
        if (refusal !== undefined) return refusal;
        return result as Exclude<typeof result, 'missing' | 'forbidden'>;
      });
    }

    for (const [path, toScope] of [
      [
        '/api/projects/:id/invitations',
        (id: string): SharingScope => ({ kind: 'project', projectId: id }),
      ],
      [
        '/api/screenplays/:id/invitations',
        (id: string): SharingScope => ({ kind: 'screenplay', screenplayId: id }),
      ],
    ] as const) {
      typedApp.post(path, { schema: inviteSchema }, async (request, reply) => {
        const result = await sharing.invite(
          request.actorId!,
          toScope(request.params.id),
          request.body,
        );
        const refusal = scopeReplies(reply, result);
        if (refusal !== undefined) return refusal;
        const outcome = result as Exclude<typeof result, 'missing' | 'forbidden'>;
        // 200 with an `outcome`, never a 4xx, for `'no-account'`/`'self'`/`'already-member'` -- see
        // `inviteResponseSchema`'s own comment. The message for the unknown-address case travels
        // from `NO_ACCOUNT_MESSAGE` (`sharing.ts`) rather than being written again here, so the one
        // sentence the owner asked to be able to reword lives in exactly one place.
        if (outcome.outcome === 'no-account')
          return { outcome: 'no-account' as const, message: NO_ACCOUNT_MESSAGE };
        return outcome;
      });
    }

    for (const [path, toScope] of [
      [
        '/api/projects/:id/members/:userId',
        (id: string): SharingScope => ({ kind: 'project', projectId: id }),
      ],
      [
        '/api/screenplays/:id/members/:userId',
        (id: string): SharingScope => ({ kind: 'screenplay', screenplayId: id }),
      ],
    ] as const) {
      typedApp.patch(path, { schema: changeRoleSchema }, async (request, reply) => {
        const result = await sharing.changeMemberRole(
          request.actorId!,
          toScope(request.params.id),
          request.params.userId,
          request.body.role,
        );
        const refusal = scopeReplies(reply, result);
        if (refusal !== undefined) return refusal;
        return result as Exclude<typeof result, 'missing' | 'forbidden'>;
      });
      typedApp.delete(path, { schema: removeMemberSchema }, async (request, reply) => {
        const result = await sharing.removeMember(
          request.actorId!,
          toScope(request.params.id),
          request.params.userId,
        );
        const refusal = scopeReplies(reply, result);
        if (refusal !== undefined) return refusal;
        return result as Exclude<typeof result, 'missing' | 'forbidden'>;
      });
    }

    // The project-ownership-transfer slice. Project scope only -- unlike every pair of routes
    // above, there is no screenplay-scoped counterpart, because there is no screenplay-scoped
    // owner to transfer (`shared_role` has no `'owner'` value; see `sharing.ts`'s own module
    // comment). The target id travels in the body, not the URL, because this route doesn't act on
    // the target the way `PATCH .../members/:userId` does -- it names a *second* account alongside
    // the one the URL already identifies (the project), the same reason `inviteInput.email` is a
    // body field rather than a path segment.
    typedApp.post(
      '/api/projects/:id/transfer-ownership',
      {
        schema: {
          params: idParam,
          body: transferOwnershipInput,
          response: {
            200: transferOwnershipResponseSchema,
            403: errorResponseSchema,
            404: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await sharing.transferOwnership(
          request.actorId!,
          request.params.id,
          request.body.targetUserId,
        );
        if (result === 'missing') return reply.code(404).send({ error: 'Project not found' });
        // 'owner access', not 'editor': unlike every other sharing route (owner-or-editor),
        // transferring ownership away is reserved for the current owner alone -- see
        // `transferOwnership`'s own doc comment in sharing.ts for why.
        if (result === 'forbidden')
          return reply
            .code(403)
            .send({ error: 'Project owner access required to transfer ownership' });
        return result;
      },
    );

    // The invitee side. `GET` needs no scope at all -- it is "what has been offered to me" -- and
    // the two writes take the invitation's own id, which carries its scope with it.
    typedApp.get(
      '/api/invitations',
      { schema: { response: { 200: z.array(incomingInvitationSchema) } } },
      async (request) => sharing.listInvitationsForUser(request.actorId!),
    );
    typedApp.post(
      '/api/invitations/:invitationId/respond',
      {
        schema: {
          params: z.object({ invitationId: z.string().uuid() }),
          body: respondToInvitationInput,
          response: { 200: respondToInvitationResponseSchema, 404: errorResponseSchema },
        },
      },
      async (request, reply) => {
        const result = await sharing.respondToInvitation(
          request.actorId!,
          request.params.invitationId,
          request.body,
        );
        // No 403 branch exists here on purpose: `respondToInvitation` scopes its lookup to
        // `invited_user_id = actorId`, so someone else's invitation id is `'missing'`. Answering
        // 403 would confirm that the id names a real invitation belonging to someone else.
        if (result === 'missing') return reply.code(404).send({ error: 'Invitation not found' });
        return result;
      },
    );
    // Revoking is the inviter-side withdrawal of an unanswered invitation, authorized from the
    // invitation's own project rather than from the URL -- which is why there is one route here
    // rather than one per scope.
    typedApp.delete(
      '/api/invitations/:invitationId',
      {
        schema: {
          params: z.object({ invitationId: z.string().uuid() }),
          response: {
            200: revokeInvitationResponseSchema,
            403: errorResponseSchema,
            404: errorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await sharing.revokeInvitation(
          request.actorId!,
          request.params.invitationId,
        );
        if (result === 'missing') return reply.code(404).send({ error: 'Invitation not found' });
        if (result === 'forbidden')
          return reply.code(403).send({ error: 'Project editor access required to share' });
        return result;
      },
    );
  }
  if (options.auth && options.feedback) {
    const feedback = options.feedback;
    typedApp.post(
      '/api/feedback',
      {
        // Replaces, rather than supplements, the global per-client IP cap this plugin attached
        // to every other route above (`fastifyRateLimit`'s `onRoute` hook is an if/else: a route
        // that declares its own `config.rateLimit` never also gets the plugin's default one --
        // confirmed by reading the installed `@fastify/rate-limit` source, not assumed from the
        // README's "plus the global one" phrasing, which describes the *merge* of unspecified
        // fields, not two independently-active checks). That is the correct tradeoff for this one
        // route, not an oversight: the owner asked for this limit keyed per *user*, not per IP,
        // specifically because several writers can share an office IP and the point of this limit
        // is bounding one account's submissions, not one address's. An unauthenticated flood
        // against this path is still cheap and still rejected (401, by the `preValidation` hook
        // above) before it ever reaches this `preHandler`; what this limit actually bounds is a
        // signed-in writer submitting faster than `FEEDBACK_SUBMISSIONS_PER_HOUR` allows.
        //
        // `hook: 'preHandler'`, not the inherited default `'onRequest'`: `keyGenerator` needs
        // `request.actorId`, which the `preValidation` hook above has not set yet at `onRequest`
        // time. Fastify's lifecycle is onRequest -> preParsing -> preValidation -> preHandler, so
        // `preHandler` is the earliest point this limit can key on the authenticated actor at all.
        config: {
          rateLimit: {
            max: FEEDBACK_SUBMISSIONS_PER_HOUR,
            timeWindow: FEEDBACK_RATE_LIMIT_WINDOW_MS,
            hook: 'preHandler',
            keyGenerator: (request) => request.actorId!,
          },
        },
        schema: {
          body: submitFeedbackInput,
          response: { 201: feedbackResponseSchema },
        },
      },
      async (request, reply) =>
        reply.code(201).send(await feedback.submitFeedback(request.actorId!, request.body)),
    );
  }
  if (options.auth && options.accountDeletion) {
    const accountDeletion = options.accountDeletion;
    // The confirmation-screen precheck (slice D's eventual caller): read-only, and takes no
    // flag, matching `accountDeletion.ts`'s own `findOwnedProjectsWithCollaborators` exactly --
    // see that function's comment for why a second call from `POST /api/account/delete` below
    // re-runs this same check rather than trusting whatever this route most recently returned.
    typedApp.get(
      '/api/account/owned-projects-with-collaborators',
      { schema: { response: { 200: ownedProjectsWithCollaboratorsResponseSchema } } },
      async (request) => ({
        projects: await accountDeletion.findOwnedProjectsWithCollaborators(request.actorId!),
      }),
    );
    typedApp.post(
      '/api/account/delete',
      {
        schema: {
          body: deleteAccountInput,
          response: { 200: deleteAccountResponseSchema, 502: errorResponseSchema },
        },
      },
      async (request, reply) => {
        const result = await accountDeletion.deleteAccount(request.actorId!, {
          deleteOwnedProjectsWithCollaborators: request.body.deleteOwnedProjectsWithCollaborators,
        });
        // `'stripe-cancellation-failed'` is the one outcome mapped to an HTTP status rather than
        // a 200 body -- the identical 502 every other Stripe-request failure in this file already
        // uses (`logStripeRequestFailure`'s own call sites), not a fourth case the response schema
        // needs to carry. `'deleted'`/`'owned-projects-have-collaborators'` are both 200 bodies:
        // neither is a failure of the request, the same "successful evaluation of a legitimate
        // request" framing `transferOwnershipResponseSchema`'s own comment gives `'not-a-member'`/
        // `'already-owner'`.
        if (result.outcome === 'stripe-cancellation-failed') {
          request.log.error(
            { event: 'account_deletion_stripe_cancellation_failed' },
            'Could not cancel the Stripe subscription for this account; the account was not deleted',
          );
          return reply
            .code(502)
            .send({ error: 'Could not cancel the subscription. Try again shortly.' });
        }
        return result;
      },
    );
  }
  if (options.serveClient) {
    // Vite emits content-hashed filenames (e.g. `index-CD6YQ5bG.js`), so every distinct build of
    // a given asset lives at its own URL forever -- `immutable` plus a one-year `maxAge` is
    // correct, not just permissive, because the URL itself changes the moment the content does.
    // `index.html` needs the opposite policy; see the `onSend` hook above for why that carve-out
    // has to live there instead of in this registration's own `setHeaders` option.
    await app.register(fastifyStatic, {
      root: options.clientRoot ?? new URL('../../web/dist/', import.meta.url),
      wildcard: false,
      maxAge: '1y',
      immutable: true,
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.method !== 'GET' || request.url.startsWith('/api/'))
        return reply.code(404).send({ error: 'Not found' });
      reply.indexFallback = true;
      return reply.sendFile('index.html');
    });
  }
  return app;
}

declare module 'fastify' {
  interface FastifyRequest {
    actorId?: string;
  }
  interface FastifyReply {
    indexFallback?: boolean;
  }
}
