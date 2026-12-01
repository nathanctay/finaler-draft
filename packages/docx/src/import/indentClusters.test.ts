import { describe, expect, it } from 'vitest';
import { CLUSTER_TOLERANCE_TWIPS, clusterIndents, MAX_USABLE_CLUSTERS } from './indentClusters.js';
import { type LeadingOffsetMeasurement } from './leadingOffset.js';

/**
 * The clusterer's contract is that a document's few real horizontal positions survive a writer's
 * imprecision, and that positions a writer genuinely distinguished stay distinct. Both directions
 * matter: over-merging destroys the structure, under-merging turns one position into several and
 * makes the confirmation step unusable.
 */

function at(
  offsetTwips: number,
  text = 'line',
  overrides: Partial<LeadingOffsetMeasurement> = {},
): LeadingOffsetMeasurement {
  return {
    alignment: 'left',
    caveats: [],
    exactness: 'exact',
    mechanisms: [],
    offsetTwips,
    tableNesting: 0,
    text,
    ...overrides,
  };
}

/** Offsets from the text margin for a conventional screenplay, per ELEMENT_INDENTS. */
const SCENE_AND_ACTION = 0;
const DIALOGUE = 1440;
const PARENTHETICAL = 2304;
const CHARACTER = 3168;

describe('clusterIndents', () => {
  it('finds the four conventional screenplay positions', () => {
    const analysis = clusterIndents([
      at(SCENE_AND_ACTION, 'INT. KITCHEN - DAY'),
      at(SCENE_AND_ACTION, 'She opens the door.'),
      at(CHARACTER, 'JOHN'),
      at(DIALOGUE, 'I never said that.'),
      at(PARENTHETICAL, '(quietly)'),
    ]);
    expect(analysis.clusters.map((cluster) => cluster.representativeTwips)).toEqual([
      SCENE_AND_ACTION,
      DIALOGUE,
      PARENTHETICAL,
      CHARACTER,
    ]);
    expect(analysis.geometryUsable).toBe(true);
  });

  it('ranks clusters left to right regardless of input order', () => {
    const analysis = clusterIndents([at(CHARACTER), at(SCENE_AND_ACTION), at(DIALOGUE)]);
    expect(analysis.clusters.map((cluster) => cluster.rank)).toEqual([0, 1, 2]);
    expect(analysis.clusters[0]!.representativeTwips).toBe(SCENE_AND_ACTION);
    expect(analysis.clusters[2]!.representativeTwips).toBe(CHARACTER);
  });

  it('merges a writer who was imprecise about the same position', () => {
    // The "slightly different amount" case: eyeballed margins that mean one position.
    const analysis = clusterIndents([at(1440), at(1480), at(1400), at(1455)]);
    expect(analysis.clusters).toHaveLength(1);
    expect(analysis.clusters[0]!.paragraphCount).toBe(4);
  });

  it('keeps adjacent positions on the half-inch tab grid distinct', () => {
    // The constraint that sets the tolerance: a tab-indented screenplay lands on 720-twip steps,
    // and merging those would collapse dialogue into character.
    const analysis = clusterIndents([at(0), at(720), at(1440), at(2160), at(2880)]);
    expect(analysis.clusters).toHaveLength(5);
  });

  it('merges at exactly the tolerance and splits just beyond it', () => {
    expect(clusterIndents([at(0), at(CLUSTER_TOLERANCE_TWIPS)]).clusters).toHaveLength(1);
    expect(clusterIndents([at(0), at(CLUSTER_TOLERANCE_TWIPS + 1)]).clusters).toHaveLength(2);
  });

  it('takes the median, so one stray outlier does not move the position', () => {
    const analysis = clusterIndents([at(1440), at(1440), at(1440), at(1560)]);
    expect(analysis.clusters[0]!.representativeTwips).toBe(1440);
  });

  it('reports the span of a cluster, not only its centre', () => {
    const analysis = clusterIndents([at(1400), at(1440), at(1500)]);
    expect(analysis.clusters[0]!.minTwips).toBe(1400);
    expect(analysis.clusters[0]!.maxTwips).toBe(1500);
  });

  it('excludes blank paragraphs rather than piling them into the leftmost position', () => {
    // Screenplay formatting is full of blank spacer lines; counting them would distort every share.
    const analysis = clusterIndents([
      at(0, 'INT. KITCHEN - DAY'),
      at(0, ''),
      at(DIALOGUE, 'Hello.'),
    ]);
    expect(analysis.emptyParagraphCount).toBe(1);
    expect(analysis.positionalParagraphCount).toBe(2);
    expect(analysis.clusters[0]!.paragraphCount).toBe(1);
  });

  it('excludes centred and right-aligned paragraphs, whose left offset is not a position', () => {
    const analysis = clusterIndents([
      at(0, 'Action.'),
      at(0, 'CUT TO:', { alignment: 'right', exactness: 'notPositional' }),
      at(0, 'THE END', { alignment: 'center', exactness: 'notPositional' }),
    ]);
    expect(analysis.nonPositionalParagraphCount).toBe(2);
    expect(analysis.positionalParagraphCount).toBe(1);
  });

  it('computes shares over positional paragraphs only', () => {
    const analysis = clusterIndents([at(0), at(0), at(0), at(DIALOGUE), at(0, '')]);
    expect(analysis.clusters[0]!.share).toBe(0.75);
    expect(analysis.clusters[1]!.share).toBe(0.25);
  });

  it('keeps a few samples so a writer can see what lives at a position', () => {
    const analysis = clusterIndents([at(0, 'one'), at(0, 'two'), at(0, 'three'), at(0, 'four')]);
    expect(analysis.clusters[0]!.samples).toEqual(['one', 'two', 'three']);
  });

  it('marks a cluster that contains an approximate measurement', () => {
    const analysis = clusterIndents([
      at(1440),
      at(1450, 'line', { caveats: ['estimated'], exactness: 'approximate' }),
    ]);
    expect(analysis.clusters[0]!.containsApproximate).toBe(true);
    expect(analysis.notes.join(' ')).toMatch(/approximate/i);
  });

  it('declares geometry unusable when every paragraph sits at one position', () => {
    // A document typed with no indentation at all: structure must come from the text instead.
    const analysis = clusterIndents([at(0, 'a'), at(0, 'b'), at(0, 'c')]);
    expect(analysis.geometryUsable).toBe(false);
    expect(analysis.notes.join(' ')).toMatch(/no structural information/i);
  });

  it('declares geometry unusable when there are too many distinct positions', () => {
    const measurements = Array.from({ length: MAX_USABLE_CLUSTERS + 1 }, (_unused, index) =>
      at(index * (CLUSTER_TOLERANCE_TWIPS + 10)),
    );
    const analysis = clusterIndents(measurements);
    expect(analysis.clusters.length).toBeGreaterThan(MAX_USABLE_CLUSTERS);
    expect(analysis.geometryUsable).toBe(false);
    expect(analysis.notes.join(' ')).toMatch(/consistent grid/i);
  });

  it('excludes table-cell paragraphs, whose indent has a different origin', () => {
    /*
     * The failure this prevents, observed on a real FDX-to-DOCX conversion: dual dialogue is a
     * two-column table, and the character cue inside those cells carries a direct indent against a
     * style that says something else. Clustered with the body, the same `Character` style measured
     * at two unrelated positions and one element kind split across two clusters.
     */
    const analysis = clusterIndents([
      at(0, 'INT. STATION - NIGHT'),
      at(CHARACTER, 'ADA'),
      at(1296, 'ADA', { tableNesting: 1 }),
      at(0, 'You made it.', { tableNesting: 1 }),
    ]);
    expect(analysis.tableParagraphCount).toBe(2);
    expect(analysis.positionalParagraphCount).toBe(2);
    expect(analysis.clusters.map((cluster) => cluster.representativeTwips)).toEqual([0, CHARACTER]);
  });

  it('handles an empty document without throwing', () => {
    const analysis = clusterIndents([]);
    expect(analysis.clusters).toEqual([]);
    expect(analysis.geometryUsable).toBe(false);
  });

  it('handles a document of only blank paragraphs', () => {
    const analysis = clusterIndents([at(0, ''), at(0, '')]);
    expect(analysis.positionalParagraphCount).toBe(0);
    expect(analysis.geometryUsable).toBe(false);
  });

  it('clusters negative offsets, which a hanging indent produces', () => {
    const analysis = clusterIndents([at(-180, 'Outdented.'), at(0, 'At the margin.')]);
    expect(analysis.clusters).toHaveLength(1);
    expect(analysis.clusters[0]!.minTwips).toBe(-180);
  });
});
