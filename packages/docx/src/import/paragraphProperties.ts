import {
  type OoxmlDocumentContext,
  type OoxmlIndent,
  type OoxmlJustification,
  type OoxmlParagraph,
  type OoxmlRunFont,
  type OoxmlTabStop,
} from './ooxmlModel.js';

/**
 * Resolves a paragraph's *effective* indentation, justification and tab stops by applying
 * WordprocessingML's inheritance chain.
 *
 * **Why this exists at all, and why it is the most important file in the importer.** A paragraph
 * styled "Dialogue" in Word very often carries **no `w:ind` of its own**: the indentation lives on
 * the named style, or on a style that style is based on. An importer that reads only direct
 * formatting sees every such paragraph at offset zero and concludes the document has no
 * indentation structure whatsoever -- which is the single most likely way for DOCX import to fail
 * quietly on exactly the files it should handle best, the ones produced by other screenwriting
 * software.
 *
 * **Precedence, least to most specific:** document defaults (`w:docDefaults`), then the style
 * chain from the most distant ancestor down to the paragraph's own style, then the paragraph's
 * direct formatting. That is ECMA-376's order, and it is applied **field by field** rather than
 * object by object: a style that sets only `w:left` must not erase a `w:firstLine` inherited from
 * its parent. Merging whole objects is the obvious implementation and it is wrong.
 */

/** How deep a `w:basedOn` chain is followed before the document is treated as hostile. */
export const MAX_STYLE_CHAIN_DEPTH = 64;

export interface ResolvedParagraphProperties {
  readonly indent: OoxmlIndent;
  readonly justification: OoxmlJustification | undefined;
  readonly tabStops: readonly OoxmlTabStop[];
  /**
   * The style ids applied, most distant ancestor first. Empty when the paragraph has no `w:pStyle`.
   * Reported so a caller can explain *why* a paragraph measured where it did, which is what makes
   * the eventual confirmation UI reviewable rather than a black box.
   */
  readonly styleChain: readonly string[];
  /**
   * True when the `w:basedOn` chain was cut short -- either it exceeded `MAX_STYLE_CHAIN_DEPTH` or
   * it referred back to a style already in the chain. Both mean the document is malformed or
   * adversarial; neither is a reason to throw, because the paragraph still has perfectly usable
   * direct formatting. The flag exists so the result is not mistaken for a clean resolution.
   */
  readonly styleChainTruncated: boolean;
  /**
   * The font a run with no `w:rPr` of its own inherits: document defaults, then the style chain.
   * Resolved here rather than at the run, because that is where it actually lives -- see
   * `OoxmlRunFont`'s own comment for the measurement bug that proved it.
   */
  readonly inheritedRunFont: OoxmlRunFont;
}

/**
 * Field-by-field override. A field present on `override` wins; a field absent there keeps the
 * inherited value. `undefined` means "not specified at this level", which is distinct from zero --
 * `w:left="0"` is a real instruction to remove an inherited indent, and conflating the two would
 * make an explicit outdent inherit its parent's indent instead.
 */
function overrideIndent(base: OoxmlIndent, override: OoxmlIndent | undefined): OoxmlIndent {
  if (!override) return base;
  return {
    firstLineTwips: override.firstLineTwips ?? base.firstLineTwips,
    hangingTwips: override.hangingTwips ?? base.hangingTwips,
    leftTwips: override.leftTwips ?? base.leftTwips,
    rightTwips: override.rightTwips ?? base.rightTwips,
  };
}

/** Field-by-field override, for the same reason `overrideIndent` is field-by-field: a style that
 * sets only a size must not erase an inherited face. */
function overrideRunFont(base: OoxmlRunFont, override: OoxmlRunFont | undefined): OoxmlRunFont {
  if (!override) return base;
  return {
    ascii: override.ascii ?? base.ascii,
    halfPoints: override.halfPoints ?? base.halfPoints,
  };
}

