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
 * Lifts a leading scene number out of a heading's text into its own field.
 *
 * `1  INT. UNION STATION - NIGHT` arrives from both real FDX converters with the number inside the
 * text. The canonical model has a `sceneNumber` field for exactly this, and
 * `packages/fdx/src/import.ts` populates it from Final Draft's own `Number` attribute -- so leaving
 * it embedded here would make the same screenplay import differently depending on which format it
 * arrived in, and would put a number into text that the renderer draws separately.
 *
 * Only a *leading* number is taken, and only when something remains after it: a heading that is
 * nothing but a number is not a numbered heading, it is a stray line, and emptying its text would
 * fail validation.
 */
const LEADING_SCENE_NUMBER = /^[#\s]*(\d+[a-zA-Z]?)[.):\s]\s*/;

export function splitSceneNumber(text: string): {
  readonly sceneNumber: string | undefined;
  readonly text: string;
} {
  const match = LEADING_SCENE_NUMBER.exec(text);
  if (!match) return { sceneNumber: undefined, text };
  const remainder = text.slice(match[0].length).trim();
  if (remainder === '') return { sceneNumber: undefined, text };
  const sceneNumber = match[1]!;
  if (sceneNumber.length > MAX_SCENE_NUMBER_LENGTH) return { sceneNumber: undefined, text };
  return { sceneNumber, text: remainder };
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
      const { sceneNumber, text } = splitSceneNumber(paragraph.text);
      blocks.push({
        id: newId(),
        ...(sceneNumber === undefined ? {} : { sceneNumber }),
        text,
        type: 'scene_heading',
      });
      continue;
    }

    blocks.push({ id: newId(), text: paragraph.text, type: paragraph.element });
  }

  return { blocks, flattenedDualDialogueParagraphs, nonBodyLines, truncated };
}
