import { type ScreenplayElementKind } from '@finaler-draft/screenplay/pageFormat';
import { type IndentClusterAnalysis } from './indentClusters.js';
import { type LeadingOffsetMeasurement } from './leadingOffset.js';
import { classifyStyleName, type StyleVerdict } from './styleNames.js';
import { readTextEvidence, type TextEvidence } from './textEvidence.js';

/**
 * Decides what each paragraph is, from three kinds of evidence: the style it claims, where it sits,
 * and what it says.
 *
 * **The ordering is the design.** Style first, because a styled document carries its author's own
 * answer and nothing should overrule it. Then text evidence, because it is the only thing that can
 * separate the three kinds sharing the left margin. Position last -- not because it is weak, but
 * because it is *relative*: the two FDX converters inspected placed dialogue at 1.0in and 1.403in
 * respectively, so a position means "further right than that one", never "1.0 inches".
 *
 * **Clusters are labelled, then applied.** The alternative -- classifying each paragraph alone --
 * throws away the one structural fact a screenplay reliably has: all its dialogue sits in the same
 * place. Labelling the cluster from the consensus of its members and then applying that label makes
 * a single ambiguous line inherit the certainty of the hundred lines beside it. A paragraph whose
 * own text contradicts its cluster can still override, which is what keeps a scene heading from
 * being called action.
 */

export type ClassificationBasis =
  /** The paragraph's style named an element outright. */
  | 'style'
  /** The paragraph's own text was decisive. */
  | 'text'
  /** The paragraph inherited its cluster's label. */
  | 'cluster'
  /** Position and text together, neither decisive alone. */
  | 'clusterAndText'
  /** Order decided it: a prose line directly after a character cue is dialogue. */
  | 'sequence'
  /** Nothing was decisive; this is the fallback. */
  | 'fallback';

export interface ClassifiedParagraph {
  readonly index: number;
  readonly text: string;
  /** `undefined` for a paragraph that is recognized as not being body content at all. */
  readonly element: ScreenplayElementKind | undefined;
  readonly basis: ClassificationBasis;
  /** 0..1. Deliberately coarse -- see `CONFIDENCE`. */
  readonly confidence: number;
  /** Set when the paragraph is recognized but excluded: a title-page line, a header, a blank. */
  readonly excluded: 'blank' | 'nonBody' | 'tableCell' | undefined;
  readonly styleVerdict: StyleVerdict;
  readonly evidence: TextEvidence;
}

export interface ClassificationResult {
  readonly paragraphs: readonly ClassifiedParagraph[];
  /** What each cluster rank was decided to be, for showing a writer. */
  readonly clusterLabels: ReadonlyMap<number, ScreenplayElementKind>;
  /** Style names encountered that this importer does not recognize, with counts. */
  readonly unknownStyles: ReadonlyMap<string, number>;
  /** True when the style fast path carried the document. */
  readonly usedStyleFastPath: boolean;
}

/**
 * Coarse on purpose. These are the three states a caller actually acts on -- accept, review,
 * ask -- and inventing a continuous score would imply a precision this inference does not have.
 */
const CONFIDENCE = {
  /** A style said so, or text evidence is unambiguous (a parenthetical, a slugline). */
  certain: 1,
  /** Position and text agree. */
  likely: 0.7,
  /** Position alone, or a fallback. */
  unsure: 0.4,
} as const;

/**
 * Picks the element kind for one cluster from its members' text.
 *
 * Counts rather than ranks. A document might use two positions or five, and the two converters
 * disagreed about absolute placement, so "the third cluster is parentheticals" is an assumption
 * waiting to be wrong. What does hold across every sample: a cluster of parentheticals is mostly
 * bracketed lines, a cluster of cues is mostly short capitalised lines, and a cluster of dialogue is
 * mostly prose.
 */
