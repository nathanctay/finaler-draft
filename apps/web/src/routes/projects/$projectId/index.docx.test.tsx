import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { strToU8, zipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screenplayToDocx } from '@finaler-draft/docx';
import { DEFAULT_DOCUMENT_SETTINGS } from '@finaler-draft/screenplay/pageFormat';
import {
  fakeJsonResponse,
  fetchMock,
  projectId,
  resetRouteHarness,
  routeState,
  screenplayId,
} from '../../../test/routeHarness.js';

vi.mock('@tanstack/react-query', async () =>
  (await import('../../../test/routeHarness.js')).reactQueryMock(),
);
vi.mock('@tanstack/react-router', async (importOriginal) =>
  (await import('../../../test/routeHarness.js')).reactRouterMock(importOriginal),
);
vi.mock('../../../externalRedirect.js', () => ({ redirectToExternalUrl: vi.fn() }));

const { Route } = await import('./index.js');
const ProjectPage = Route.options.component!;

/**
 * The Word (`.docx`) import path, end to end through the route.
 *
 * Deliberately built on **real `.docx` bytes and the real `@finaler-draft/docx` importer**, never a
 * mock of it -- the same choice `index.test.tsx` makes for FDX, and it matters more here: this
 * import's whole job is inference, so a mocked parse would assert that the wiring passes an object
 * around while proving nothing about what a writer actually gets. One document is produced by this
 * repository's own exporter (fully styled, so nothing is guessed) and one is hand-built with
 * indentation and no styles at all (so everything is), because those two cases take opposite
 * branches at every decision this slice added.
 */

const STYLED_SCREENPLAY = {
  annotations: [],
  blocks: [
    {
      id: '00000000-0000-4000-8000-000000000001',
      text: 'INT. UNION STATION - NIGHT',
      type: 'scene_heading' as const,
    },
    {
      id: '00000000-0000-4000-8000-000000000002',
      text: 'Rain presses against the glass ceiling.',
      type: 'action' as const,
    },
  ],
  documentSettings: DEFAULT_DOCUMENT_SETTINGS,
  id: 'e1f8e6a8-e7bb-42bd-b2fa-0805d4064201',
  schemaVersion: 1 as const,
  title: 'Union Station',
  titlePages: [],
};

