/**
 * The shape of the WordprocessingML this importer reasons about, modelled **as the XML actually
 * is** rather than as a convenient abstraction.
 *
 * That choice is deliberate. The hard part of DOCX import is that a writer can express the same
 * visual indentation in at least five unrelated ways -- a paragraph margin, a first-line indent, a
 * hanging indent, literal tab characters, or literal spaces -- and any of those can arrive directly
 * on the paragraph or be inherited from a named style, which can itself inherit from another style.
 * A model that flattened those into "indentation: number" would have to make the hard decision
 * during parsing, in the one place where there is no room to record that a value was approximate or
 * contested. Keeping the fields separate means `resolveParagraphProperties` and
 * `measureLeadingOffset` can make that decision explicitly, together, and report how they made it.
 *
 * Every type here corresponds to a real element or attribute in ECMA-376 Part 1. Where this file
 * omits something, that is noted rather than silently dropped -- see `OoxmlParagraph.numbering`.
 *
 * **Units are twips throughout** (1/1440 inch), which is what `w:ind` and `w:tabs` natively use.
 * No conversion happens in this layer at all.
 */

/**
 * `w:ind`. Every field is optional because a real document's `w:ind` carries only the attributes
 * someone set.
 *
 * `leftTwips`/`rightTwips` cover both spellings: `w:left`/`w:right` (transitional, which Word
 * writes and which this project's own export writes) and `w:start`/`w:end` (strict). The parsing
 * layer is responsible for folding `start`/`end` into these two fields; accepting only `left`/
 * `right` would silently read every strict-conformance document as having no indentation at all.
 */
export interface OoxmlIndent {
  readonly leftTwips?: number | undefined;
  readonly rightTwips?: number | undefined;
  /** `w:firstLine`: an additional indent applied to the first line only, rightward. */
  readonly firstLineTwips?: number | undefined;
  /** `w:hanging`: the first line is pulled *leftward* out of the left indent by this much. */
  readonly hangingTwips?: number | undefined;
}

/**
 * `w:jc`. `start`/`end` are the strict spellings of `left`/`right`; `both` and `distribute` are
 * justified text.
 *
 * This matters to indentation inference more than it looks: for a centred or right-aligned
 * paragraph the left indent does not describe where the text visually begins, so a measured left
 * offset must not be treated as a position. A right-aligned paragraph is itself a strong signal of
 * a transition, which is the one screenplay element the specification right-aligns.
 */
export type OoxmlJustification =
  | 'left'
  | 'start'
  | 'center'
  | 'right'
  | 'end'
  | 'both'
  | 'distribute';

/**
 * One `w:tab` inside `w:tabs`.
 *
 * `clear` is not an alignment but a removal: it cancels an inherited stop at that position. It is
 * represented here rather than filtered during parsing because cancelling an inherited stop is only
 * meaningful once inheritance has been resolved, which happens a layer up.
 */
export interface OoxmlTabStop {
  readonly positionTwips: number;
  readonly alignment: 'left' | 'start' | 'center' | 'right' | 'end' | 'decimal' | 'bar' | 'clear';
}

/**
 * One `w:r` (run), reduced to what indentation measurement needs: whether it advances to a tab
 * stop, what text it contributes, and the font that text is set in.
 *
 * `fontAscii`/`fontHalfPoints` exist only so leading *spaces* can be converted to a width. For a
 * monospace face that conversion is exact; for a proportional one it cannot be, and
 * `measureLeadingOffset` says so in its result rather than pretending otherwise.
 */
export interface OoxmlRun {
  readonly kind: 'text' | 'tab' | 'break' | 'other';
  /** Present for `kind: 'text'`. `w:t` content, already XML-unescaped. */
  readonly text?: string | undefined;
  /** `w:rFonts/@w:ascii`. */
  readonly fontAscii?: string | undefined;
  /** `w:sz`, in half-points, as the attribute natively stores it. */
  readonly fontHalfPoints?: number | undefined;
}

/**
 * The run formatting that bears on measuring a *space*, from `w:rPr`.
 *
 * **This is inherited far more often than it is set directly, and that caught a real bug.** In
 * every one of the three sample documents inspected while building this, no run in
 * `word/document.xml` carried `w:rFonts` at all -- the face and size live once, in
 * `word/styles.xml`'s `w:docDefaults/w:rPrDefault`. An implementation that reads the font off the
 * run alone therefore sees nothing, falls back to a proportional estimate, and measures a leading
 * space in Courier Prime 12pt as 60 twips instead of 144: wrong by a factor of 2.4, on exactly the
 * documents that indent with spaces, while reporting itself as merely "approximate".
 */
