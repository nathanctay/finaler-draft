import { TWIPS_PER_INCH } from './ooxmlModel.js';
import { type LeadingOffsetMeasurement } from './leadingOffset.js';

/**
 * Groups measured paragraph offsets into the handful of horizontal positions a document actually
 * uses, so classification can decide **once per position** instead of once per paragraph.
 *
 * **Why clustering is the whole trick.** A feature-length screenplay is thousands of paragraphs but
 * only a few horizontal positions -- the specification places elements at four distinct left
 * offsets from the text margin (0 for scene headings, action and shots; 1.0in for dialogue; 1.6in
 * for parentheticals; 2.2in for characters) with transitions right-aligned. So the inference problem
 * is not "classify 3,000 paragraphs", it is "name 4 positions", and 4 is few enough to show a writer
 * and ask. That is what makes a confirmation step tolerable rather than an interrogation.
 *
 * **Why ranks, never absolute values.** A writer who indents dialogue to 0.9in, or who tabs to the
 * 0.5in grid, has written a perfectly ordinary screenplay that matches no absolute constant. Worse,
 * matching against *this project's own* export values would fail on this project's own documents:
 * `characterIndentIn` is a per-document setting, so Finaler itself emits different character
 * indents for different screenplays. Clusters are therefore reported in left-to-right order and
 * identified by rank, and the caller maps rank plus text evidence onto element kinds.
 *
 * **What clustering cannot do, stated here so no caller assumes otherwise.** Scene headings, action
 * and shots all sit at offset zero -- in the specification, in this project's export, and in every
 * conventional screenplay. They are one cluster and geometry can never separate them. Content
 * signals (an `INT.`/`EXT.` prefix, all-caps, a `TO:` suffix) are not a refinement on top of
 * geometry; for that cluster they are the only evidence there is.
 */

/**
 * How far apart two offsets may be and still be the same position.
 *
 * Chosen against the two spacings that actually occur, not picked for roundness. The tightest
 * meaningful separation in real documents is the 0.5in (720 twip) tab grid, which a tab-indented
 * screenplay lands on; merging across that would collapse genuinely different positions. The widest
 * jitter is a writer eyeballing a margin, which stays well inside a quarter inch. 360 twips sits
 * between the two with room on both sides.
 */
export const CLUSTER_TOLERANCE_TWIPS = 360;

/**
 * Above this many distinct positions, the document is not using a small set of indents and
 * rank-based inference has nothing to work with -- a file where every paragraph was hand-spaced to a
 * slightly different width, for instance. Reported rather than crashed, so the caller can fall back
 * to text evidence alone instead of trusting geometry it should not trust.
 */
export const MAX_USABLE_CLUSTERS = 12;

export interface IndentCluster {
  /** 0 is leftmost. */
  readonly rank: number;
  /**
   * The cluster's position, taken as the **median** of its members rather than the mean: one
   * paragraph with a stray extra space should not drag the whole position rightward.
   */
  readonly representativeTwips: number;
  readonly representativeInches: number;
  readonly paragraphCount: number;
  /** Share of all positional paragraphs, 0..1. Rounded to three places. */
  readonly share: number;
  readonly minTwips: number;
  readonly maxTwips: number;
  /** A few member texts, for showing a writer what lives at this position. */
  readonly samples: readonly string[];
  /** True when any member's measurement was `approximate`. */
  readonly containsApproximate: boolean;
}

export interface IndentClusterAnalysis {
  readonly clusters: readonly IndentCluster[];
  /** Paragraphs whose offset describes a position (left-aligned, non-empty). */
  readonly positionalParagraphCount: number;
  /** Centred or right-aligned paragraphs, excluded from clustering by construction. */
  readonly nonPositionalParagraphCount: number;
  /** Paragraphs with no visible text, excluded -- a blank line has no position to measure. */
  readonly emptyParagraphCount: number;
  /**
   * Paragraphs inside a table cell, excluded. Their indent is measured from the cell's content
   * edge, so it is not on the same scale as a body paragraph's -- clustering them together makes one
   * element kind appear at two positions. See `OoxmlParagraph.tableNesting` for the real document
   * that demonstrated it.
   */
  readonly tableParagraphCount: number;
  /**
   * False when geometry should not be trusted as primary evidence: too many distinct positions, or
   * too few to distinguish anything. The caller should lean on text evidence instead.
   */
  readonly geometryUsable: boolean;
  readonly notes: readonly string[];
}

