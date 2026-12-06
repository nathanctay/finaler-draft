import {
  MAX_SCREENPLAY_TITLE_LENGTH,
  safeParseScreenplay,
  type Screenplay,
  type TitlePage,
} from '@finaler-draft/screenplay';
import { DEFAULT_DOCUMENT_SETTINGS } from '@finaler-draft/screenplay/pageFormat';
import { XmlParseError } from '@finaler-draft/xml-parse';
import { analyzeDocxIndentation } from './analyze.js';
import { DocxArchiveError, type DocxArchiveErrorCode } from './readArchive.js';
import { assembleTitlePage } from './titlePage.js';

/**
 * The import feature's public entry point: `.docx` bytes to a validated canonical `Screenplay`.
 *
 * Deliberately shaped like `fdxToScreenplay` (`packages/fdx/src/import.ts`) -- a validated
 * screenplay plus a report of what did not come across faithfully, and a typed error code on every
 * failure path -- so the two importers present one contract to the interface that calls them, and
 * a writer's experience of a failed import does not depend on which format they chose.
 *
 * **Where it necessarily differs: this import is inferential and FDX's is not.** An FDX paragraph
 * states its own type; a Word paragraph states, at best, a style name, and at worst only its
 * geometry. That is why `DocxImportReport` exists in the shape it does -- not a tally of content
 * left behind, which is FDX's problem, but a statement of *how much of this document was guessed
 * at*. A caller that does not show the writer `inferredFromPosition` is hiding the one thing that
 * makes this import different from the other one.
 */

/** What this import could not do faithfully, for showing a writer before anything is created. */
export interface DocxImportReport {
  /**
   * Paragraphs that were dual-dialogue content and are now sequential blocks. Non-zero means the
   * screenplay no longer says that two characters speak at once -- the one deliberately lossy
   * thing this importer does, and the reason this field is not merely informational.
   */
  readonly flattenedDualDialogueParagraphs: number;
  /**
   * Non-body lines that could **not** be placed on the title page, in document order.
   *
   * Narrowed from "every non-body line" once title-page assembly landed: a line this importer filed
   * under a named field is imported, not set aside, and listing it here as "not imported" would
   * have been a false report. What remains is genuinely unplaced -- a header, a note, a second line
   * before the credit -- and is shown to the writer so nothing is lost silently.
   */
  readonly unplacedTitlePageLines: readonly string[];
  /** Which title-page fields were recovered from the document, for telling a writer what landed. */
  readonly titlePageFields: readonly string[];
  /** Style names this importer does not recognize, with how many paragraphs used each. */
  readonly unknownStyles: ReadonlyMap<string, number>;
  /**
   * True when every text-bearing paragraph carried a style name this importer knows, so the
   * document's own author answered the classification question and nothing was inferred.
   */
  readonly usedStyleFastPath: boolean;
  /**
   * How many blocks were decided from indentation rather than from a style name or the text
   * itself. The honest measure of how much of this import is a guess.
   */
  readonly inferredFromPosition: number;
  /** Total blocks produced, so `inferredFromPosition` can be read as a proportion. */
  readonly blockCount: number;
  /** True when the document exceeded `MAX_ROOT_BLOCKS` and the rest were dropped. */
  readonly truncated: boolean;
}

export type DocxImportResult = {
  readonly screenplay: Screenplay;
  readonly report: DocxImportReport;
};

export interface DocxImportOptions {
  /**
   * The title to put on the title page when the document itself does not supply one -- in practice
   * the filename, which is the only thing the caller holds and this function does not.
   *
   * A screenplay imported from a document with no title page still gets one, because the editor
   * offers a title page for every screenplay and an imported one arriving without a title would
   * read as a missing feature rather than a faithful import.
   */
  readonly fallbackTitle?: string | undefined;
}

/**
 * Every failure this import distinguishes, per plan.md's error-taxonomy requirement.
 *
 * The five archive codes are re-exported from `readArchive.ts` rather than collapsed into one
 * "bad file", because they are separately actionable: a writer who hit `archive_too_large` has a
 * different next step from one whose file is `not_a_zip`.
 */
export type DocxImportErrorCode =
  | DocxArchiveErrorCode
  | 'not_xml'
  | 'doctype_rejected'
  | 'too_large'
  | 'empty_result';

export class DocxImportError extends Error {
  readonly code: DocxImportErrorCode;

  constructor(code: DocxImportErrorCode, message: string) {
    super(message);
    this.name = 'DocxImportError';
    this.code = code;
  }
}

