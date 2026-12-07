import {
  DEFAULT_TAB_STOP_TWIPS,
  type OoxmlDocumentContext,
  type OoxmlParagraph,
  type OoxmlRun,
  type OoxmlRunFont,
  type OoxmlTabStop,
} from './ooxmlModel.js';
import { resolveParagraphProperties } from './paragraphProperties.js';

/**
 * Measures where a paragraph's text visually begins, as a single offset in twips from the text
 * margin -- collapsing every mechanism a writer might have used to put it there.
 *
 * **The design decision this file exists to make.** A writer can indent by setting a paragraph
 * margin, by a first-line indent, by a hanging indent, by pressing Tab, by typing spaces, or by
 * applying a style that does any of those. Downstream classification does not care which; it cares
 * where the text starts. So every mechanism is resolved here, once, into one number, and nothing
 * below this layer branches on mechanism again. Adding a sixth mechanism later changes this file
 * and nothing else.
 *
 * **Why the offset is from the text margin, not the page edge.** `w:ind` is itself margin-relative,
 * so a document with unusual page margins yields the same offsets as one with standard margins.
 * That is the behaviour we want: a writer who set 1.25in page margins has not changed their
 * screenplay's structure, and classification should not see a different document because of it.
 *
 * **What is approximate, stated rather than hidden.** Converting leading *spaces* to a width is
 * exact only for a monospace face. Converting a *tab* is exact only once tab stops are known, and a
 * document that relies on Word's default stop is exact only if `w:defaultTabStop` was read from
 * `settings.xml` rather than assumed. Each result therefore carries the mechanisms that contributed
 * and an `exactness`, so a caller can treat a confidently-measured paragraph differently from a
 * guessed one -- and so the eventual confirmation UI can explain itself.
 */

/**
 * Faces known to be monospace, with each one's advance width as a fraction of the em.
 *
 * Deliberately a small allowlist rather than a heuristic on the name: "Courier Prime" is this
 * project's own export face and every other entry is a face a screenplay plausibly arrives in.
 * Guessing that an unknown face is monospace because its name contains "mono" would be wrong for
 * proportional faces with "mono" in the name, and the cost of being wrong here is a silently
 * mismeasured offset rather than a visible failure.
 */
const MONOSPACE_FACES_BY_ADVANCE_EM: ReadonlyMap<string, number> = new Map([
  ['courier prime', 0.6],
  ['courier new', 0.6],
  ['courier', 0.6],
  ['courier final draft', 0.6],
  ['cousine', 0.6],
  ['nimbus mono ps', 0.6],
  ['consolas', 0.55],
]);

/**
 * The fallback advance for one space when the face is unknown or proportional, expressed as a
 * fraction of the type size.
 *
 * 0.25em is the conventional space width for a proportional serif face at text sizes. It is a
 * **guess**, which is why any measurement that uses it is reported as `approximate`: a paragraph
 * indented by spaces in Times New Roman cannot be placed precisely, and the honest response is a
 * number plus a warning, not a number alone.
 */
const PROPORTIONAL_SPACE_WIDTH_EM = 0.25;

/** Twips per point, per ECMA-376: a point is a twentieth of an inch-based twip unit. */
const TWIPS_PER_POINT = 20;

/** 12pt type, the screenplay standard, when a run declares no size. */
const DEFAULT_FONT_HALF_POINTS = 24;

export type OffsetMechanism =
  | 'documentDefaultIndent'
  | 'styleIndent'
  | 'directIndent'
  | 'firstLineIndent'
  | 'hangingIndent'
  | 'tabs'
  | 'spaces';

export type OffsetExactness =
  /** Every contributing mechanism was exactly measurable. */
  | 'exact'
  /** At least one contribution was estimated -- spaces in a non-monospace face, or an assumed default tab stop. */
  | 'approximate'
  /** The offset does not describe where text begins, because the paragraph is centred or right-aligned. */
  | 'notPositional';

export interface LeadingOffsetMeasurement {
  readonly offsetTwips: number;
  readonly exactness: OffsetExactness;
  readonly mechanisms: readonly OffsetMechanism[];
  /** `w:jc`, normalized to the three cases that matter for inference. */
  readonly alignment: 'left' | 'center' | 'right' | 'justified';
  /** Human-readable reasons the measurement is not `exact`. Empty when it is. */
  readonly caveats: readonly string[];
  /** The paragraph's visible text, leading whitespace removed. */
  readonly text: string;
  /**
   * Carried through from `OoxmlParagraph.tableNesting`. The measurement is still correct *relative
   * to its own cell*; what it is not is comparable with a body paragraph, which is why
   * `clusterIndents` excludes it rather than this function refusing to measure it.
   */
  readonly tableNesting: number;
}

