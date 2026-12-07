import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RESOURCE_TITLE_MAX_LENGTH } from '@finaler-draft/config';
import type { SessionUser } from '../../api.js';
import {
  entitlementSnapshot,
  fakeJsonResponse,
  fetchMock,
  invalidateQueries,
  projectId,
  resetRouteHarness,
  routeState,
} from '../../test/routeHarness.js';

vi.mock('@tanstack/react-query', async () =>
  (await import('../../test/routeHarness.js')).reactQueryMock(),
);
vi.mock('@tanstack/react-router', async (importOriginal) =>
  (await import('../../test/routeHarness.js')).reactRouterMock(importOriginal),
);

const { Route } = await import('./index.js');
const ProjectsPage = Route.options.component!;
const sessionUser: SessionUser = {
  createdAt: '2026-01-01T00:00:00.000Z',
  email: 'writer@example.com',
  emailVerified: true,
  id: 'writer-1',
  name: 'Writer',
};

function contextWithSession(user: SessionUser | null) {
  return { context: { queryClient: { ensureQueryData: vi.fn().mockResolvedValue(user) } } };
}

describe('projects page', () => {
  beforeEach(resetRouteHarness);

  it('redirects a signed-out visitor to /sign-in instead of rendering', async () => {
    const beforeLoad = Route.options.beforeLoad as
      | ((opts: ReturnType<typeof contextWithSession>) => Promise<void>)
      | undefined;
    expect(beforeLoad).toBeDefined();
    if (!beforeLoad) throw new Error('Projects beforeLoad is missing.');
    await expect(beforeLoad(contextWithSession(null))).rejects.toMatchObject({
      options: { to: '/sign-in' },
    });
    await expect(beforeLoad(contextWithSession(sessionUser))).resolves.toBeUndefined();
  });

  /**
   * The account menu's own behaviour (sign-out, Manage account, the sign-out-failure message) is
   * `accountMenu.test.tsx`'s responsibility now -- see that file's own comment on why this page
   * no longer carries a second copy of those assertions. What is still this page's own to prove:
   * that the one real control mounted here *is* that shared component, and that Deleted items
   * has no second, bare way in alongside it.
   */
  it('mounts the shared account menu, with no bare link to Deleted items alongside it', () => {
    render(<ProjectsPage />);
    expect(screen.getByRole('button', { name: 'Account menu' })).toBeVisible();
    expect(screen.queryByRole('link', { name: /deleted/i })).not.toBeInTheDocument();
  });

  it('displays project loading, error, data, and creation states', async () => {
    const user = userEvent.setup();
    routeState.query = { data: undefined, isError: false, isLoading: true };
    const { rerender } = render(<ProjectsPage />);
    expect(screen.getByText('Loading projects…')).toBeVisible();
    routeState.query = { data: undefined, isError: true, isLoading: false };
    rerender(<ProjectsPage />);
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    routeState.query = {
      data: [{ id: projectId, role: 'owner', title: 'Feature' }],
      isError: false,
      isLoading: false,
    };
    rerender(<ProjectsPage />);
    expect(screen.getByText('Feature')).toBeVisible();
    await user.type(screen.getByLabelText('New project title'), 'New Feature');
    fireEvent.submit(screen.getByRole('button', { name: 'New project' }).closest('form')!);
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    await vi.waitFor(() =>
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['projects'] }),
    );
  });

  /**
   * Asserts the Delete and Rename… *items*, not merely the presence of the menu that holds them.
   *
   * It used to assert the menu's presence as a proxy, which was exact while Delete was the only
   * item an owner's menu could contain. The screenplay-invitations slice added "Share…", which the
   * server offers to an owner *or* an editor (`sharing.ts`: owner-or-editor on the project, the
   * same `canEdit` bar every other project mutation uses), so an editor now has a menu with
   * something genuinely in it. The owner-only-rename slice (progress/owner-only-rename.md) then
   * added "Rename…" alongside Delete, both gated identically. The owner-only property this test is
   * named for is unchanged for either item, and is checked directly -- a strictly stronger
   * assertion than the proxy, since it would also catch either appearing in a menu that was
   * correctly shown.
   */
  it('shows Rename… and Delete only for a project the viewer owns, since renameProject/deleteProject are owner-only server-side', async () => {
    const user = userEvent.setup();
    routeState.query = {
      data: [
        { id: projectId, role: 'owner', title: 'Owned' },
        { id: `${projectId}-editor`, role: 'editor', title: 'Edited elsewhere' },
        { id: `${projectId}-reviewer`, role: 'reviewer', title: 'Reviewed elsewhere' },
      ],
      isError: false,
      isLoading: false,
    };
    render(<ProjectsPage />);

    await user.click(screen.getByRole('button', { name: 'Project actions for Owned' }));
    expect(screen.getByRole('menuitem', { name: 'Rename…' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Share…' })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    // An editor may share but must never be offered Rename… or Delete: both are owner-only
    // server-side, so either control would always answer 403.
    await user.click(screen.getByRole('button', { name: 'Project actions for Edited elsewhere' }));
    expect(screen.queryByRole('menuitem', { name: 'Rename…' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Share…' })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    // A reviewer can perform none of the three actions, so there is no menu at all rather than an
    // empty one.
    expect(
      screen.queryByRole('button', { name: 'Project actions for Reviewed elsewhere' }),
    ).not.toBeInTheDocument();
    // The rows themselves -- and the ability to open them -- are unaffected by role; only the
    // control for an action the viewer cannot perform is withheld.
    expect(screen.getByText('Edited elsewhere')).toBeVisible();
    expect(screen.getByText('Reviewed elsewhere')).toBeVisible();
  });

  describe('the New project title field', () => {
    beforeEach(() => {
      routeState.query = {
        data: [{ id: projectId, role: 'owner', title: 'Feature' }],
        isError: false,
        isLoading: false,
      };
    });

    it('carries noValidate, so the browser never renders its own "please fill out this field" bubble', () => {
      render(<ProjectsPage />);
      expect(screen.getByLabelText('New project title').closest('form')).toHaveAttribute(
        'novalidate',
      );
    });

    /**
     * The owner's own report: submitting a blank title used to produce only the browser's default
     * validation bubble. This proves the real refusal path -- a submit dispatched directly on the
     * form, bypassing any click on the New project button, is what `fireEvent.submit` lets through
     * that a click would not need to -- names the problem, in red, beneath the field, and never
     * reaches the server at all.
     */
    it('refuses a blank title and shows "Enter a title." instead of creating anything', () => {
      render(<ProjectsPage />);
      fireEvent.submit(screen.getByLabelText('New project title').closest('form')!);

      expect(screen.getByRole('alert')).toHaveTextContent('Enter a title.');
      expect(fetchMock).not.toHaveBeenCalledWith(
        '/api/projects',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('clears the message and focuses the field on a blank submit, since it is the only field', async () => {
      render(<ProjectsPage />);
      const input = screen.getByLabelText('New project title');
      fireEvent.submit(input.closest('form')!);
      expect(input).toHaveFocus();
      expect(input).toHaveAttribute('aria-invalid', 'true');
    });

    /**
     * **The owner's second report on this form**, in their own sequence: *"I don't enter a project
     * name and it displays the error. I then enter a project name and successfully create it, but
     * the error does not go away. It just stays there."*
     *
     * The message is not actually the stale one -- it is a *new* one, which is why it looked like a
     * message that would not clear. A successful create empties the field (`setTitle('')`), and the
     * form is still in its "a submit has been attempted" state, so the now-blank field immediately
     * fails its own not-blank rule again. The writer sees "Enter a title." the whole way through and
     * has no way to tell those two messages apart.
     *
     * A successful submission ends the logical session the submit attempt belonged to, so the
     * validation state has to end with it.
     */
    it('stops showing "Enter a title." after a successful create empties the field', async () => {
      const user = userEvent.setup();
      fetchMock.mockImplementation(async (path, init) => {
        if (path === '/api/projects' && init?.method === 'POST') {
          return fakeJsonResponse({ id: projectId, role: 'owner', title: 'Feature' });
        }
        return fakeJsonResponse([]);
      });
      render(<ProjectsPage />);
      const input = screen.getByLabelText('New project title');

      // The blank submit that puts the form into its submit-attempted state.
      fireEvent.submit(input.closest('form')!);
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a title.');

      await user.type(input, 'Feature');
      fireEvent.submit(input.closest('form')!);

      await vi.waitFor(() => expect(input).toHaveValue(''));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(input).toHaveAttribute('aria-invalid', 'false');
    });

    it('rejects a title whose trimmed length exceeds RESOURCE_TITLE_MAX_LENGTH', () => {
      render(<ProjectsPage />);
      const input = screen.getByLabelText('New project title');
      fireEvent.change(input, { target: { value: 'x'.repeat(RESOURCE_TITLE_MAX_LENGTH + 1) } });
      fireEvent.submit(input.closest('form')!);

      expect(screen.getByRole('alert')).toHaveTextContent(
        `Titles can be at most ${RESOURCE_TITLE_MAX_LENGTH} characters.`,
      );
    });
  });

  describe('the lapse-chooser banner', () => {
    const projectsData = [{ id: projectId, role: 'owner', title: 'Feature' }];
    const screenplayA = '317e84fe-704d-40b4-aeea-aec01f628931';
    const screenplayB = 'ef16e524-c280-48cf-9091-20e57dbf817f';

    function setEntitlement(entitlementData: unknown) {
      routeState.queries[JSON.stringify(['projects'])] = {
        data: projectsData,
        isError: false,
        isLoading: false,
      };
      routeState.queries[JSON.stringify(['entitlement'])] = {
        data: entitlementData,
        isError: false,
        isLoading: false,
      };
    }

    it('stays silent for an active subscriber', () => {
      setEntitlement(entitlementSnapshot({ tier: 'paid' }));
      render(<ProjectsPage />);
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('stays silent once a restricted account has chosen its editable screenplay', () => {
      setEntitlement(
        entitlementSnapshot({
          tier: 'restricted',
          editableScreenplayId: screenplayA,
          candidateScreenplayIds: [screenplayA, screenplayB],
        }),
      );
      render(<ProjectsPage />);
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('stays silent for a restricted account with nothing to choose among', () => {
      // A single candidate resolves on its own (entitlements.ts's `resolveEditableScreenplayId`)
      // without ever asking -- there is no choice to surface a banner about.
      setEntitlement(
        entitlementSnapshot({
          tier: 'restricted',
          editableScreenplayId: null,
          candidateScreenplayIds: [screenplayA],
        }),
      );
      render(<ProjectsPage />);
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('stays silent when the entitlement fetch itself errors -- advisory, not a gate, so it fails quiet rather than guessing', () => {
      routeState.queries[JSON.stringify(['projects'])] = {
        data: projectsData,
        isError: false,
        isLoading: false,
      };
      routeState.queries[JSON.stringify(['entitlement'])] = {
        data: undefined,
        isError: true,
        isLoading: false,
      };
      render(<ProjectsPage />);
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('explains the situation, with no screenplay title and no default, when several screenplays are candidates and none is chosen', () => {
      setEntitlement(
        entitlementSnapshot({
          tier: 'restricted',
          editableScreenplayId: null,
          candidateScreenplayIds: [screenplayA, screenplayB],
        }),
      );
      render(<ProjectsPage />);
      const banner = screen.getByRole('status');
      expect(banner).toHaveTextContent(/subscription has ended/i);
      expect(banner).toHaveTextContent(/make this one editable/i);
      // No title list and no default pick: plan.md forbids the system choosing on the writer's
      // behalf, and the owner's own design is that the choice happens from inside a screenplay,
      // not from a list of titles picked here.
      expect(screen.queryByText(screenplayA)).not.toBeInTheDocument();
      expect(banner.querySelector('a, button')).toBeNull();
    });
  });
});