export function docxToScreenplay(
  archive: Uint8Array,
  options: DocxImportOptions = {},
): DocxImportResult {
  const analysis = (() => {
    try {
      return analyzeDocxIndentation(archive);
    } catch (error) {
      // Both lower layers already classify their own failures precisely, so this re-labels rather
      // than re-diagnoses. Anything else is a genuine programming error and must not be dressed up
      // as a bad input file.
      if (error instanceof DocxArchiveError) {
        throw new DocxImportError(error.code, error.message);
      }
      if (error instanceof XmlParseError) {
        throw new DocxImportError(error.code, error.message);
      }
      throw error;
    }
  })();

  const { assembly, classification } = analysis;

  if (assembly.blocks.length === 0) {
    throw new DocxImportError(
      'empty_result',
      assembly.nonBodyLines.length > 0
        ? 'That document was read successfully but contained no screenplay body -- only title-page ' +
          'or heading lines, which are not a screenplay on their own.'
        : 'That document was read successfully but contained no text to import.',
    );
  }

  /*
   * **Exactly one title page, always.** The owner's instruction was explicit: an imported
   * screenplay should have a title page even if it is blank, because every other screenplay in this
   * product has one and an import that silently omits it reads as a missing feature.
   *
   * `assembleTitlePage` fills what the title-page conventions genuinely identify (see its own doc
   * comment for why the credit line makes that possible), and the fallback title covers a document
   * that offered nothing -- matching `createDefaultTitlePage`, which also pairs a title with the
   * `written by` credit so a writer has a line to type into rather than an empty page.
   */
  const assembledTitlePage = assembleTitlePage(assembly.nonBodyLines);
  const fallbackTitle = options.fallbackTitle?.trim();
  const titlePage: TitlePage = {
    id: crypto.randomUUID(),
    ...assembledTitlePage.fields,
    ...(assembledTitlePage.fields.title === undefined
      ? {
          title:
            fallbackTitle !== undefined && fallbackTitle !== ''
              ? fallbackTitle.slice(0, MAX_SCREENPLAY_TITLE_LENGTH)
              : 'Untitled Screenplay',
        }
      : {}),
    ...(assembledTitlePage.fields.credit === undefined ? { credit: 'written by' } : {}),
  };

  const candidate: Screenplay = {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    /*
     * The screenplay's own `title` is its working label in the project list, which this product
     * keeps deliberately separate from the title page's `title` (the film's title). The caller
     * overwrites this with the filename-derived label it holds; the title page carries whatever the
     * document actually said.
     */
    title: (titlePage.title ?? 'Untitled Screenplay').slice(0, MAX_SCREENPLAY_TITLE_LENGTH),
    titlePages: [titlePage],
    /*
     * **Defaults, not recovered from the file, and this is a real limitation worth stating.**
     * A `.docx` does carry page margins in `w:sectPr`, so some of these values are technically
     * present -- but `DocumentSettings` is a closed set of this product's own choices (page size,
     * margins, type size, dialogue widths), and a Word document's margins describe where Word put
     * text, not which of those choices its author intended. Reading the margins back would make a
     * document converted by a tool with slightly different margins silently change this
     * screenplay's settings, which is the opposite of faithful. A writer can set them afterwards.
     */
    documentSettings: DEFAULT_DOCUMENT_SETTINGS,
    blocks: [...assembly.blocks],
    // Nothing to recover: `screenplayToDocx` never writes annotations to the file, the same
    // round-trip statement `packages/fdx` makes about its own exporter.
    annotations: [],
  };

  const validated = safeParseScreenplay(candidate);
  if (!validated.success) {
    // Believed unreachable: `assembleBlocks` validates nothing itself, but every block it emits is
    // built from a closed set of element kinds with text taken straight from the document. Kept
    // because "believed unreachable" is not "cannot happen", and a validation failure that threw a
    // raw Zod error at a writer would be the worst possible way to find out.
    throw new DocxImportError(
      'empty_result',
      `The imported screenplay did not pass validation: ${validated.error.message}`,
    );
  }

  // `cluster` and `clusterAndText` are the two bases that lean on geometry, and geometry is the
  // evidence that varies between producers -- a converter whose dialogue sits half an inch from
  // ours is exactly the case the clusterer exists to absorb. `text` and `sequence` are inference
  // too, but they read the writing itself rather than the ruler, and they do not shift when the
  // same screenplay is exported by a different tool. Counting only the former keeps this number
  // meaning "decided by where the line sat", which is what a writer needs to judge.
  const inferredFromPosition = classification.paragraphs.filter(
    (paragraph) =>
      paragraph.element !== undefined &&
      (paragraph.basis === 'cluster' || paragraph.basis === 'clusterAndText'),
  ).length;

  return {
    report: {
      blockCount: assembly.blocks.length,
      flattenedDualDialogueParagraphs: assembly.flattenedDualDialogueParagraphs,
      inferredFromPosition,
      titlePageFields: Object.keys(assembledTitlePage.fields).sort(),
      unplacedTitlePageLines: assembledTitlePage.unplacedLines,
      truncated: assembly.truncated,
      unknownStyles: classification.unknownStyles,
      usedStyleFastPath: classification.usedStyleFastPath,
    },
    screenplay: validated.data,
  };
}