/**
 * The effective font for a run: the run's own `w:rPr` if it has one, otherwise what it inherits
 * from the style chain and document defaults.
 *
 * The order matters and the fallback is the common path, not the exceptional one -- in real Word
 * output the run usually carries nothing at all.
 */
function spaceWidthTwips(
  run: OoxmlRun | undefined,
  inherited: OoxmlRunFont,
): { width: number; exact: boolean } {
  const halfPoints = run?.fontHalfPoints ?? inherited.halfPoints ?? DEFAULT_FONT_HALF_POINTS;
  const points = halfPoints / 2;
  const face = (run?.fontAscii ?? inherited.ascii)?.trim().toLowerCase();
  const advanceEm = face ? MONOSPACE_FACES_BY_ADVANCE_EM.get(face) : undefined;
  if (advanceEm !== undefined) {
    // Exact: a monospace advance is the face's own pitch, identical for every character.
    //
    // Expressed per em rather than as characters-per-inch, because pitch **scales with type size**
    // and a characters-per-inch figure silently does not: Courier at 0.6em is 10 characters per inch
    // at 12pt (0.6 x 12pt = 7.2pt = 144 twips = 1/10in) but 20 per inch at 6pt. An earlier revision
    // stored 10 and returned `TWIPS_PER_INCH / 10` unconditionally, which measured ten leading
    // spaces as a full inch at every size -- wrong for any document not set at 12pt, and invisible
    // because the screenplay default is exactly 12pt.
    return { exact: true, width: advanceEm * points * TWIPS_PER_POINT };
  }
  return { exact: false, width: points * PROPORTIONAL_SPACE_WIDTH_EM * TWIPS_PER_POINT };
}

/**
 * Where a tab lands, given the stops in force.
 *
 * A tab advances to the first stop strictly to the right of the current position. Only stops that
 * place text leftward from the stop are usable as a left offset: a `center`, `right` or `decimal`
 * stop positions text *around* the stop rather than starting it there, and a `bar` stop draws a
 * rule and does not advance text at all. Treating those as left stops would report text as
 * beginning where it visually does not.
 *
 * With no usable stop to the right, Word advances to the next multiple of the document's default
 * tab stop. The multiple must be **strictly** greater than the current position, or a tab pressed
 * at a position that is already an exact multiple would advance by nothing.
 */
function advanceToNextTabStop(
  currentTwips: number,
  stops: readonly OoxmlTabStop[],
  defaultTabStopTwips: number,
): number {
  const usable = stops
    .filter((stop) => stop.alignment === 'left' || stop.alignment === 'start')
    .map((stop) => stop.positionTwips)
    .filter((position) => position > currentTwips)
    .sort((a, b) => a - b);
  const explicit = usable[0];
  if (explicit !== undefined) return explicit;
  if (defaultTabStopTwips <= 0) return currentTwips;
  return (Math.floor(currentTwips / defaultTabStopTwips) + 1) * defaultTabStopTwips;
}

function normalizeAlignment(
  justification: string | undefined,
): 'left' | 'center' | 'right' | 'justified' {
  switch (justification) {
    case 'center':
      return 'center';
    case 'right':
    case 'end':
      return 'right';
    case 'both':
    case 'distribute':
      return 'justified';
    default:
      return 'left';
  }
}

