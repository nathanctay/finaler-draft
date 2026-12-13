/**
 * Reads the `x-client-route` header a browser sends with every API call, naming the screen the
 * writer was on (see `apps/web/src/clientRoute.ts`).
 *
 * **This is untrusted input and is treated as such.** Anyone can send this header with any value:
 * it is not authenticated, not signed, and reaches this code on unauthenticated routes too. Three
 * things follow, and each is a deliberate decision rather than general caution:
 *
 *  1. **It is validated against a shape, not merely length-capped.** A route pattern is a path made
 *     of path segments; anything else -- a sentence, a screenplay line, markup -- is rejected
 *     outright rather than truncated, because a truncated unknown string is still an unknown string
 *     in the column.
 *  2. **It never contributes to an error's fingerprint.** That is the property that keeps a hostile
 *     header from mattering: `error_events` is bounded because its row count is the number of
 *     distinct *faults*, and if this value were part of the identity, a client could spray a
 *     thousand different values at one fault and get a thousand rows. It is recorded the same way
 *     the request id and the acting account are -- as a detail of the most recent occurrence.
 *  3. **An unrecognizable value becomes `undefined`, not an error.** A bad header is not worth
 *     failing a request over; the request already failed, which is why this code is running.
 *
 * The strongest possible check would be an allowlist of the web app's real route patterns, but the
 * API does not and should not know the client's route tree -- that would couple a server to a
 * particular front end, and this header is deliberately optional so another client can omit it.
 * A shape check plus exclusion from the fingerprint bounds the damage to "one short junk string in
 * one nullable column of an already-failing request", which is proportionate.
 */

export const CLIENT_ROUTE_HEADER = 'x-client-route';

/** Matches the web app's own patterns and nothing conversational. */
export const MAX_CLIENT_ROUTE_LENGTH = 120;

/**
 * A leading slash, then slash-separated segments of word characters, dots, hyphens, and the `$`
 * that TanStack Router uses for a parameter (`/projects/$projectId/screenplays/$screenplayId`). A
 * trailing slash is allowed because the router's own index routes carry one (`/account/`).
 *
 * No spaces, no colons, no percent-encoding: a value needing any of those is not one of this app's
 * route patterns.
 */
const CLIENT_ROUTE_PATTERN = /^\/(?:[\w$.-]+\/?)*$/;

export function readClientRoute(value: unknown): string | undefined {
  // Fastify gives a repeated header as an array. A client sending two is doing something this does
  // not need to interpret, so it is refused rather than arbitrarily resolved to the first.
  if (typeof value !== 'string') return undefined;
  if (value.length === 0 || value.length > MAX_CLIENT_ROUTE_LENGTH) return undefined;
  return CLIENT_ROUTE_PATTERN.test(value) ? value : undefined;
}
