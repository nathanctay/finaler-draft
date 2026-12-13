import '@fontsource/courier-prime/latin-400.css';
import '@fontsource/courier-prime/latin-700.css';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { createRouter } from '@tanstack/react-router';
import { routeTree } from './routeTree.gen.js';
import { setCurrentClientRoute } from './clientRoute.js';
import { applyPageGeometryCssVariables } from './pageGeometryCss.js';
import './styles.css';

// Must run before the first render: styles.css reads the page geometry exclusively through
// these custom properties, and an unset `--fd-page-*` variable would compute as invalid,
// leaving the affected property unset for that first paint.
applyPageGeometryCssVariables();

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const router = createRouter({ context: { queryClient }, defaultPreload: 'intent', routeTree });

/*
 * Keeps `clientRoute.ts` current so every API call can say which screen it came from. Subscribed to
 * `onResolved`, which fires once a navigation has actually settled on its matches -- an
 * `onBeforeLoad` subscription would report a route the writer may never arrive at if the load
 * redirects or fails.
 *
 * The *last* match is the leaf: TanStack Router's `matches` runs root-first, so the final entry is
 * the most specific route and the one a person would name as the screen they are on.
 */
router.subscribe('onResolved', () => {
  setCurrentClientRoute(router.state.matches.at(-1)?.routeId);
});

const root = document.getElementById('root');

if (!root) {
  throw new Error('Application root was not found.');
}

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
