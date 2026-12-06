import { MAX_ROOT_BLOCKS, MAX_SCENE_NUMBER_LENGTH } from '@finaler-draft/screenplay';
import { type ScreenplayElementKind } from '@finaler-draft/screenplay/pageFormat';
import { type ClassifiedParagraph } from './classify.js';

/**
 * Turns classified paragraphs into canonical screenplay blocks.
 *
 * The last step of the import path, and deliberately the dullest: by the time a paragraph reaches
 * here every judgement has been made, so this assembles rather than decides. What it *does* own is
 * the three things that only make sense once the whole sequence is in hand -- dropping what is not
 * body content, lifting a scene number out of its heading's text, and flattening dual dialogue.
 */

/** A canonical block, in the shape `@finaler-draft/screenplay`'s schema validates. */
export type AssembledBlock =
  | {
      readonly id: string;
      readonly type: 'scene_heading';
      readonly text: string;
      readonly sceneNumber?: string;
    }
  | {
      readonly id: string;
      readonly type: Exclude<ScreenplayElementKind, 'scene_heading'>;
      readonly text: string;
    };

export interface AssemblyResult {
  readonly blocks: readonly AssembledBlock[];
  /**
   * Lines recognized as not being body content -- title-page lines, headers, notes -- in document
   * order, with the text as it appeared.
   *
   * **Reported rather than assembled into a title page.** The canonical model has a separate
   * `titlePages` collection with named fields (title, credit, author, source, draft date, contact),
   * and deciding which centred line is the author and which is the credit is its own inference
   * problem -- one that genuinely needs a writer to confirm it, because the lines carry no marker
   * distinguishing them. Guessing here would silently file someone's name under "source".
   */
  readonly nonBodyLines: readonly string[];
  /**
   * How many paragraphs were dual-dialogue content that got flattened into the main sequence.
   *
   * Surfaced because it is the one lossy thing this importer does on purpose: a writer whose script
   * has simultaneous speech should be told it became sequential, not left to discover it.
   */
  readonly flattenedDualDialogueParagraphs: number;
  /** True when the block count hit `MAX_ROOT_BLOCKS` and the rest were dropped. */
  readonly truncated: boolean;
}

/**
 * Lifts a scene number out of a heading's text into its own field.
 *
 * The canonical model has a `sceneNumber` field, and `packages/fdx/src/import.ts` populates it from
 * Final Draft's own `Number` attribute -- so leaving a number embedded in the text would make the
 * same screenplay import differently depending on which format it arrived in, and would put a
 * number into text that the renderer draws separately.
 *
 * **Two positions are recognized, because two real producers put it in two different places.**
 *
 * Leading (`1  INT. UNION STATION - NIGHT`) is what both FDX-to-DOCX converters emit.
 *
 * Trailing (`INT. KITCHEN - DAY  (scene 12A)`) is what **this repository's own DOCX export**
 * emits, and it was found by round-tripping that export back through this importer. WordprocessingML
 * has no structural equivalent to FDX's `Number` attribute, so `documentXml.ts` appends the number
 * as a trailing run rather than dropping it -- a sound decision for export, which has to keep the
 * number visible somewhere. But it means that until this case was handled, exporting a numbered
 * screenplay and importing it again left `(scene 12A)` welded into the heading text forever, with
 * the field empty. Our own export was the one producer whose round trip we could not survive.
 *
 * Matching the trailing form is narrow rather than clever: the literal word `scene` in parentheses
 * at the very end. That is this package's own documented output, not a guess at what someone might
 * type, which is why it can be recognized with confidence.
 *
 * Leading is tried first. A heading cannot carry a number in both positions, and if one somehow did,
 * the converters' convention is the more widespread.
 *
 * In both positions the number is taken only when something remains after removing it: a heading
 * that is nothing but a number is not a numbered heading, it is a stray line, and emptying its text
 * would fail validation.
 */
const LEADING_SCENE_NUMBER = /^[#\s]*(\d+[a-zA-Z]?)[.):\s]\s*/;
const TRAILING_SCENE_NUMBER = /\s*\(scene\s+([^)\s]+)\)\s*$/i;

