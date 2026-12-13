import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  currentClientRoute,
  MAX_CLIENT_ROUTE_LENGTH,
  resetCurrentClientRoute,
  setCurrentClientRoute,
} from './clientRoute.js';
import { request } from './apiSession.js';

describe('clientRoute', () => {
  afterEach(() => {
    resetCurrentClientRoute();
    vi.unstubAllGlobals();
  });

  it('starts unset, so a call made before the first navigation sends nothing', () => {
    // Not a placeholder: the server treats absent and unrecognizable identically, so inventing a
    // value would only put a fiction in the column.
    expect(currentClientRoute()).toBeUndefined();
  });

  it('remembers the route it was given', () => {
    setCurrentClientRoute('/projects/$projectId/screenplays/$screenplayId');
    expect(currentClientRoute()).toBe('/projects/$projectId/screenplays/$screenplayId');
  });

  it.each([undefined, ''])('treats %p as unset rather than as a route', (value) => {
    setCurrentClientRoute('/projects');
    setCurrentClientRoute(value);
    expect(currentClientRoute()).toBeUndefined();
  });

  it('bounds what it will hold, since the value crosses a network boundary', () => {
    setCurrentClientRoute(`/${'a'.repeat(500)}`);
    expect(currentClientRoute()!.length).toBe(MAX_CLIENT_ROUTE_LENGTH);
  });
});

describe('request', () => {
  /** Typed by signature so `mock.calls` is typed, rather than cast at each read. */
  type FetchMock = ReturnType<
    typeof vi.fn<(input: string, init?: RequestInit) => Promise<Response>>
  >;

  function captureFetch(): FetchMock {
    const fetchMock: FetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function initOf(fetchMock: FetchMock): RequestInit {
    return fetchMock.mock.calls[0]![1] ?? {};
  }

  function headersOf(fetchMock: FetchMock): Record<string, string> {
    return (initOf(fetchMock).headers ?? {}) as Record<string, string>;
  }

  afterEach(() => {
    resetCurrentClientRoute();
    vi.unstubAllGlobals();
  });

  it('sends the current screen on every call, including a bodyless GET', async () => {
    /*
     * The bodyless case is the one that regressed in the obvious implementation: `request` used to
     * omit the headers object entirely when there was no body, so a GET -- which is most of this
     * app's traffic, and most of what 500s -- would have carried no route at all.
     */
    const fetchMock = captureFetch();
    setCurrentClientRoute('/projects/$projectId');
    await request('/api/projects');
    expect(headersOf(fetchMock)['x-client-route']).toBe('/projects/$projectId');
  });

  it('omits the header entirely before the router has resolved a route', async () => {
    const fetchMock = captureFetch();
    await request('/api/projects');
    expect(headersOf(fetchMock)['x-client-route']).toBeUndefined();
  });

  it('still sends content-type for a body, alongside the route', async () => {
    // The behaviour that existed before this header did; it must not have been displaced.
    const fetchMock = captureFetch();
    setCurrentClientRoute('/projects');
    await request('/api/projects', { body: JSON.stringify({ title: 'Draft' }), method: 'POST' });
    expect(headersOf(fetchMock)).toMatchObject({
      'content-type': 'application/json',
      'x-client-route': '/projects',
    });
  });

  it('lets a caller override a header it also sets', async () => {
    // Caller-supplied headers were spread last before, and still are -- a caller that sets its own
    // content-type must win.
    const fetchMock = captureFetch();
    setCurrentClientRoute('/projects');
    await request('/api/projects', {
      body: 'raw',
      headers: { 'content-type': 'text/plain' },
      method: 'POST',
    });
    expect(headersOf(fetchMock)['content-type']).toBe('text/plain');
  });

  it('keeps sending credentials, which the session depends on', async () => {
    const fetchMock = captureFetch();
    await request('/api/projects');
    expect(initOf(fetchMock).credentials).toBe('include');
  });
});
