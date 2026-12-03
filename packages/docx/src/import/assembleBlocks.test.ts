import { screenplayBlockSchema } from '@finaler-draft/screenplay';
import { describe, expect, it } from 'vitest';
import { assembleBlocks, splitSceneNumber } from './assembleBlocks.js';
import { type ClassifiedParagraph } from './classify.js';

/**
 * The assembler's output is the thing that eventually has to satisfy
 * `@finaler-draft/screenplay`'s own schema, so these tests validate against that schema rather than
 * against a local idea of the shape -- a block that merely looks right and fails validation at the
 * API boundary would be a defect discovered at the worst possible moment.
 */

let counter = 0;
const newId = () => `00000000-0000-4000-8000-${String(counter++).padStart(12, '0')}`;

function paragraph(overrides: Partial<ClassifiedParagraph>): ClassifiedParagraph {
  return {
    basis: 'text',
    confidence: 1,
    element: 'action',
    evidence: {
      allCaps: false,
      characterCue: false,
      characters: 0,
      parenthetical: false,
      prose: true,
      sceneHeading: false,
      shot: false,
      transition: false,
    },
    excluded: undefined,
    index: 0,
    styleVerdict: { kind: 'uninformative' },
    text: 'text',
    ...overrides,
  };
}

describe('splitSceneNumber', () => {
  it('lifts a leading number out of the text', () => {
    // Both real FDX converters embed it; the canonical model has a field for it, and
    // `packages/fdx` populates that field from Final Draft's own attribute.
    expect(splitSceneNumber('1  INT. UNION STATION - NIGHT')).toEqual({
      sceneNumber: '1',
      text: 'INT. UNION STATION - NIGHT',
    });
    expect(splitSceneNumber('12A. EXT. ROOFTOP - DAWN')).toEqual({
      sceneNumber: '12A',
      text: 'EXT. ROOFTOP - DAWN',
    });
  });

  it("lifts this package's own export convention, a trailing (scene N)", () => {
    // `documentXml.ts` appends the number this way because WordprocessingML has no structural slot
    // for it. Found by round-tripping our own export: before this, the suffix stayed welded into
    // the heading text and the field came back empty.
    expect(splitSceneNumber('INT. KITCHEN - DAY  (scene 12A)')).toEqual({
      sceneNumber: '12A',
      text: 'INT. KITCHEN - DAY',
    });
  });

  it('prefers a leading number when a heading somehow carries both', () => {
    expect(splitSceneNumber('7 INT. KITCHEN - DAY  (scene 12A)')).toEqual({
      sceneNumber: '7',
      text: 'INT. KITCHEN - DAY  (scene 12A)',
    });
  });

  it('refuses a trailing number that would empty the text', () => {
    expect(splitSceneNumber('(scene 12A)')).toEqual({
      sceneNumber: undefined,
      text: '(scene 12A)',
    });
  });

  it('leaves an over-long trailing number in the text', () => {
    const text = `INT. KITCHEN - DAY  (scene ${'9'.repeat(33)})`;
    expect(splitSceneNumber(text)).toEqual({ sceneNumber: undefined, text });
  });

  it('does not treat an ordinary parenthetical ending as a scene number', () => {
    // The literal word `scene` is what makes the trailing form recognizable; without it, a heading
    // that merely ends in parentheses must be left alone.
    expect(splitSceneNumber('INT. KITCHEN - DAY (CONTINUOUS)')).toEqual({
      sceneNumber: undefined,
      text: 'INT. KITCHEN - DAY (CONTINUOUS)',
    });
  });

  it('leaves an unnumbered heading alone', () => {
    expect(splitSceneNumber('INT. KITCHEN - DAY')).toEqual({
      sceneNumber: undefined,
      text: 'INT. KITCHEN - DAY',
    });
  });

  it('refuses to empty the text', () => {
    /*
     * A heading that is nothing but a number is a stray line, not a numbered heading, and lifting
     * the number would leave empty text that fails validation.
     *
     * `'42.'` rather than `'42'`: the bare form never matches the pattern at all -- it needs a
     * separator after the digits -- so asserting on it would pass through the no-match branch and
     * leave this guard untested. The trailing period is what gets the input past the match and into
     * the guard, which a mutation check confirmed.
     */
    expect(splitSceneNumber('42.')).toEqual({ sceneNumber: undefined, text: '42.' });
    expect(splitSceneNumber('42')).toEqual({ sceneNumber: undefined, text: '42' });
  });

  it('leaves an over-long number in the text rather than failing validation', () => {
    // `MAX_SCENE_NUMBER_LENGTH` is 32 in the canonical schema, so a longer run of digits is not a
    // scene number -- lifting it into the field would produce a block the schema rejects.
    const text = `${'9'.repeat(33)}. INT. KITCHEN - DAY`;
    expect(splitSceneNumber(text)).toEqual({ sceneNumber: undefined, text });
  });
});

