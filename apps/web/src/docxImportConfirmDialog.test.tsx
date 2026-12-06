import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DocxImportConfirmDialog } from './docxImportConfirmDialog.js';

/**
 * The Word-import confirmation step.
 *
 * What this dialog owes a writer differs from its FDX sibling in one substantial way, and that is
 * what most of these tests are about: **a Word import is inferential.** A Final Draft paragraph
 * states its own type, so that dialog reports what was left behind; a Word paragraph often states
 * only its indentation, so this one has to report how much of the result was guessed at. A writer
 * who is not told that cannot know whether to read the import over.
 *
 * Covered below: the file and block count; the inferred-from-indentation count, in both the "some
 * were" and "none were" directions, because silence about it would be the worst outcome; dual
 * dialogue having been flattened, stated as a change to the script rather than a statistic; lines
 * set aside; unrecognized styles, named and counted; truncation; and the modal-shell contract the
 * other dialogs keep (initial focus, Escape, a Tab trap).
 *
 * It makes no API call: `onConfirm` is the route's callback, so there is no pending or error state
 * here. `routes/projects/$projectId/index.test.tsx` covers what each button leads to.
 */
function renderDialog(overrides: Partial<Parameters<typeof DocxImportConfirmDialog>[0]> = {}): {
  onCancel: ReturnType<typeof vi.fn>;
  onConfirm: ReturnType<typeof vi.fn>;
} {
  const onCancel = overrides.onCancel ?? vi.fn();
  const onConfirm = overrides.onConfirm ?? vi.fn();
  render(
    <DocxImportConfirmDialog
      blockCount={overrides.blockCount ?? 105}
      filename={overrides.filename ?? 'Union Station.docx'}
      flattenedDualDialogueParagraphs={overrides.flattenedDualDialogueParagraphs ?? 0}
      inferredFromPosition={overrides.inferredFromPosition ?? 0}
      onCancel={onCancel as () => void}
      onConfirm={onConfirm as () => void}
      titlePageFields={overrides.titlePageFields ?? []}
      truncated={overrides.truncated ?? false}
      unknownStyles={overrides.unknownStyles ?? new Map()}
      unplacedTitlePageLines={overrides.unplacedTitlePageLines ?? []}
    />,
  );
  return {
    onCancel: onCancel as ReturnType<typeof vi.fn>,
    onConfirm: onConfirm as ReturnType<typeof vi.fn>,
  };
}

