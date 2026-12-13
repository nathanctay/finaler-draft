/**
 * The screen the writer is on, as a route *pattern*, for the API to record against a 500.
 *
 * **Why this exists.** `error_events` records the API route a failure came from, and for most
 * endpoints that implies the screen closely enough -- `/api/screenplays/:id/revisions` is the
 * revisions view. It goes vague exactly where several screens share one endpoint
 * (`/api/entitlement` is read by the dashboard, the editor and the account page), and those are
 * the faults hardest to reproduce, because "which screen were you on" is the missing half.
 *
 * **Why a module-level value rather than a hook.** The single place every API call passes through
 * is `apiSession.ts`'s `request()`, which is a plain function called from mutations, loaders and
 * react-query callbacks -- not a React render, so there is no hook context to read a router from.
 * Importing the router there instead would be worse: `main.tsx` creates the router and the router's
 * loaders call the API, so the import would be circular. One tiny module both sides depend on,
 * written by a router subscription and read by the request wrapper, keeps the dependency acyclic
 * and keeps the router out of the network layer.
 *
 * **A pattern, never a resolved path.** The same reason the API records `request.routeOptions.url`
 * rather than `request.url`: a resolved path carries screenplay and project ids, which would both
 * put identifiers somewhere they do not belong and fragment one fault into a row per document.
 * TanStack Router's own route ids are already patterns (`/projects/$projectId/screenplays/
 * $screenplayId`), so there is nothing to strip -- this records what the router already calls it.
 */

/**
 * Bound on what is sent. Route patterns in this app are well under this; the cap exists because
 * this value crosses a network boundary and arrives at the server as untrusted input, so it should
 * be small at the source as well as checked at the destination.
 */
export const MAX_CLIENT_ROUTE_LENGTH = 120;

let currentRoute: string | undefined;

/**
 * Called from the router subscription in `main.tsx`. Takes the most specific matched route, which
 * is the leaf -- `/projects/$projectId/screenplays/$screenplayId` rather than its `/projects`
 * ancestor, since the leaf is the screen a person would name.
 */
export function setCurrentClientRoute(route: string | undefined): void {
  currentRoute =
    route === undefined || route === '' ? undefined : route.slice(0, MAX_CLIENT_ROUTE_LENGTH);
}

export function currentClientRoute(): string | undefined {
  return currentRoute;
}

/**
 * Test-only reset. Module state persists across tests in one file, and a route left set by one
 * test would silently satisfy another's assertion.
 */
export function resetCurrentClientRoute(): void {
  currentRoute = undefined;
}