describe('assembleBlocks', () => {
  it('produces blocks that satisfy the canonical schema', () => {
    const result = assembleBlocks(
      [
        paragraph({ element: 'scene_heading', text: '1 INT. KITCHEN - DAY' }),
        paragraph({ element: 'action', text: 'She opens the door.' }),
        paragraph({ element: 'character', text: 'ADA' }),
        paragraph({ element: 'parenthetical', text: '(quietly)' }),
        paragraph({ element: 'dialogue', text: 'I never said that.' }),
        paragraph({ element: 'transition', text: 'CUT TO:' }),
        paragraph({ element: 'shot', text: 'CLOSE ON the clock' }),
      ],
      { newId },
    );
    expect(result.blocks).toHaveLength(7);
    for (const block of result.blocks) {
      expect(screenplayBlockSchema.safeParse(block).success, JSON.stringify(block)).toBe(true);
    }
    expect(result.blocks[0]).toMatchObject({
      sceneNumber: '1',
      text: 'INT. KITCHEN - DAY',
      type: 'scene_heading',
    });
  });

  it('drops blank paragraphs without emitting a block', () => {
    const result = assembleBlocks([paragraph({ excluded: 'blank', text: '' })], { newId });
    expect(result.blocks).toEqual([]);
  });

  it('reports non-body lines instead of guessing a title page', () => {
    // The canonical title page has named fields, and deciding which centred line is the author
    // rather than the credit needs a person. Reporting is honest; guessing is not.
    const result = assembleBlocks(
      [
        paragraph({ element: undefined, excluded: 'nonBody', text: 'A Test Author' }),
        paragraph({ element: 'action', text: 'She waits.' }),
      ],
      { newId },
    );
    expect(result.nonBodyLines).toEqual(['A Test Author']);
    expect(result.blocks).toHaveLength(1);
  });

  describe('dual dialogue flattening', () => {
    it('emits cell content in reading order and counts what it flattened', () => {
      const result = assembleBlocks(
        [
          paragraph({ element: 'character', excluded: 'tableCell', text: 'ADA' }),
          paragraph({ element: 'dialogue', excluded: 'tableCell', text: 'You made it.' }),
          paragraph({ element: 'character', excluded: 'tableCell', text: 'MILES' }),
          paragraph({ element: 'dialogue', excluded: 'tableCell', text: 'The train was late.' }),
        ],
        { newId },
      );
      expect(result.blocks.map((block) => block.text)).toEqual([
        'ADA',
        'You made it.',
        'MILES',
        'The train was late.',
      ]);
      // The count is what turns a silent loss into a reportable one.
      expect(result.flattenedDualDialogueParagraphs).toBe(4);
    });

    it('counts nothing when no cell content was present', () => {
      const result = assembleBlocks([paragraph({ element: 'action' })], { newId });
      expect(result.flattenedDualDialogueParagraphs).toBe(0);
    });
  });

  it('stops at the root block cap rather than producing an invalid screenplay', () => {
    const many = Array.from({ length: 10_050 }, () => paragraph({ element: 'action' }));
    const result = assembleBlocks(many, { newId });
    expect(result.blocks).toHaveLength(10_000);
    expect(result.truncated).toBe(true);
  });

  it('gives every block a distinct id', () => {
    const result = assembleBlocks(
      [paragraph({ element: 'action' }), paragraph({ element: 'action' })],
      { newId },
    );
    const ids = new Set(result.blocks.map((block) => block.id));
    expect(ids.size).toBe(2);
  });
});