export interface OoxmlRunFont {
  /** `w:rFonts/@w:ascii`. */
  readonly ascii?: string | undefined;
  /** `w:sz`, in half-points. */
  readonly halfPoints?: number | undefined;
}

/** The subset of `w:pPr` that bears on indentation, plus the style reference. */
export interface OoxmlParagraphProperties {
  /** `w:pStyle/@w:val`. */
  readonly styleId?: string | undefined;
  readonly indent?: OoxmlIndent | undefined;
  readonly justification?: OoxmlJustification | undefined;
  readonly tabStops?: readonly OoxmlTabStop[] | undefined;
}

/** One `w:p`. */
export interface OoxmlParagraph {
  readonly properties: OoxmlParagraphProperties;
  readonly runs: readonly OoxmlRun[];
  /**
   * `w:numPr` -- list numbering, which carries indentation of its own through the numbering
   * definitions in `word/numbering.xml`.
   *
   * **Deliberately not resolved.** A screenplay has no numbered lists, and resolving numbering
   * indentation properly means reading a third part file and walking abstract-numbering levels. A
   * paragraph that *is* list-numbered is recorded here as a flag so that `measureLeadingOffset` can
   * lower its confidence and say why, rather than silently reporting an offset that omits the
   * list's own contribution. Honest ignorance beats a confident wrong number.
   */
  readonly hasNumbering?: boolean | undefined;
  /**
   * How many `w:tbl` levels enclose this paragraph. Absent or `0` means it is a body paragraph.
   *
   * **This exists because a cell paragraph's indent has a different origin.** `w:ind` inside a
   * table cell is measured from the *cell's* content edge, not from the page's text margin, so its
   * offset is not comparable with a body paragraph's and must never be clustered alongside one.
   *
   * Found by running this layer against a real FDX-to-DOCX conversion (Screenweaver output,
   * inspected 2026-11-30): the file expresses dual dialogue as a two-column table -- the same
   * approach this project's own export uses -- and the character cue inside those cells carries a
   * direct `w:ind w:left="1296"` against a style that says `3168`. Flattened into the body, the
   * same `Character` style measured at two unrelated positions and one element kind split across
   * two clusters. Nothing about that failure was visible in a fixture; it took the real file.
   */
  readonly tableNesting?: number | undefined;
}

/** One entry in `word/styles.xml`. */
export interface OoxmlStyle {
  readonly styleId: string;
  /**
   * `w:name/@w:val` -- the style's human-readable name, which can differ entirely from its id. A
   * style whose id is `Style17` may be named `Dialogue`, and in that file the name is the only
   * readable signal, so both are carried.
   */
  readonly displayName?: string | undefined;
  /** `w:basedOn/@w:val` -- the parent style this one inherits from. */
  readonly basedOn?: string | undefined;
  readonly indent?: OoxmlIndent | undefined;
  readonly justification?: OoxmlJustification | undefined;
  readonly tabStops?: readonly OoxmlTabStop[] | undefined;
  /** The style's own `w:rPr` font, which a run with no font of its own inherits. */
  readonly runFont?: OoxmlRunFont | undefined;
}

/**
 * Everything outside a single paragraph that its effective properties depend on.
 *
 * `defaultTabStopTwips` comes from `word/settings.xml`'s `w:defaultTabStop`. **This is the value
 * most likely to be wrong if it is guessed**: a tab does not advance a fixed distance, it advances
 * to the next stop, and in the absence of explicit stops that means the next multiple of this
 * setting. Word's own default is 720 twips (half an inch), which `DEFAULT_TAB_STOP_TWIPS` below
 * states once so no call site has to.
 */
export interface OoxmlDocumentContext {
  /** Keyed by `styleId`. */
  readonly styles: ReadonlyMap<string, OoxmlStyle>;
  /** `w:docDefaults/w:pPrDefault/w:pPr`. */
  readonly documentDefaults?:
    | {
        readonly indent?: OoxmlIndent | undefined;
        readonly justification?: OoxmlJustification | undefined;
        readonly tabStops?: readonly OoxmlTabStop[] | undefined;
        /** `w:docDefaults/w:rPrDefault/w:rPr` -- where the face and size usually actually live. */
        readonly runFont?: OoxmlRunFont | undefined;
      }
    | undefined;
  readonly defaultTabStopTwips?: number | undefined;
}

/** Word's own default `w:defaultTabStop`: half an inch. */
export const DEFAULT_TAB_STOP_TWIPS = 720;

/** Twips per inch, per ECMA-376. */
export const TWIPS_PER_INCH = 1440;