/** A document whose paragraphs carry indentation and no styles, so classification must infer. */
function unstyledDocxBytes(): Uint8Array {
  const body = [
    ['0', 'INT. UNION STATION - NIGHT'],
    ['0', 'Rain presses against the glass ceiling as Ada waits.'],
    ['3168', 'ADA'],
    ['1440', 'I am at the last stop, and I am not waiting any longer.'],
    ['3168', 'MILES'],
    ['1440', 'The train was late and the platform was on the other side.'],
  ]
    .map(
      ([indent, text]) =>
        `<w:p><w:pPr><w:ind w:left="${indent}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`,
    )
    .join('');
  return zipSync({
    'word/document.xml': strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${body}</w:body></w:document>`,
    ),
  });
}

describe('Import Word control', () => {
  /**
   * jsdom's `File`/`Blob` does not implement `arrayBuffer()` any more than it implements `text()`
   * (see `index.test.tsx`'s `fdxFile` for the same problem on the other format). The route calls
   * `arrayBuffer()` -- not `text()`, because a `.docx` is a zip and decoding it as text would
   * corrupt it -- so the double restores exactly that method.
   */
  function docxFile(bytes: Uint8Array, name = 'Union Station.docx'): File {
    const file = new File([bytes as BlobPart], name, {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });
    return file;
  }

  function fileInput(): HTMLInputElement {
    return document.querySelector('input[type="file"]')!;
  }

  function createCall() {
    return fetchMock.mock.calls.find(
      ([path, init]) =>
        path === `/api/projects/${projectId}/screenplays` && init?.method === 'POST',
    );
  }

  function createdBody() {
    const call = createCall()!;
    return JSON.parse((call[1] as RequestInit).body as string) as {
      title: string;
      screenplay: { blocks: { text?: string; type: string }[]; title: string };
    };
  }

  beforeEach(() => {
    resetRouteHarness();
    routeState.query = { data: [], isError: false, isLoading: false };
    fetchMock.mockImplementation(async (path, init) => {
      if (path === `/api/projects/${projectId}/screenplays` && init?.method === 'POST') {
        return fakeJsonResponse({ id: screenplayId });
      }
      return fakeJsonResponse({});
    });
  });

  it('accepts both formats on the one picker', () => {
    render(<ProjectPage />);
    // One hidden input serves both menu items, so it has to admit both extensions -- a writer who
    // chooses "Import Word…" and is shown a picker that greys out their .docx has a broken control.
    expect(fileInput()).toHaveAttribute('accept', '.fdx,.docx');
  });

  it('imports a styled Word document directly, with no dialog, and derives the title from the filename', async () => {
    const user = userEvent.setup();
    render(<ProjectPage />);

    await user.upload(
      fileInput(),
      docxFile(screenplayToDocx(STYLED_SCREENPLAY), 'Union Station.docx'),
    );

    await vi.waitFor(() => expect(createCall()).toBeDefined());
    const body = createdBody();
    // `.docx` stripped, exactly as `.fdx` already was -- a screenplay called "Union Station.docx"
    // in the list would be a visible defect.
    expect(body.title).toBe('Union Station');
    expect(body.screenplay.title).toBe('Union Station');
    expect(body.screenplay.blocks.map((block) => block.type)).toEqual(['scene_heading', 'action']);
    // Nothing to report means nothing to confirm: a document that labels its own styles imports
    // without a modal standing between choosing the file and seeing the screenplay.
    expect(screen.queryByRole('dialog')).toBeNull();

    await vi.waitFor(() =>
      expect(routeState.navigate).toHaveBeenCalledWith({
        to: '/projects/$projectId/screenplays/$screenplayId',
        params: { projectId, screenplayId },
      }),
    );
  });

  describe('a document whose elements had to be inferred', () => {
    it('asks first, reporting how many were identified by indentation', async () => {
      const user = userEvent.setup();
      render(<ProjectPage />);

      await user.upload(fileInput(), docxFile(unstyledDocxBytes(), 'Unstyled.docx'));

      expect(await screen.findByRole('dialog')).toBeVisible();
      expect(await screen.findByText(/identified by how far the text was indented/)).toBeVisible();
      // Nothing is created while the question is still open.
      expect(createCall()).toBeUndefined();
    });

    it('creates nothing when the writer cancels', async () => {
      const user = userEvent.setup();
      render(<ProjectPage />);

      await user.upload(fileInput(), docxFile(unstyledDocxBytes(), 'Unstyled.docx'));
      await user.click(await screen.findByRole('button', { name: 'Cancel' }));

      expect(screen.queryByRole('dialog')).toBeNull();
      expect(createCall()).toBeUndefined();
      expect(routeState.navigate).not.toHaveBeenCalled();
    });

    it('creates the screenplay when the writer confirms', async () => {
      const user = userEvent.setup();
      render(<ProjectPage />);

      await user.upload(fileInput(), docxFile(unstyledDocxBytes(), 'Unstyled.docx'));
      await user.click(await screen.findByRole('button', { name: 'Import anyway' }));

      await vi.waitFor(() => expect(createCall()).toBeDefined());
      const body = createdBody();
      expect(body.title).toBe('Unstyled');
      // The cue and the speech were separated by indentation alone, which is the whole point of
      // the inference this dialog warned about.
      expect(body.screenplay.blocks.map((block) => block.type)).toEqual([
        'scene_heading',
        'action',
        'character',
        'dialogue',
        'character',
        'dialogue',
      ]);
    });
  });

  it('names the format by its file extension, which is what a writer recognizes', async () => {
    // The owner asked for "Import DOCX…" over "Import Word…": the extension is what they see in a
    // file picker, and the format is not Word-only -- Google Docs and Pages both export it.
    const user = userEvent.setup();
    render(<ProjectPage />);

    await user.click(screen.getByRole('button', { name: 'Import a screenplay' }));

    expect(await screen.findByRole('menuitem', { name: 'Import DOCX…' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Import FDX…' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: /Word/ })).toBeNull();
  });

  it('gives an imported screenplay a title page even when the document has none', async () => {
    // The owner's instruction: every screenplay in this product has a title page, so an import
    // that silently omitted one would read as a missing feature.
    const user = userEvent.setup();
    render(<ProjectPage />);

    await user.upload(
      fileInput(),
      docxFile(screenplayToDocx(STYLED_SCREENPLAY), 'Union Station.docx'),
    );

    await vi.waitFor(() => expect(createCall()).toBeDefined());
    const sent = JSON.parse((createCall()![1] as RequestInit).body as string) as {
      screenplay: { titlePages: { credit?: string; title?: string }[] };
    };
    expect(sent.screenplay.titlePages).toHaveLength(1);
    // The filename supplies the title the document did not, and the credit gives a writer a line
    // to type into rather than an empty page.
    expect(sent.screenplay.titlePages[0]).toMatchObject({
      credit: 'written by',
      title: 'Union Station',
    });
  });

  it('asks first when a title-page line could not be placed, even with nothing else to report', async () => {
    /*
     * The narrow case a mutation check found uncovered: this document is fully styled, so nothing
     * is inferred, no style is unknown, there is no dual dialogue and it is not truncated -- the
     * unplaced line is the *only* reason to stop. A writer whose author line was not recognized has
     * to be told, because it is the one piece of their title page they will need to retype.
     *
     * The line is unplaceable because the title page carries an author with no credit line between
     * it and the title, so nothing in the document says which of the two it is.
     */
    const user = userEvent.setup();
    render(<ProjectPage />);

    const withUnplaceableAuthor = {
      ...STYLED_SCREENPLAY,
      titlePages: [
        {
          authors: ['A Test Author'],
          id: 'd2df4da9-1c58-421d-86ba-9988a805eea4',
          title: 'UNION STATION',
        },
      ],
    };
    await user.upload(
      fileInput(),
      docxFile(screenplayToDocx(withUnplaceableAuthor), 'Union Station.docx'),
    );

    expect(await screen.findByRole('dialog')).toBeVisible();
    expect(await screen.findByText('A Test Author')).toBeVisible();
    expect(createCall()).toBeUndefined();
  });

  it('reports a file that is not a Word document with a specific message, and never creates anything', async () => {
    const user = userEvent.setup();
    render(<ProjectPage />);

    await user.upload(
      fileInput(),
      docxFile(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 'not-really.docx'),
    );

    expect(
      await screen.findByText(
        'That file is not a readable Word document. Choose a .docx file saved from Word, Google Docs, or Pages.',
      ),
    ).toBeVisible();
    expect(createCall()).toBeUndefined();
  });

  it('reports a Word document that holds no screenplay text', async () => {
    const user = userEvent.setup();
    render(<ProjectPage />);

    const empty = zipSync({
      'word/document.xml': strToU8(
        '<?xml version="1.0"?><w:document xmlns:w="w"><w:body></w:body></w:document>',
      ),
    });
    await user.upload(fileInput(), docxFile(empty, 'Empty.docx'));

    expect(
      await screen.findByText('That document did not contain any screenplay text to import.'),
    ).toBeVisible();
    expect(createCall()).toBeUndefined();
  });

  it('still sends a .fdx file to the Final Draft importer, not this one', async () => {
    // The regression guard for sharing one picker between two formats: dispatch is on the
    // filename, so the other format's path must be untouched by this slice. A .docx importer
    // handed FDX XML would fail at the unzip and report "not a readable Word document".
    const user = userEvent.setup();
    render(<ProjectPage />);

    const fdx =
      '<FinalDraft Version="6"><Content>' +
      '<Paragraph Type="Action"><Text>Body.</Text></Paragraph>' +
      '</Content></FinalDraft>';
    const file = new File([fdx], 'My Script.fdx', { type: 'application/xml' });
    Object.defineProperty(file, 'text', { value: async () => fdx });
    await user.upload(fileInput(), file);

    await vi.waitFor(() => expect(createCall()).toBeDefined());
    expect(createdBody().title).toBe('My Script');
  });
});
