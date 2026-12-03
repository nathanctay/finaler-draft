import { describe, expect, it } from 'vitest';
import { screenplayToDocx } from '../index.js';
import {
  actionBlock,
  characterBlock,
  dialogueBlock,
  dualDialogueBlock,
  parentheticalBlock,
  sceneHeadingBlock,
  screenplayWith,
  shotBlock,
  titlePageWith,
  transitionBlock,
} from '../testFixtures.js';
import { analyzeDocxIndentation } from './analyze.js';

/**
 * `analyzeDocxIndentation` is the import feature's only entry point, and these tests exercise it
 * by **round-tripping this package's own export**: `screenplayToDocx` produces real `.docx` bytes,
 * and the importer reads them back.
 *
 * That choice is deliberate on two counts. It covers the composition itself -- the place wiring
 * mistakes live, since every argument this function threads between the five stages is positional
 * and several have the same type -- and it pins a workflow a user will actually perform: export a
 * screenplay, open it in Word, import it again. Before this file existed the entry point had 0%
 * coverage and had only ever been exercised by throwaway scripts, which is to say it was verified
 * by nothing that survives.
 *
 * These complement rather than replace the per-stage suites. The real documents remain the harder
 * test, because our own export is the one input guaranteed to carry style names the importer knows.
 */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function roundTrip(blocks: Parameters<typeof screenplayWith>[0], overrides = {}) {
  return analyzeDocxIndentation(screenplayToDocx(screenplayWith(blocks, overrides)));
}

describe('analyzeDocxIndentation', () => {
  it('reads back every element kind this package can export', () => {
    const blocks = [
      sceneHeadingBlock(ID(1), 'INT. KITCHEN - DAY'),
      actionBlock(ID(2), 'She opens the door.'),
      characterBlock(ID(3), 'ADA'),
      parentheticalBlock(ID(4), '(quietly)'),
      dialogueBlock(ID(5), 'I never said that.'),
      shotBlock(ID(6), 'CLOSE ON the clock'),
      transitionBlock(ID(7), 'CUT TO:'),
    ];
    const { assembly } = roundTrip(blocks);

    // Type and text both, in order: asserting only the types would pass if the texts were shuffled.
    expect(assembly.blocks.map((block) => [block.type, block.text])).toEqual([
      ['scene_heading', 'INT. KITCHEN - DAY'],
      ['action', 'She opens the door.'],
      ['character', 'ADA'],
      ['parenthetical', '(quietly)'],
      ['dialogue', 'I never said that.'],
      ['shot', 'CLOSE ON the clock'],
      ['transition', 'CUT TO:'],
    ]);
  });

  it('decides on style names, not geometry, for a document this package wrote', () => {
    // The export writes a `w:pStyle` on every body paragraph, so the fast path should own all of
    // them. If this ever reports `position`, the export stopped emitting styles the importer knows.
    const { classification, fullyStyled } = roundTrip([
      actionBlock(ID(1), 'She waits.'),
      dialogueBlock(ID(2), 'Not for long.'),
    ]);
    expect(fullyStyled).toBe(true);
    expect(classification.paragraphs.map((p) => p.basis)).toEqual(['style', 'style']);
  });

  it('preserves a scene number through the round trip', () => {
    const { assembly } = roundTrip([sceneHeadingBlock(ID(1), 'INT. KITCHEN - DAY', '12A')]);
    expect(assembly.blocks[0]).toMatchObject({
      sceneNumber: '12A',
      text: 'INT. KITCHEN - DAY',
      type: 'scene_heading',
    });
  });

  it('reports title-page lines separately from the body', () => {
    const { assembly } = roundTrip([actionBlock(ID(1), 'She waits.')], {
      titlePages: [titlePageWith({ title: 'A TEST SCRIPT', authors: ['A Test Author'] })],
    });
    expect(assembly.nonBodyLines).toContain('A TEST SCRIPT');
    expect(assembly.nonBodyLines).toContain('A Test Author');
    // The point of reporting rather than assembling: title-page text must not become a body block.
    expect(assembly.blocks.map((block) => block.text)).toEqual(['She waits.']);
  });

  it('flattens an exported dual dialogue into sequential blocks and counts it', () => {
    // This package exports `dual_dialogue` as a two-column table, so the round trip exercises the
    // flattening path against a table we generated rather than only against a converter's.
    const { assembly } = roundTrip([
      sceneHeadingBlock(ID(1), 'INT. KITCHEN - DAY'),
      dualDialogueBlock(ID(2)),
    ]);
    expect(assembly.blocks.map((block) => [block.type, block.text])).toEqual([
      ['scene_heading', 'INT. KITCHEN - DAY'],
      ['character', 'ADA'],
      ['dialogue', 'You made it.'],
      ['character', 'MILES'],
      ['parenthetical', '(breathless)'],
      ['dialogue', 'The train was late.'],
    ]);
    // Five cell paragraphs: the loss is reported, not discovered.
    expect(assembly.flattenedDualDialogueParagraphs).toBe(5);
  });

  it('counts text-bearing paragraphs and the styles they use', () => {
    const { styleUsage, textParagraphCount, styledTextParagraphCount } = roundTrip([
      actionBlock(ID(1), 'She waits.'),
      actionBlock(ID(2), 'He does not.'),
      dialogueBlock(ID(3), 'Fine.'),
    ]);
    expect(textParagraphCount).toBe(3);
    expect(styledTextParagraphCount).toBe(3);
    expect(styleUsage.get('Action')).toBe(2);
    expect(styleUsage.get('Dialogue')).toBe(1);
  });

  it('measures one offset per paragraph and clusters the indented ones', () => {
    const { measurements, clusters } = roundTrip([
      actionBlock(ID(1), 'She waits.'),
      characterBlock(ID(2), 'ADA'),
      dialogueBlock(ID(3), 'Fine.'),
    ]);
    expect(measurements).toHaveLength(3);
    // Action sits at the text margin while the cue and the speech are indented, so the geometry
    // has to separate them even though the style path is what actually decides.
    const offsets = measurements.map((m) => m.offsetTwips);
    expect(offsets[0]).toBe(0);
    expect(offsets[1]).toBeGreaterThan(offsets[2]!);
    expect(offsets[2]).toBeGreaterThan(0);
    expect(clusters.clusters.length).toBeGreaterThan(0);
  });
});