export function splitSceneNumber(text: string): {
  readonly sceneNumber: string | undefined;
  readonly text: string;
} {
  const leading = LEADING_SCENE_NUMBER.exec(text);
  if (leading) {
    return keepIfUsable(leading[1]!, text.slice(leading[0].length).trim(), text);
  }
  const trailing = TRAILING_SCENE_NUMBER.exec(text);
  if (trailing) {
    return keepIfUsable(trailing[1]!, text.slice(0, trailing.index).trim(), text);
  }
  return { sceneNumber: undefined, text };
}

/**
 * Accepts a lifted number only if both halves survive the schema: text that is not empty, and a
 * number within `MAX_SCENE_NUMBER_LENGTH`. Otherwise the text is returned untouched, because a
 * heading that keeps a stray number is a cosmetic problem and a block that fails validation is not.
 */
function keepIfUsable(
  sceneNumber: string,
  remainder: string,
  original: string,
): { readonly sceneNumber: string | undefined; readonly text: string } {
  if (remainder === '') return { sceneNumber: undefined, text: original };
  if (sceneNumber.length > MAX_SCENE_NUMBER_LENGTH) {
    return { sceneNumber: undefined, text: original };
  }
  return { sceneNumber, text: remainder };
}

/**
 * Collapses the newlines a `w:br` leaves in a paragraph's text (see `leadingOffset.ts`) into single
 * spaces.
 *
 * A screenplay block is one line -- the canonical model has no soft break inside a block -- so a
 * line break the author put inside one paragraph has to become something. A space keeps the words
 * apart, which is the part that matters; the previous behaviour dropped the break entirely and ran
 * the words together.
 */
function collapseBreaks(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').trim();
}

export interface AssembleOptions {
  /** Injected so tests are deterministic; defaults to `crypto.randomUUID`. */
  readonly newId?: () => string;
}

export function assembleBlocks(
  paragraphs: readonly ClassifiedParagraph[],
  options: AssembleOptions = {},
): AssemblyResult {
  const newId = options.newId ?? (() => crypto.randomUUID());
  const blocks: AssembledBlock[] = [];
  const nonBodyLines: string[] = [];
  let flattenedDualDialogueParagraphs = 0;
  let truncated = false;

  for (const paragraph of paragraphs) {
    if (paragraph.excluded === 'blank') continue;
    if (paragraph.excluded === 'nonBody') {
      nonBodyLines.push(paragraph.text);
      continue;
    }

    /*
     * **Dual dialogue is flattened, on the owner's explicit decision.**
     *
     * The canonical model does have a `dual_dialogue` container, and this importer can already tell
     * which paragraphs belong to one -- they arrive marked `tableCell`, because every converter seen
     * so far expresses simultaneous speech as a two-column table. But `packages/layout` throws
     * `UnsupportedBlockError` on that block type, for a stated reason: its column geometry is
     * unspecified, so it cannot be paginated. The editor refuses to open a screenplay containing one
     * at all, read-only with a banner.
     *
     * So importing it faithfully would produce documents a writer cannot edit -- a worse outcome
     * than importing it lossily. Flattening emits the cells in reading order, which for a
     * two-column table is the left column then the right: the speeches become sequential instead of
     * simultaneous. `flattenedDualDialogueParagraphs` counts them so the loss can be reported rather
     * than discovered.
     *
     * The marking survives in the classification, so the slice that settles the geometry can
     * reconstruct these from the same import path without re-deriving anything.
     */
    if (paragraph.excluded === 'tableCell') {
      if (paragraph.element === undefined) continue;
      flattenedDualDialogueParagraphs += 1;
    }

    if (paragraph.element === undefined) continue;

    if (blocks.length >= MAX_ROOT_BLOCKS) {
      truncated = true;
      break;
    }

    if (paragraph.element === 'scene_heading') {
      const { sceneNumber, text } = splitSceneNumber(collapseBreaks(paragraph.text));
      blocks.push({
        id: newId(),
        ...(sceneNumber === undefined ? {} : { sceneNumber }),
        text,
        type: 'scene_heading',
      });
      continue;
    }

    blocks.push({ id: newId(), text: collapseBreaks(paragraph.text), type: paragraph.element });
  }

  return { blocks, flattenedDualDialogueParagraphs, nonBodyLines, truncated };
}