describe('DocxImportConfirmDialog', () => {
  it('names the file and how much of it became screenplay content', () => {
    renderDialog({ blockCount: 105, filename: 'Union Station.docx' });
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Union Station.docx');
    expect(screen.getByText('Imported 105 blocks.')).toBeVisible();
  });

  it('says "block" rather than "blocks" for a single one', () => {
    renderDialog({ blockCount: 1 });
    expect(screen.getByText('Imported 1 block.')).toBeVisible();
  });

  describe('how much was inferred', () => {
    it('says how many elements were identified by indentation alone', () => {
      renderDialog({ blockCount: 105, inferredFromPosition: 62 });
      expect(
        screen.getByText(/62 of them were identified by how far the text was indented/),
      ).toBeVisible();
    });

    it('says plainly when nothing had to be guessed', () => {
      // The opposite direction matters as much: a writer importing a well-labelled document should
      // be told it was well-labelled, not left to infer that from an absent warning.
      renderDialog({ inferredFromPosition: 0 });
      expect(screen.getByText(/Every element was labelled in the document itself/)).toBeVisible();
      expect(screen.queryByText(/identified by how far the text was indented/)).toBeNull();
    });
  });

  describe('dual dialogue', () => {
    it('explains that simultaneous speech became sequential', () => {
      renderDialog({ flattenedDualDialogueParagraphs: 12 });
      const warning = screen.getByText(/dialogue written in two columns/);
      expect(warning).toBeVisible();
      // The words are not lost; the simultaneity is. Saying only "12 lines changed" would leave a
      // writer unsure whether text went missing.
      expect(warning).toHaveTextContent('12');
      expect(warning).toHaveTextContent(/the words are all there/i);
    });

    it('says nothing about it when the script has none', () => {
      renderDialog({ flattenedDualDialogueParagraphs: 0 });
      expect(screen.queryByText(/dialogue written in two columns/)).toBeNull();
    });
  });

  describe('the title page', () => {
    it('names the fields the document supplied', () => {
      renderDialog({ titlePageFields: ['title', 'authors', 'credit'] });
      // Writer-facing names, not the schema's: `authors` and `draftDate` are the model's spelling.
      expect(screen.getByText(/title, author and credit line/)).toBeVisible();
    });

    it('spells a single recovered field without a stray conjunction', () => {
      renderDialog({ titlePageFields: ['title'] });
      const text = screen.getByText(/Its title page came across too/).textContent ?? '';
      expect(text).toContain('too: title.');
      expect(text).not.toContain('and');
    });

    it('says a blank one was created when the document had no title page', () => {
      // The owner's instruction: an imported screenplay always has a title page. A writer who is
      // told it is blank knows to fill it in; silence would read as the import having dropped it.
      renderDialog({ titlePageFields: [] });
      expect(screen.getByText(/had no title page, so a blank one was created/)).toBeVisible();
      expect(screen.queryByText(/came across too/)).toBeNull();
    });

    it('shows an unlabelled field under its own name rather than hiding it', () => {
      // A field added to the canonical title page must not silently vanish from this list.
      renderDialog({ titlePageFields: ['somethingNew'] });
      expect(screen.getByText(/too: somethingNew\./)).toBeVisible();
    });
  });

  describe('lines set aside', () => {
    it('lists them so a writer can retype the few that matter', () => {
      renderDialog({ unplacedTitlePageLines: ['CONFIDENTIAL', 'Page 1 of 120'] });
      expect(screen.getByText('CONFIDENTIAL')).toBeVisible();
      expect(screen.getByText('Page 1 of 120')).toBeVisible();
    });

    it('lists a repeated line once per occurrence, without reusing a React key', () => {
      /*
       * A title page can legitimately repeat a line, so both occurrences must be shown.
       *
       * The console spy is the half of this that actually binds: React renders both `<li>`s even
       * with duplicate keys, so counting them passed whether the key was the line's text or its
       * index -- a mutation check caught that. Keying a list by a value that can repeat is a real
       * defect (React warns, and reconciliation can reuse the wrong node), and this warning is the
       * only observable difference between the two.
       */
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        renderDialog({ unplacedTitlePageLines: ['A Test Author', 'A Test Author'] });
        expect(screen.getAllByText('A Test Author')).toHaveLength(2);
        const warnings = consoleError.mock.calls.filter(([first]) =>
          String(first).includes('same key'),
        );
        expect(warnings).toEqual([]);
      } finally {
        consoleError.mockRestore();
      }
    });

    it('shows no list when nothing was set aside', () => {
      renderDialog({ unplacedTitlePageLines: [] });
      expect(screen.queryByText(/Not imported/)).toBeNull();
    });
  });

  describe('unrecognized styles', () => {
    it('names each one with a count', () => {
      renderDialog({
        unknownStyles: new Map([
          ['ChapterEpigraph', 3],
          ['SideNote', 1],
        ]),
      });
      expect(screen.getByText('3 ChapterEpigraph')).toBeVisible();
      expect(screen.getByText('1 SideNote')).toBeVisible();
    });

    it('shows no list when every style was recognized', () => {
      renderDialog({ unknownStyles: new Map() });
      expect(screen.queryByText(/These styles were not recognized/)).toBeNull();
    });
  });

  describe('truncation', () => {
    it('warns when the document was longer than this product can hold', () => {
      renderDialog({ blockCount: 10_000, truncated: true });
      expect(screen.getByText(/longer than this product can hold/)).toBeVisible();
    });

    it('says nothing when the whole document fit', () => {
      renderDialog({ truncated: false });
      expect(screen.queryByText(/longer than this product can hold/)).toBeNull();
    });
  });

  describe('the modal shell', () => {
    it('is a modal dialog labelled by its own heading', () => {
      renderDialog();
      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      expect(dialog).toHaveAttribute(
        'aria-labelledby',
        screen.getByRole('heading', { level: 2 }).id,
      );
    });

    it('focuses a button on open, so a keyboard user is inside the dialog', () => {
      renderDialog();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
    });

    it('cancels on Escape without creating anything', async () => {
      const { onCancel, onConfirm } = renderDialog();
      await userEvent.keyboard('{Escape}');
      expect(onCancel).toHaveBeenCalledOnce();
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it('calls onConfirm only when the writer confirms', async () => {
      const { onCancel, onConfirm } = renderDialog();
      await userEvent.click(screen.getByRole('button', { name: 'Import anyway' }));
      expect(onConfirm).toHaveBeenCalledOnce();
      expect(onCancel).not.toHaveBeenCalled();
    });

    it('calls onCancel only when the writer cancels', async () => {
      const { onCancel, onConfirm } = renderDialog();
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onCancel).toHaveBeenCalledOnce();
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it('keeps Tab inside the dialog', async () => {
      renderDialog();
      const cancel = screen.getByRole('button', { name: 'Cancel' });
      const confirm = screen.getByRole('button', { name: 'Import anyway' });
      expect(document.activeElement).toBe(cancel);
      await userEvent.tab();
      expect(document.activeElement).toBe(confirm);
      // Forward from the last element wraps to the first rather than escaping to the page.
      await userEvent.tab();
      expect(document.activeElement).toBe(cancel);
      // And backward from the first wraps to the last.
      await userEvent.tab({ shift: true });
      expect(document.activeElement).toBe(confirm);
    });
  });
});
