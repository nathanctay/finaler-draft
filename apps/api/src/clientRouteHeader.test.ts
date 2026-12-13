import { describe, expect, it } from 'vitest';
import { MAX_CLIENT_ROUTE_LENGTH, readClientRoute } from './clientRouteHeader.js';

/**
 * `x-client-route` is sent by a browser and is therefore attacker-controlled on every request,
 * including unauthenticated ones. This reader's whole job is deciding what not to believe, so most
 * of these tests are rejections.
 */

describe('readClientRoute', () => {
  describe('what it accepts', () => {
    it.each([
      '/',
      '/projects',
      '/account/',
      '/forgot-password',
      '/projects/$projectId',
      '/projects/$projectId/screenplays/$screenplayId',
      '/account_/delete',
      '/billing/canceled',
    ])('accepts %s, a real pattern from this app’s route tree', (route) => {
      // Taken from `apps/web/src/routeTree.gen.ts` rather than invented, so the shape check is
      // measured against what the client will actually send.
      expect(readClientRoute(route)).toBe(route);
    });
  });

  describe('what it refuses', () => {
    it('refuses a value that is not a string', () => {
      // Fastify hands a repeated header over as an array. A client sending two is doing something
      // this does not need to interpret, so it is refused rather than resolved to the first.
      expect(readClientRoute(['/projects', '/account'])).toBeUndefined();
      expect(readClientRoute(undefined)).toBeUndefined();
      expect(readClientRoute(42)).toBeUndefined();
    });

    it('refuses an empty string', () => {
      expect(readClientRoute('')).toBeUndefined();
    });

    it('refuses anything conversational, rather than truncating it', () => {
      /*
       * The decision this pins: a value that is not a path shape is rejected outright. Truncating
       * would leave an unknown string in the column -- shorter, but still whatever the caller sent,
       * which is how a screenplay line or an injected payload would end up stored.
       */
      const screenplayLine = 'INT. A WRITER’S PRIVATE SCENE - NIGHT';
      expect(readClientRoute(screenplayLine)).toBeUndefined();
      expect(readClientRoute('/projects <script>alert(1)</script>')).toBeUndefined();
      expect(readClientRoute('{"not":"a route"}')).toBeUndefined();
    });

    it('refuses a path with no leading slash', () => {
      expect(readClientRoute('projects')).toBeUndefined();
    });

    it.each([
      ['a space', '/pro jects'],
      ['a colon', '/projects/:id'],
      ['percent-encoding', '/projects/%2e%2e'],
      ['a query string', '/projects?id=1'],
      ['a fragment', '/projects#top'],
      ['an absolute URL', 'https://evil.test/projects'],
      ['a protocol-relative URL', '//evil.test/projects'],
      ['a newline', '/projects\nx'],
    ])('refuses %s', (_label, value) => {
      expect(readClientRoute(value)).toBeUndefined();
    });

    it('refuses a value longer than the cap', () => {
      const tooLong = `/${'a'.repeat(MAX_CLIENT_ROUTE_LENGTH)}`;
      expect(tooLong.length).toBeGreaterThan(MAX_CLIENT_ROUTE_LENGTH);
      expect(readClientRoute(tooLong)).toBeUndefined();
      // And accepts one exactly at it, so the bound is a ceiling rather than off by one.
      const atCap = `/${'a'.repeat(MAX_CLIENT_ROUTE_LENGTH - 1)}`;
      expect(atCap).toHaveLength(MAX_CLIENT_ROUTE_LENGTH);
      expect(readClientRoute(atCap)).toBe(atCap);
    });
  });
});