/**
 * Tab stops do not simply replace: a level may add stops, and may cancel an inherited one by
 * declaring `w:val="clear"` at that exact position. So stops are merged by position, with `clear`
 * removing rather than adding, and the result kept sorted because every consumer wants "the next
 * stop after X".
 *
 * Positions are compared exactly. Word writes integral twips and so does every exporter this is
 * likely to meet, so a tolerance here would invent ambiguity rather than resolve it.
 */
function overrideTabStops(
  base: readonly OoxmlTabStop[],
  override: readonly OoxmlTabStop[] | undefined,
): readonly OoxmlTabStop[] {
  if (!override || override.length === 0) return base;
  const byPosition = new Map<number, OoxmlTabStop>();
  for (const stop of base) byPosition.set(stop.positionTwips, stop);
  for (const stop of override) {
    if (stop.alignment === 'clear') byPosition.delete(stop.positionTwips);
    else byPosition.set(stop.positionTwips, stop);
  }
  return [...byPosition.values()].sort((a, b) => a.positionTwips - b.positionTwips);
}

/**
 * Walks `w:basedOn` upward from `styleId`, returning the chain **most distant ancestor first** so a
 * caller can apply it in precedence order with a plain loop.
 *
 * Cycles are real: a hand-edited or generated `styles.xml` can contain `A basedOn B` and
 * `B basedOn A`, and following that naively does not terminate. A style already seen ends the walk,
 * as does exceeding `MAX_STYLE_CHAIN_DEPTH`; both report through `truncated` rather than throwing,
 * because a broken style chain is not a reason to refuse the whole document.
 */
export function resolveStyleChain(
  styleId: string | undefined,
  context: OoxmlDocumentContext,
): { readonly chain: readonly string[]; readonly truncated: boolean } {
  if (styleId === undefined) return { chain: [], truncated: false };
  const descending: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = styleId;
  let truncated = false;
  while (current !== undefined) {
    if (seen.has(current)) {
      truncated = true;
      break;
    }
    if (descending.length >= MAX_STYLE_CHAIN_DEPTH) {
      truncated = true;
      break;
    }
    seen.add(current);
    descending.push(current);
    // A `w:pStyle` naming a style that does not exist is normal in the wild (a document edited by
    // software that dropped the definition). The id stays in the chain -- it is still what the
    // paragraph claims to be, which the confirmation UI wants to show -- but contributes no
    // properties, because there are none to contribute.
    current = context.styles.get(current)?.basedOn;
  }
  return { chain: [...descending].reverse(), truncated };
}

export function resolveParagraphProperties(
  paragraph: OoxmlParagraph,
  context: OoxmlDocumentContext,
): ResolvedParagraphProperties {
  const { chain, truncated } = resolveStyleChain(paragraph.properties.styleId, context);

  let indent: OoxmlIndent = {};
  let justification: OoxmlJustification | undefined;
  let tabStops: readonly OoxmlTabStop[] = [];
  let runFont: OoxmlRunFont = {};

  const defaults = context.documentDefaults;
  if (defaults) {
    indent = overrideIndent(indent, defaults.indent);
    justification = defaults.justification ?? justification;
    tabStops = overrideTabStops(tabStops, defaults.tabStops);
    runFont = overrideRunFont(runFont, defaults.runFont);
  }

  for (const styleId of chain) {
    const style = context.styles.get(styleId);
    if (!style) continue;
    indent = overrideIndent(indent, style.indent);
    justification = style.justification ?? justification;
    tabStops = overrideTabStops(tabStops, style.tabStops);
    runFont = overrideRunFont(runFont, style.runFont);
  }

  indent = overrideIndent(indent, paragraph.properties.indent);
  justification = paragraph.properties.justification ?? justification;
  tabStops = overrideTabStops(tabStops, paragraph.properties.tabStops);

  return {
    indent,
    inheritedRunFont: runFont,
    justification,
    styleChain: chain,
    styleChainTruncated: truncated,
    tabStops,
  };
}
