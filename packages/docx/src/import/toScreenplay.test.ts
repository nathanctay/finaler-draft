import { DEFAULT_DOCUMENT_SETTINGS, safeParseScreenplay } from '@finaler-draft/screenplay';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { screenplayToDocx } from '../index.js';
import {
  actionBlock,
  characterBlock,
  dialogueBlock,
  dualDialogueBlock,
  sceneHeadingBlock,
  screenplayWith,
  titlePageWith,
} from '../testFixtures.js';
import { DocxImportError, docxToScreenplay } from './toScreenplay.js';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** A `.docx` with hand-written parts, for the failure paths a real document cannot produce. */
function docxWith(parts: Record<string, string>): Uint8Array {
  return zipSync(
    Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)])),
  );
}

const EMPTY_DOCUMENT = `<?xml version="1.0"?><w:document xmlns:w="w"><w:body></w:body></w:document>`;

describe('docxToScreenplay', () => {
  it('produces a screenplay that passes the canonical schema', () => {
    const bytes = screenplayToDocx(
      screenplayWith([
        sceneHeadingBlock(ID(1), 'INT. KITCHEN - DAY'),
        actionBlock(ID(2), 'She waits.'),
        characterBlock(ID(3), 'ADA'),
        dialogueBlock(ID(4), 'Not for long.'),
      ]),
    );
    const { screenplay, report } = docxToScreenplay(bytes);

    expect(safeParseScreenplay(screenplay).success).toBe(true);
    expect(
      screenplay.blocks.map((block) => [block.type, 'text' in block ? block.text : '']),
    ).toEqual([
      ['scene_heading', 'INT. KITCHEN - DAY'],
      ['action', 'She waits.'],
      ['character', 'ADA'],
      ['dialogue', 'Not for long.'],
    ]);
    expect(report.blockCount).toBe(4);
    expect(report.truncated).toBe(false);
  });

  it('reports that the document answered for itself when every paragraph is styled', () => {
    // Our own export styles every body paragraph, so nothing here is guessed from the ruler.
    const bytes = screenplayToDocx(screenplayWith([actionBlock(ID(1), 'She waits.')]));
    const { report } = docxToScreenplay(bytes);
    expect(report.usedStyleFastPath).toBe(true);
    expect(report.inferredFromPosition).toBe(0);
    expect([...report.unknownStyles]).toEqual([]);
  });

  it('counts paragraphs it had to infer from indentation', () => {
    // A document with no styles at all: every indented paragraph has only its position to go on.
    // This is the number that makes a DOCX import different from an FDX one, so it must not be
    // silently zero for an unstyled file.
    const body = [
      ['0', 'INT. KITCHEN - DAY'],
      ['0', 'She waits by the window, counting cars.'],
      ['3168', 'ADA'],
      ['1440', 'You came back for me after everything.'],
      ['3168', 'MILES'],
      ['1440', 'I never actually left in the first place.'],
    ]
      .map(
        ([indent, text]) =>
          `<w:p><w:pPr><w:ind w:left="${indent}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`,
      )
      .join('');
    const bytes = docxWith({
      'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${body}</w:body></w:document>`,
    });
    const { report, screenplay } = docxToScreenplay(bytes);
    expect(report.usedStyleFastPath).toBe(false);
    // Exact, not `toBeGreaterThan(0)`: the four indented paragraphs are the ones position decided,
    // while the slugline and the action line were decided by their own text. A loose assertion
    // here passed even when half the counted bases were removed, which a mutation check caught.
    expect(report.inferredFromPosition).toBe(4);
    expect(report.blockCount).toBe(screenplay.blocks.length);
  });

  it('counts a paragraph that only its alignment could classify', () => {
    // The one place a bare `cluster` basis is produced: a right-aligned paragraph that does not
    // read like a transition is called one on the strength of its alignment alone. That is as
    // position-driven as inference gets, so it must be counted as such.
    const bytes = docxWith({
      'word/document.xml':
        `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>` +
        `<w:p><w:r><w:t>She waits by the window.</w:t></w:r></w:p>` +
        `<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>Later that evening</w:t></w:r></w:p>` +
        `</w:body></w:document>`,
    });
    const { report, screenplay } = docxToScreenplay(bytes);
    expect(report.inferredFromPosition).toBe(1);
    expect(screenplay.blocks.map((block) => block.type)).toEqual(['action', 'transition']);
  });

  describe('what it reports rather than imports', () => {
    it('recovers the title, credit and author from a title page', () => {
      const bytes = screenplayToDocx(
        screenplayWith([actionBlock(ID(1), 'She waits.')], {
          titlePages: [
            titlePageWith({
              authors: ['A Test Author'],
              credit: 'written by',
              title: 'A TEST SCRIPT',
            }),
          ],
        }),
      );
      const { screenplay } = docxToScreenplay(bytes);
      // Now assembled rather than merely reported: the `written by` credit line between them is a
      // fixed phrase, which makes the title above it and the author below it positionally certain.
      expect(screenplay.titlePages).toHaveLength(1);
      expect(screenplay.titlePages[0]).toMatchObject({
        authors: ['A Test Author'],
        credit: 'written by',
        title: 'A TEST SCRIPT',
      });
      expect(screenplay.blocks).toHaveLength(1);
    });

    it('reports an author it cannot be sure of rather than guessing', () => {
      /*
       * **The limit of this inference, stated as a test.** With no credit line between them, the
       * line after the title could be an author or a subtitle, and nothing in the document says
       * which. It is reported as unplaced -- visible to the writer in the confirmation dialog, who
       * can type it into the right field -- rather than filed under a field it might not belong to.
       *
       * In practice this is a narrow case: `createDefaultTitlePage` sets the credit, so a title
       * page made in this product has one, and both real FDX converters emit it.
       */
      const bytes = screenplayToDocx(
        screenplayWith([actionBlock(ID(1), 'She waits.')], {
          titlePages: [titlePageWith({ authors: ['A Test Author'], title: 'A TEST SCRIPT' })],
        }),
      );
      const { report, screenplay } = docxToScreenplay(bytes);
      expect(screenplay.titlePages[0]).toMatchObject({ title: 'A TEST SCRIPT' });
      expect(screenplay.titlePages[0]!.authors).toBeUndefined();
      expect(report.unplacedTitlePageLines).toEqual(['A Test Author']);
    });

    it('counts dual dialogue it flattened into sequential speech', () => {
      const bytes = screenplayToDocx(
        screenplayWith([sceneHeadingBlock(ID(1), 'INT. KITCHEN - DAY'), dualDialogueBlock(ID(2))]),
      );
      const { report, screenplay } = docxToScreenplay(bytes);
      expect(report.flattenedDualDialogueParagraphs).toBe(5);
      expect(screenplay.blocks.some((block) => block.type === 'dual_dialogue')).toBe(false);
    });

    it('names a style it does not recognize instead of guessing at it', () => {
      const bytes = docxWith({
        'word/document.xml':
          `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>` +
          `<w:p><w:pPr><w:pStyle w:val="ChapterEpigraph"/></w:pPr><w:r><w:t>She waits.</w:t></w:r></w:p>` +
          `</w:body></w:document>`,
      });
      const { report } = docxToScreenplay(bytes);
      expect([...report.unknownStyles]).toEqual([['ChapterEpigraph', 1]]);
    });
  });

  describe('a title page always exists', () => {
    it('creates one from the fallback title when the document has none', () => {
      // The owner's instruction: an imported screenplay should have a title page even if blank,
      // because every other screenplay in this product has one.
      const bytes = screenplayToDocx(screenplayWith([actionBlock(ID(1), 'She waits.')]));
      const { report, screenplay } = docxToScreenplay(bytes, { fallbackTitle: 'Union Station' });
      expect(screenplay.titlePages).toHaveLength(1);
      expect(screenplay.titlePages[0]).toMatchObject({
        credit: 'written by',
        title: 'Union Station',
      });
      // Nothing was *recovered*, which is a different statement from "there is no title page".
      expect(report.titlePageFields).toEqual([]);
    });

    it('falls back to a default title when the caller supplies none', () => {
      const bytes = screenplayToDocx(screenplayWith([actionBlock(ID(1), 'She waits.')]));
      expect(docxToScreenplay(bytes).screenplay.titlePages[0]).toMatchObject({
        title: 'Untitled Screenplay',
      });
    });

    it('prefers the document’s own title over the fallback', () => {
      const bytes = screenplayToDocx(
        screenplayWith([actionBlock(ID(1), 'She waits.')], {
          titlePages: [titlePageWith({ title: 'UNION STATION' })],
        }),
      );
      const { report, screenplay } = docxToScreenplay(bytes, { fallbackTitle: 'some-filename' });
      expect(screenplay.titlePages[0]).toMatchObject({ title: 'UNION STATION' });
      expect(report.titlePageFields).toContain('title');
    });

    it('round-trips every field of this package’s own full title page', () => {
      /*
       * The strongest single check on title-page assembly: our exporter writes all six fields, and
       * the importer has to put each one back where it came from. This is also what exposed the
       * `w:br` defect -- `contact` is written as one paragraph with breaks between its lines, and
       * those breaks were being dropped, welding three fields into
       * `"Ada Lovelace555 Example Stada@example.com"`.
       */
      const titlePage = titlePageWith({
        authors: ['Ada Lovelace', 'Miles Dyson'],
        contact: ['Ada Lovelace', '555 Example St', 'ada@example.com'],
        credit: 'written by',
        draftDate: 'First Draft, March 2026',
        source: 'Based on the novel by Someone Else',
        title: 'UNION STATION',
      });
      const bytes = screenplayToDocx(
        screenplayWith([actionBlock(ID(1), 'She waits.')], { titlePages: [titlePage] }),
      );
      const { report, screenplay } = docxToScreenplay(bytes);
      const imported = screenplay.titlePages[0]!;
      // Every field but the id, which is freshly generated on every import by design. Compared as
      // whole objects rather than field by field, so a field added to the canonical title page
      // fails this test until the importer handles it.
      const withoutId = (page: typeof titlePage) =>
        Object.fromEntries(Object.entries(page).filter(([key]) => key !== 'id'));
      expect(withoutId(imported)).toEqual(withoutId(titlePage));
      expect(report.unplacedTitlePageLines).toEqual([]);
    });
  });

  describe('line breaks inside a paragraph', () => {
    it('keeps words apart in a body block rather than running them together', () => {
      /*
       * A `w:br` is a line break inside one paragraph. It used to contribute nothing, so the text
       * either side of it collided. A screenplay block is one line, so the break becomes a space:
       * the words stay separated, which is the part that matters.
       */
      const bytes = docxWith({
        'word/document.xml':
          `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>` +
          `<w:p><w:r><w:t>She waits.</w:t><w:br/><w:t>He does not.</w:t></w:r></w:p>` +
          `</w:body></w:document>`,
      });
      const { screenplay } = docxToScreenplay(bytes);
      expect(screenplay.blocks).toHaveLength(1);
      expect(screenplay.blocks[0]).toMatchObject({ text: 'She waits. He does not.' });
    });
  });

  describe('what it does not pretend to recover', () => {
    it('uses this product’s default document settings rather than the file’s margins', () => {
      // A Word document's margins say where Word put text, not which of this product's settings
      // its author intended. Reading them back would let a converter's margins silently change
      // this screenplay's settings.
      const bytes = screenplayToDocx(screenplayWith([actionBlock(ID(1), 'She waits.')]));
      expect(docxToScreenplay(bytes).screenplay.documentSettings).toEqual(
        DEFAULT_DOCUMENT_SETTINGS,
      );
    });

    it('imports no annotations, because the export never wrote any', () => {
      const bytes = screenplayToDocx(screenplayWith([actionBlock(ID(1), 'She waits.')]));
      expect(docxToScreenplay(bytes).screenplay.annotations).toEqual([]);
    });

    it('generates a fresh screenplay id on every import', () => {
      const bytes = screenplayToDocx(screenplayWith([actionBlock(ID(1), 'She waits.')]));
      expect(docxToScreenplay(bytes).screenplay.id).not.toBe(docxToScreenplay(bytes).screenplay.id);
    });
  });

  describe('failures, each with its own code', () => {
    it('refuses bytes that are not a zip', () => {
      const error = (() => {
        try {
          docxToScreenplay(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
          return undefined;
        } catch (thrown) {
          return thrown;
        }
      })();
      expect(error).toBeInstanceOf(DocxImportError);
      expect((error as DocxImportError).code).toBe('not_a_zip');
    });

    it('refuses a zip with no word/document.xml', () => {
      expect(() => docxToScreenplay(docxWith({ 'word/styles.xml': '<a/>' }))).toThrow(
        expect.objectContaining({ code: 'missing_document_part' }),
      );
      expect(() => docxToScreenplay(docxWith({ 'word/styles.xml': '<a/>' }))).toThrow(
        DocxImportError,
      );
    });

    it('reports malformed XML as malformed, not as an empty document', () => {
      const bytes = docxWith({ 'word/document.xml': '<w:document><w:body>' });
      expect(() => docxToScreenplay(bytes)).toThrow(expect.objectContaining({ code: 'not_xml' }));
      /*
       * The type matters as much as the code, and asserting only the code hid that. `XmlParseError`
       * carries its own `code: 'not_xml'`, so this test passed even with the re-labelling branch
       * disabled -- a mutation check caught it. The web layer decides what to tell a writer by
       * `instanceof DocxImportError`, so an unlabelled parse error would reach it as an unknown
       * failure and print the generic message.
       */
      expect(() => docxToScreenplay(bytes)).toThrow(DocxImportError);
    });

    it('refuses a document whose DOCTYPE declaration was rejected', () => {
      const bytes = docxWith({
        'word/document.xml': `<!DOCTYPE w:document [<!ENTITY x "y">]><w:document xmlns:w="w"><w:body/></w:document>`,
      });
      expect(() => docxToScreenplay(bytes)).toThrow(
        expect.objectContaining({ code: 'doctype_rejected' }),
      );
      expect(() => docxToScreenplay(bytes)).toThrow(DocxImportError);
    });

    it('refuses a readable document with no text at all', () => {
      expect(() => docxToScreenplay(docxWith({ 'word/document.xml': EMPTY_DOCUMENT }))).toThrow(
        expect.objectContaining({ code: 'empty_result' }),
      );
    });

    it('distinguishes a document that held only title-page lines', () => {
      // Worth its own code path and its own message: nothing was wrong with the file, but a title
      // page alone is not a screenplay, and "no text to import" would read as a false accusation.
      const bytes = docxWith({
        'word/document.xml':
          `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>` +
          `<w:p><w:pPr><w:pStyle w:val="TitlePage"/></w:pPr><w:r><w:t>A TEST SCRIPT</w:t></w:r></w:p>` +
          `</w:body></w:document>`,
      });
      let message = '';
      try {
        docxToScreenplay(bytes);
      } catch (error) {
        message = (error as DocxImportError).message;
      }
      expect(message).toMatch(/title-page/i);
    });
  });
});