function labelCluster(members: readonly TextEvidence[]): ScreenplayElementKind | undefined {
  if (members.length === 0) return undefined;
  let parenthetical = 0;
  let cue = 0;
  let prose = 0;
  for (const evidence of members) {
    if (evidence.parenthetical) parenthetical += 1;
    else if (evidence.characterCue) cue += 1;
    else if (evidence.prose) prose += 1;
  }
  const total = members.length;
  // A clear majority of one shape names the cluster. The thresholds are low because a cluster is
  // allowed to contain stragglers -- a cue cluster holding one `(CONT'D)`-only line, say -- and the
  // per-paragraph override below catches those individually.
  if (parenthetical / total > 0.5) return 'parenthetical';
  if (cue / total > 0.5) return 'character';
  if (prose / total > 0.5) return 'dialogue';
  return undefined;
}

/**
 * The left-margin cluster holds three kinds that no measurement can separate, so its members are
 * decided individually from their own text.
 *
 * Order matters: a slugline is checked before the capitals test, because `INT. KITCHEN - DAY` is
 * both. A shot is capitals without being a cue or a slugline -- `CLOSE ON THE ARRIVAL CLOCK` in the
 * real conversion. Anything else at the margin is action, which is also the right place to land when
 * unsure: action is the most common element and the least damaging default.
 */
function classifyAtLeftMargin(evidence: TextEvidence): {
  readonly element: ScreenplayElementKind;
  readonly confidence: number;
  readonly basis: ClassificationBasis;
} {
  if (evidence.sceneHeading) {
    return { basis: 'text', confidence: CONFIDENCE.certain, element: 'scene_heading' };
  }
  if (evidence.transition) {
    return { basis: 'text', confidence: CONFIDENCE.likely, element: 'transition' };
  }
  if (evidence.parenthetical) {
    return { basis: 'text', confidence: CONFIDENCE.likely, element: 'parenthetical' };
  }
  if (evidence.shot) {
    // An opening phrase that only ever opens a shot. Checked before the capitals test because the
    // converter that loses a shot's style also loses its capitalisation -- see `looksLikeShot`.
    return { basis: 'text', confidence: CONFIDENCE.likely, element: 'shot' };
  }
  if (evidence.allCaps && !evidence.prose) {
    // Capitals at the margin, not a slugline and not a transition: a shot. A character cue would
    // normally be indented, and one that is not is indistinguishable from a shot by any evidence
    // available at this point.
    return { basis: 'text', confidence: CONFIDENCE.unsure, element: 'shot' };
  }
  return { basis: 'fallback', confidence: CONFIDENCE.likely, element: 'action' };
}

/**
 * Reconsiders paragraphs that position and text could not separate, using what came before them.
 *
 * **One real document needs this and no other evidence can serve it.** In the tab-indented sample,
 * the writer tabbed character cues and parentheticals but left *dialogue at the left margin*, where
 * it is geometrically identical to action and textually identical too -- both are prose. Position
 * cannot distinguish them, text cannot distinguish them, and 31 of the document's lines were
 * therefore being called action.
 *
 * What does distinguish them is order: **dialogue follows a cue.** Nothing else in a screenplay
 * does. So a prose paragraph that fell through to `action` immediately after a character cue -- or
 * after a parenthetical that itself followed a cue -- is dialogue.
 *
 * Deliberately narrow. It only revisits paragraphs whose basis was `fallback`, so a paragraph that
 * was classified on real evidence is never second-guessed, and it only fires directly after a cue,
 * where action essentially never appears in screenplay formatting. Blank paragraphs are stepped
 * over rather than breaking the chain, because converters litter them between every element -- the
 * tab sample has 58.
 */
function applySequence(paragraphs: readonly ClassifiedParagraph[]): ClassifiedParagraph[] {
  const resolved = [...paragraphs];
  let previousMeaningful: ScreenplayElementKind | undefined;
  let cueSeenBeforeParenthetical = false;

  for (let index = 0; index < resolved.length; index += 1) {
    const paragraph = resolved[index]!;
    if (paragraph.excluded === 'blank') continue;
    if (paragraph.excluded !== undefined) {
      previousMeaningful = undefined;
      cueSeenBeforeParenthetical = false;
      continue;
    }

    const followsCue =
      previousMeaningful === 'character' ||
      (previousMeaningful === 'parenthetical' && cueSeenBeforeParenthetical);

    if (followsCue && paragraph.basis === 'fallback' && paragraph.element === 'action') {
      resolved[index] = {
        ...paragraph,
        basis: 'sequence',
        // Position agreed with nothing and text agreed with nothing; order alone decided it, so
        // this is `likely`, not `certain`.
        confidence: CONFIDENCE.likely,
        element: 'dialogue',
      };
    }

    const settled = resolved[index]!.element;
    if (settled === 'parenthetical') {
      cueSeenBeforeParenthetical = previousMeaningful === 'character';
    } else {
      cueSeenBeforeParenthetical = false;
    }
    previousMeaningful = settled;
  }

  return resolved;
}