/** How many sample texts to keep per cluster. */
const SAMPLES_PER_CLUSTER = 3;

function median(sortedValues: readonly number[]): number {
  if (sortedValues.length === 0) return 0;
  const middle = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) return sortedValues[middle]!;
  return Math.round((sortedValues[middle - 1]! + sortedValues[middle]!) / 2);
}

export function clusterIndents(
  measurements: readonly LeadingOffsetMeasurement[],
): IndentClusterAnalysis {
  const notes: string[] = [];
  const positional: LeadingOffsetMeasurement[] = [];
  let nonPositionalParagraphCount = 0;
  let emptyParagraphCount = 0;
  let tableParagraphCount = 0;

  for (const measurement of measurements) {
    // A blank paragraph is a spacer, and screenplay formatting is full of them. Including them
    // would pile every blank line into the leftmost cluster and distort every share.
    if (measurement.text === '') {
      emptyParagraphCount += 1;
      continue;
    }
    // A cell paragraph's offset has a different origin and belongs to a different structure
    // (dual dialogue, in every real case seen so far). Counted, never clustered.
    if (measurement.tableNesting > 0) {
      tableParagraphCount += 1;
      continue;
    }
    if (measurement.exactness === 'notPositional') {
      nonPositionalParagraphCount += 1;
      continue;
    }
    positional.push(measurement);
  }

  if (positional.length === 0) {
    return {
      clusters: [],
      emptyParagraphCount,
      geometryUsable: false,
      nonPositionalParagraphCount,
      notes: ['No paragraph had a measurable left position.'],
      positionalParagraphCount: 0,
      tableParagraphCount,
    };
  }

  /*
   * Single-pass gap clustering over sorted offsets: walk left to right and start a new cluster
   * wherever the step from the previous offset exceeds the tolerance.
   *
   * Chosen over k-means deliberately. k-means needs k, and k is exactly what is unknown here -- a
   * document might use two positions or five, and guessing k wrong invents or destroys a position.
   * Gap clustering derives the count from the data, is deterministic (no seeding, so no run-to-run
   * variation in a confirmation UI), and is O(n log n) on the sort alone.
   */
  const sorted = [...positional].sort((a, b) => a.offsetTwips - b.offsetTwips);
  const groups: LeadingOffsetMeasurement[][] = [[sorted[0]!]];
  for (let index = 1; index < sorted.length; index += 1) {
    const current = sorted[index]!;
    const previous = sorted[index - 1]!;
    if (current.offsetTwips - previous.offsetTwips > CLUSTER_TOLERANCE_TWIPS)
      groups.push([current]);
    else groups[groups.length - 1]!.push(current);
  }

  const clusters: IndentCluster[] = groups.map((members, rank) => {
    const offsets = members.map((member) => member.offsetTwips);
    const sortedOffsets = [...offsets].sort((a, b) => a - b);
    const representativeTwips = median(sortedOffsets);
    return {
      containsApproximate: members.some((member) => member.exactness === 'approximate'),
      maxTwips: sortedOffsets[sortedOffsets.length - 1]!,
      minTwips: sortedOffsets[0]!,
      paragraphCount: members.length,
      rank,
      representativeInches: Math.round((representativeTwips / TWIPS_PER_INCH) * 1000) / 1000,
      representativeTwips,
      samples: members.slice(0, SAMPLES_PER_CLUSTER).map((member) => member.text),
      share: Math.round((members.length / positional.length) * 1000) / 1000,
    };
  });

  let geometryUsable = true;
  if (clusters.length > MAX_USABLE_CLUSTERS) {
    geometryUsable = false;
    notes.push(
      `${clusters.length} distinct positions found, above the ${MAX_USABLE_CLUSTERS} this inference can use; the document is probably not indented on a consistent grid.`,
    );
  }
  if (clusters.length === 1) {
    geometryUsable = false;
    notes.push(
      'Every paragraph sits at one position, so indentation carries no structural information; classification must rely on the text itself.',
    );
  }
  if (clusters.some((cluster) => cluster.containsApproximate)) {
    notes.push(
      'At least one position was measured approximately (spaces in a proportional face, or an assumed tab stop).',
    );
  }

  return {
    clusters,
    emptyParagraphCount,
    geometryUsable,
    nonPositionalParagraphCount,
    notes,
    positionalParagraphCount: positional.length,
    tableParagraphCount,
  };
}
