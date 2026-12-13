import { expect, test } from '@playwright/test';
import { signIn, verifyEmail } from './testMail.js';

/**
 * Proves the `x-client-route` header reaches the API from a real browser, driven by the real
 * router.
 *
 * **This is the only test that exercises the router subscription at all.** `clientRoute.test.ts`
 * stubs `fetch` and sets the current route by hand, so it proves the request wrapper and the
 * module; `main.tsx`'s `router.subscribe('onResolved', …)` -- which is the thing that actually keeps
 * that module correct as a person navigates -- has no other coverage. A wrong subscription event, or
 * reading the first match instead of the leaf, would pass every unit test in the repository and
 * ship a header that is empty or names the wrong screen.
 *
 * Also asserts the value is a *pattern*: `/projects/$projectId`, not the resolved path with a real
 * project id in it. That distinction is the whole reason the API records the pattern -- a resolved
 * path would carry identifiers into `error_events` and split one fault into a row per project.
 */
test('every API call names the screen it came from, as a route pattern', async ({ page }) => {
  const token = crypto.randomUUID();
  const email = `writer-${token}@example.test`;
  const password = `test-${token}-safe-password`;

  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name').fill('Writer');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Confirm password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  // Waiting for this screen is what makes `verifyEmail` deterministic: without it the mailbox is
  // queried before the server has recorded the message, and the fetch fails on a race rather than
  // on anything this spec is about. `session-routing.spec.ts` waits the same way.
  await expect(page.getByRole('heading', { name: 'Check your email.' })).toBeVisible();
  await verifyEmail(page, email);
  await signIn(page, email, password);

  // On the dashboard, every API call should name the dashboard.
  await expect(page.getByRole('heading', { name: 'Your writing desk' })).toBeVisible();
  const dashboardRequest = page.waitForRequest(
    (request) => request.url().includes('/api/projects') && request.method() === 'GET',
  );
  await page.reload();
  /*
   * `/projects/`, with the trailing slash, is the router's own id for the **index** route under
   * `/projects` -- which is the leaf match, and so the screen. Pinned exactly rather than
   * normalized away: the value's job is to identify a screen, and the router's id is what does
   * that unambiguously. `readClientRoute` on the API side accepts a trailing slash for this reason.
   */
  expect((await dashboardRequest).headers()['x-client-route']).toBe('/projects/');

  // Inside a project, the *same* endpoint must now name the project screen -- which is exactly the
  // ambiguity the API route alone cannot resolve, and the reason this header exists.
  await page.getByLabel('New project title').fill('Feature');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByRole('link', { name: 'Feature' }).click();
  await expect(page.getByRole('heading', { name: 'Screenplays' })).toBeVisible();

  const projectRequest = page.waitForRequest(
    (request) => request.url().includes('/screenplays') && request.method() === 'GET',
  );
  await page.reload();
  const header = (await projectRequest).headers()['x-client-route'];
  expect(header).toBe('/projects/$projectId/');
  // A pattern, not a resolved path: no real id may appear in it.
  expect(header).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
});