export function classifyParagraphs(
  measurements: readonly LeadingOffsetMeasurement[],
  clusters: IndentClusterAnalysis,
  styleIds: readonly (string | undefined)[],
  styleDisplayNames?: ReadonlyMap<string, string>,
): ClassificationResult {
  const evidence = measurements.map((measurement) => readTextEvidence(measurement.text));
  const verdicts = styleIds.map((styleId) =>
    classifyStyleName(styleId, styleId === undefined ? undefined : styleDisplayNames?.get(styleId)),
  );

  const unknownStyles = new Map<string, number>();
  for (const verdict of verdicts) {
    if (verdict.kind === 'unknown') {
      unknownStyles.set(verdict.name, (unknownStyles.get(verdict.name) ?? 0) + 1);
    }
  }

  // Which cluster each positional paragraph belongs to. Recomputed here from the cluster spans
  // rather than threaded through, so this function depends only on the analysis it was handed.
  const clusterOf = (measurement: LeadingOffsetMeasurement): number | undefined => {
    if (measurement.text === '' || measurement.tableNesting > 0) return undefined;
    if (measurement.exactness === 'notPositional') return undefined;
    const found = clusters.clusters.find(
      (cluster) =>
        measurement.offsetTwips >= cluster.minTwips && measurement.offsetTwips <= cluster.maxTwips,
    );
    return found?.rank;
  };

  const membersByCluster = new Map<number, TextEvidence[]>();
  measurements.forEach((measurement, index) => {
    const rank = clusterOf(measurement);
    if (rank === undefined) return;
    const list = membersByCluster.get(rank);
    if (list) list.push(evidence[index]!);
    else membersByCluster.set(rank, [evidence[index]!]);
  });

  const clusterLabels = new Map<number, ScreenplayElementKind>();
  for (const [rank, members] of membersByCluster) {
    // The leftmost cluster is never labelled wholesale: it holds scene headings, action and shots
    // together, and labelling it would force one of the three onto all of them.
    const cluster = clusters.clusters.find((candidate) => candidate.rank === rank);
    if (cluster && Math.abs(cluster.representativeTwips) <= LEFT_MARGIN_TOLERANCE_TWIPS) continue;
    const label = labelCluster(members);
    if (label) clusterLabels.set(rank, label);
  }

  const usedStyleFastPath =
    verdicts.filter((verdict) => verdict.kind === 'element').length >
    verdicts.filter((verdict) => verdict.kind === 'unknown' || verdict.kind === 'uninformative')
      .length;

  const paragraphs = measurements.map((measurement, index): ClassifiedParagraph => {
    const own = evidence[index]!;
    const verdict = verdicts[index]!;
    const base = { evidence: own, index, styleVerdict: verdict, text: measurement.text };

    if (measurement.text === '') {
      return {
        ...base,
        basis: 'fallback',
        confidence: CONFIDENCE.certain,
        element: undefined,
        excluded: 'blank',
      };
    }
    if (verdict.kind === 'nonBody') {
      return {
        ...base,
        basis: 'style',
        confidence: CONFIDENCE.certain,
        element: undefined,
        excluded: 'nonBody',
      };
    }
    if (verdict.kind === 'element') {
      return {
        ...base,
        basis: 'style',
        confidence: CONFIDENCE.certain,
        element: verdict.element,
        /*
         * **Being in a table cell is orthogonal to how the element was decided**, and an earlier
         * revision got this wrong in a way that mattered. The style fast path returned
         * `excluded: undefined` unconditionally, so in a *styled* document -- the only kind where
         * dual dialogue is reliably detectable -- table cells were never marked. The flattening
         * count came out as zero for a file with twelve of them, which is precisely the silent loss
         * the count exists to prevent.
         */
        excluded: measurement.tableNesting > 0 ? 'tableCell' : undefined,
      };
    }
    if (measurement.tableNesting > 0) {
      // Dual dialogue, in every real sample. Its content is classifiable but its position is not
      // comparable, so it is marked rather than guessed at from geometry it does not share.
      const fromText = own.parenthetical
        ? 'parenthetical'
        : own.characterCue
          ? 'character'
          : own.prose
            ? 'dialogue'
            : undefined;
      return {
        ...base,
        basis: 'text',
        confidence: fromText ? CONFIDENCE.likely : CONFIDENCE.unsure,
        element: fromText,
        excluded: 'tableCell',
      };
    }

    // A right-aligned paragraph is a transition if it reads like one. Alignment alone is not
    // enough: a centred title-page line is also non-positional.
    if (measurement.exactness === 'notPositional') {
      if (own.transition) {
        return {
          ...base,
          basis: 'text',
          confidence: CONFIDENCE.certain,
          element: 'transition',
          excluded: undefined,
        };
      }
      if (measurement.alignment === 'right') {
        return {
          ...base,
          basis: 'cluster',
          confidence: CONFIDENCE.likely,
          element: 'transition',
          excluded: undefined,
        };
      }
      return {
        ...base,
        basis: 'fallback',
        confidence: CONFIDENCE.unsure,
        element: undefined,
        excluded: 'nonBody',
      };
    }

    const rank = clusterOf(measurement);
    const cluster = clusters.clusters.find((candidate) => candidate.rank === rank);
    const atLeftMargin =
      cluster !== undefined && Math.abs(cluster.representativeTwips) <= LEFT_MARGIN_TOLERANCE_TWIPS;

    if (atLeftMargin) {
      return { ...base, ...classifyAtLeftMargin(own), excluded: undefined };
    }

    // Indented. Text evidence overrides the cluster label where it is unambiguous, because a
    // bracketed line is a parenthetical wherever it sits.
    if (own.parenthetical) {
      return {
        ...base,
        basis: 'text',
        confidence: CONFIDENCE.certain,
        element: 'parenthetical',
        excluded: undefined,
      };
    }
    if (own.transition) {
      return {
        ...base,
        basis: 'text',
        confidence: CONFIDENCE.likely,
        element: 'transition',
        excluded: undefined,
      };
    }

    const label = rank === undefined ? undefined : clusterLabels.get(rank);
    if (label) {
      // Agreement between the cluster and the paragraph's own shape is what `likely` means; a
      // paragraph that disagrees with its cluster keeps the label but says it is unsure.
      const agrees =
        (label === 'character' && own.characterCue) ||
        (label === 'dialogue' && own.prose) ||
        (label === 'parenthetical' && own.parenthetical);
      return {
        ...base,
        basis: agrees ? 'clusterAndText' : 'cluster',
        confidence: agrees ? CONFIDENCE.likely : CONFIDENCE.unsure,
        element: label,
        excluded: undefined,
      };
    }

    // An indented cluster nothing could name. Its own shape is the last evidence available.
    if (own.characterCue) {
      return {
        ...base,
        basis: 'text',
        confidence: CONFIDENCE.unsure,
        element: 'character',
        excluded: undefined,
      };
    }
    return {
      ...base,
      basis: 'fallback',
      confidence: CONFIDENCE.unsure,
      element: 'dialogue',
      excluded: undefined,
    };
  });

  return {
    clusterLabels,
    paragraphs: applySequence(paragraphs),
    unknownStyles,
    usedStyleFastPath,
  };
}

/**
 * How far from zero a cluster's centre may sit and still count as "at the left margin".
 *
 * Matches `CLUSTER_TOLERANCE_TWIPS`'s own reasoning: a writer's margin is never exactly zero, and
 * the nearest meaningful position in any real sample was 0.8in away.
 */
export const LEFT_MARGIN_TOLERANCE_TWIPS = 360;
