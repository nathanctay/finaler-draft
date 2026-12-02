import { assembleBlocks, type AssemblyResult } from './assembleBlocks.js';
import { classifyParagraphs, type ClassificationResult } from './classify.js';
import { clusterIndents, type IndentClusterAnalysis } from './indentClusters.js';
import { measureLeadingOffset, type LeadingOffsetMeasurement } from './leadingOffset.js';
import { parseOoxml } from './parseOoxml.js';
import { readDocxParts } from './readArchive.js';

/**
 * The whole indentation pipeline, from `.docx` bytes to the positions a document uses.
 *
 * Deliberately returns the per-paragraph measurements alongside the clusters rather than only the
 * summary. The clusters are what a classifier needs; the measurements are what a *person* needs
 * when a document behaves unexpectedly, because each one carries the mechanisms that contributed
 * and why it is or is not exact. A pipeline that returned only its conclusion would be impossible
 * to argue with.
 */
export interface DocxIndentationAnalysis {
  readonly measurements: readonly LeadingOffsetMeasurement[];
  readonly clusters: IndentClusterAnalysis;
  /** Style ids seen on paragraphs, with how many paragraphs used each. */
  readonly styleUsage: ReadonlyMap<string, number>;
  /**
   * True when every paragraph **that has visible text** carries a `w:pStyle`. That is the fast
   * path: such a document can be classified by style name, with geometry as a cross-check rather
   * than as the evidence.
   *
   * **Blank paragraphs are excluded deliberately, and getting this wrong is instructive.** A first
   * version required every paragraph to be styled and reported `false` for the Screenweaver
   * conversion -- a document in which all 39 text-bearing paragraphs are styled and the only
   * unstyled ones are its 23 blank spacers. The signal was technically accurate and practically
   * useless: it answered "is this document perfectly uniform" when the question is "can style names
   * classify its content".
   */
  readonly fullyStyled: boolean;
  /** Text-bearing paragraphs, and how many of them carry a style. */
  readonly textParagraphCount: number;
  readonly styledTextParagraphCount: number;
  /** What each paragraph was decided to be, and on what evidence. */
  readonly classification: ClassificationResult;
  /** The canonical blocks the import would produce. */
  readonly assembly: AssemblyResult;
}

export function analyzeDocxIndentation(archive: Uint8Array): DocxIndentationAnalysis {
  const { context, paragraphs } = parseOoxml(readDocxParts(archive));
  const measurements = paragraphs.map((paragraph) => measureLeadingOffset(paragraph, context));

  const styleUsage = new Map<string, number>();
  let textParagraphCount = 0;
  let styledTextParagraphCount = 0;
  paragraphs.forEach((paragraph, index) => {
    const styleId = paragraph.properties.styleId;
    if (styleId !== undefined) {
      styleUsage.set(styleId, (styleUsage.get(styleId) ?? 0) + 1);
    }
    // Keyed off the measurement's own extracted text, so "blank" means the same thing here as it
    // does to the clusterer rather than being decided twice by two different rules.
    if (measurements[index]?.text === '') return;
    textParagraphCount += 1;
    if (styleId !== undefined) styledTextParagraphCount += 1;
  });

  const clusters = clusterIndents(measurements);
  const styleDisplayNames = new Map<string, string>();
  for (const [styleId, style] of context.styles) {
    if (style.displayName !== undefined) styleDisplayNames.set(styleId, style.displayName);
  }

  const classification = classifyParagraphs(
    measurements,
    clusters,
    paragraphs.map((paragraph) => paragraph.properties.styleId),
    styleDisplayNames,
  );

  return {
    assembly: assembleBlocks(classification.paragraphs),
    classification,
    clusters,
    fullyStyled: textParagraphCount > 0 && styledTextParagraphCount === textParagraphCount,
    measurements,
    styledTextParagraphCount,
    styleUsage,
    textParagraphCount,
  };
}