export function measureLeadingOffset(
  paragraph: OoxmlParagraph,
  context: OoxmlDocumentContext,
): LeadingOffsetMeasurement {
  const resolved = resolveParagraphProperties(paragraph, context);
  const mechanisms: OffsetMechanism[] = [];
  const caveats: string[] = [];

  const left = resolved.indent.leftTwips ?? 0;
  if (left !== 0) {
    // Which level supplied it matters for the explanation, not the arithmetic.
    if (paragraph.properties.indent?.leftTwips !== undefined) mechanisms.push('directIndent');
    else if (resolved.styleChain.length > 0) mechanisms.push('styleIndent');
    else mechanisms.push('documentDefaultIndent');
  }

  /*
   * First-line and hanging indents both move the *first* line, which for a screenplay is the line
   * that matters: every element is a single paragraph, and a wrapped dialogue block's continuation
   * lines sit at the left indent regardless.
   *
   * **An assumption worth flagging rather than burying:** when a paragraph specifies both
   * `w:firstLine` and `w:hanging`, this treats `hanging` as the winner. Word's own behaviour here
   * is not something this project has verified against a real document, and the combination is rare
   * enough in practice that no sample was available. It is recorded in the progress document's
   * "unverified" list. Both being present at least produces a caveat, so a document that hits it is
   * visible rather than silent.
   */
  const hanging = resolved.indent.hangingTwips;
  const firstLine = resolved.indent.firstLineTwips;
  let offset = left;
  if (hanging !== undefined && hanging !== 0) {
    offset -= hanging;
    mechanisms.push('hangingIndent');
    if (firstLine !== undefined && firstLine !== 0) {
      caveats.push(
        'The paragraph sets both a first-line and a hanging indent; the hanging indent was used.',
      );
    }
  } else if (firstLine !== undefined && firstLine !== 0) {
    offset += firstLine;
    mechanisms.push('firstLineIndent');
  }

  /*
   * Leading tabs and spaces, in document order, stopping at the first run that contributes visible
   * text. Whitespace-only text runs between tabs are treated as leading whitespace too -- Word
   * splits runs on formatting boundaries, so "tab, tab, text" can arrive as five runs, and a walk
   * that stopped at the first text run would miss the second tab.
   */
  const defaultTabStopTwips = context.defaultTabStopTwips ?? DEFAULT_TAB_STOP_TWIPS;
  const usedAssumedDefaultTabStop = context.defaultTabStopTwips === undefined;
  let sawTab = false;
  let sawSpaces = false;
  let spacesWereApproximate = false;
  let text = '';
  let leadingDone = false;

  for (const run of paragraph.runs) {
    if (leadingDone) {
      if (run.kind === 'text' && run.text !== undefined) text += run.text;
      /*
       * `w:br` and `w:cr` are line breaks *inside* one paragraph (ECMA-376 section 17.3.3.1), and
       * they now contribute a newline rather than nothing.
       *
       * **Dropping them silently ran words together**, which a round trip of this package's own
       * export exposed: a title page's contact block is written as one paragraph with `w:br`
       * between its lines (see `documentXml.ts`'s `renderContactParagraph`, which chose `w:br`
       * deliberately over embedded newlines), and it came back as
       * `"Ada Lovelace555 Example Stada@example.com"` -- three fields welded together with no
       * separator left to recover them by.
       *
       * This reports what the document says; each consumer normalizes for its own model. The title
       * page splits on it, because `contact` is genuinely a list of lines. `assembleBlocks`
       * collapses it, because a screenplay block is one line.
       */
      if (run.kind === 'break') text += '\n';
      continue;
    }
    if (run.kind === 'tab') {
      offset = advanceToNextTabStop(offset, resolved.tabStops, defaultTabStopTwips);
      sawTab = true;
      continue;
    }
    if (run.kind === 'text' && run.text !== undefined) {
      // U+00A0 (non-breaking space) counts: a writer who typed Option-Space to indent produced
      // the same visual result and the same intent as one who typed Space.
      const match = /^[ \t\u00a0]*/.exec(run.text);
      const leading = match ? match[0] : '';
      const remainder = run.text.slice(leading.length);
      if (leading.length > 0) {
        const { width, exact } = spaceWidthTwips(run, resolved.inheritedRunFont);
        // A literal tab character inside `w:t` is rare but legal, and advances like `<w:tab/>`.
        for (const character of leading) {
          if (character === '\t') {
            offset = advanceToNextTabStop(offset, resolved.tabStops, defaultTabStopTwips);
            sawTab = true;
          } else {
            offset += width;
            sawSpaces = true;
            if (!exact) spacesWereApproximate = true;
          }
        }
      }
      if (remainder.length > 0) {
        text = remainder;
        leadingDone = true;
      }
      continue;
    }
    // A break or any other run type ends the leading region without contributing to it.
    if (run.kind === 'break') leadingDone = true;
  }

  if (sawTab) mechanisms.push('tabs');
  if (sawSpaces) mechanisms.push('spaces');

  const alignment = normalizeAlignment(resolved.justification);

  if (spacesWereApproximate) {
    caveats.push(
      'Leading spaces were measured against an estimated space width, because the run is not in a known monospace face.',
    );
  }
  if (sawTab && usedAssumedDefaultTabStop && resolved.tabStops.length === 0) {
    caveats.push(
      `No tab stops and no w:defaultTabStop were available, so tabs were measured against Word's ${DEFAULT_TAB_STOP_TWIPS}-twip default.`,
    );
  }
  if (resolved.styleChainTruncated) {
    caveats.push(
      'The style inheritance chain was cut short (a cycle or excessive depth), so inherited indentation may be incomplete.',
    );
  }
  if (paragraph.hasNumbering === true) {
    caveats.push(
      'The paragraph is list-numbered, and numbering indentation is not resolved, so the real offset may be larger.',
    );
  }

  let exactness: OffsetExactness;
  if (alignment === 'center' || alignment === 'right') exactness = 'notPositional';
  else if (caveats.length > 0) exactness = 'approximate';
  else exactness = 'exact';

  return {
    alignment,
    caveats,
    exactness,
    mechanisms,
    // Negative offsets are legal -- a hanging indent larger than the left indent puts the first
    // line left of the margin -- and are kept rather than clamped, because clamping would make two
    // genuinely different paragraphs measure the same.
    offsetTwips: Math.round(offset),
    tableNesting: paragraph.tableNesting ?? 0,
    text: text.trim(),
  };
}
