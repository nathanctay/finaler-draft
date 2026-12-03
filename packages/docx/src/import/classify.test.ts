import { describe, expect, it } from 'vitest';
import { classifyParagraphs } from './classify.js';
import { clusterIndents } from './indentClusters.js';
import { type LeadingOffsetMeasurement } from './leadingOffset.js';
import { classifyStyleName } from './styleNames.js';

/**
 * Built from the shapes the five real documents actually take, with the offsets they actually use.
 * The two FDX converters placed dialogue at 1440 and 2020 twips respectively, so the fixtures use
 * both -- a classifier that only worked on one of them would pass a single-geometry suite.
 */

function at(
  offsetTwips: number,
  text: string,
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

function classify(
  measurements: readonly LeadingOffsetMeasurement[],
  styleIds: readonly (string | undefined)[] = [],
) {
  const ids = styleIds.length > 0 ? styleIds : measurements.map(() => undefined);
  return classifyParagraphs(measurements, clusterIndents(measurements), ids);
}

/** Screenweaver's own offsets. */
const DIALOGUE = 1440;
const PARENTHETICAL = 2160;
const CHARACTER = 3168;

describe('classifyParagraphs', () => {
  describe('the style fast path', () => {
    it('takes the style at its word, and does not let geometry overrule it', () => {
      // A `Dialogue` style sitting at the left margin is still dialogue. The author said so.
      const result = classify([at(0, 'I never said that.')], ['Dialogue']);
      expect(result.paragraphs[0]!.element).toBe('dialogue');
      expect(result.paragraphs[0]!.basis).toBe('style');
      expect(result.paragraphs[0]!.confidence).toBe(1);
    });

    it('maps every style id the real conversion uses', () => {
      const ids = [
        'SceneHeading',
        'Action',
        'Character',
        'Dialogue',
        'Parenthetical',
        'Transition',
        'Shot',
      ];
      const result = classify(
        ids.map((_id, index) => at(index * 10, 'x')),
        ids,
      );
      expect(result.paragraphs.map((p) => p.element)).toEqual([
        'scene_heading',
        'action',
        'character',
        'dialogue',
        'parenthetical',
        'transition',
        'shot',
      ]);
    });

    it('excludes a title-page style as non-body rather than guessing an element', () => {
      const result = classify([at(0, 'A Test Author')], ['TitlePage']);
      expect(result.paragraphs[0]!.element).toBeUndefined();
      expect(result.paragraphs[0]!.excluded).toBe('nonBody');
    });

    it("falls through to other evidence for Word's own uninformative styles", () => {
      const result = classify([at(0, 'INT. KITCHEN - DAY')], ['Normal']);
      expect(result.paragraphs[0]!.element).toBe('scene_heading');
      expect(result.paragraphs[0]!.basis).toBe('text');
    });

    it('reports an unrecognized style rather than silently inventing a meaning', () => {
      const result = classify([at(0, 'something')], ['MyCustomStyle']);
      expect([...result.unknownStyles]).toEqual([['MyCustomStyle', 1]]);
    });
  });

  describe('the left margin, where geometry cannot help', () => {
    it('separates scene heading, shot and action by text alone', () => {
      const result = classify([
        at(0, '1  INT. UNION STATION - NIGHT'),
        at(0, 'CLOSE ON the arrival clock'),
        at(0, 'Rain presses against the glass ceiling.'),
      ]);
      expect(result.paragraphs.map((p) => p.element)).toEqual(['scene_heading', 'shot', 'action']);
    });

    it('defaults to action, the most common and least damaging guess', () => {
      const result = classify([at(0, 'Something entirely ambiguous happens.')]);
      expect(result.paragraphs[0]!.element).toBe('action');
      expect(result.paragraphs[0]!.basis).toBe('fallback');
    });
  });

  describe('indented clusters', () => {
    it('labels clusters from the consensus of their members, not from rank', () => {
      const result = classify([
        at(0, 'INT. KITCHEN - DAY'),
        at(CHARACTER, 'ADA'),
        at(CHARACTER, 'MILES'),
        at(PARENTHETICAL, '(quietly)'),
        at(DIALOGUE, 'I never said that.'),
        at(DIALOGUE, 'You did.'),
      ]);
      const byText = new Map(result.paragraphs.map((p) => [p.text, p.element]));
      expect(byText.get('ADA')).toBe('character');
      expect(byText.get('(quietly)')).toBe('parenthetical');
      expect(byText.get('I never said that.')).toBe('dialogue');
    });

    it("works on the other converter's geometry too", () => {
      // Dialogue at 2020 rather than 1440: the same structure, half an inch right.
      const result = classify([
        at(0, 'INT. KITCHEN - DAY'),
        at(3880, 'ADA'),
        at(3880, 'MILES'),
        at(3020, '(quietly)'),
        at(2020, 'I never said that.'),
        at(2020, 'You did.'),
      ]);
      const byText = new Map(result.paragraphs.map((p) => [p.text, p.element]));
      expect(byText.get('ADA')).toBe('character');
      expect(byText.get('(quietly)')).toBe('parenthetical');
      expect(byText.get('I never said that.')).toBe('dialogue');
    });

    it('lets an unambiguous line override its cluster', () => {
      // A bracketed line is a parenthetical wherever it sits, even in the dialogue cluster.
      const result = classify([
        at(0, 'INT. KITCHEN - DAY'),
        at(DIALOGUE, 'I never said that.'),
        at(DIALOGUE, 'You did.'),
        at(DIALOGUE, '(softly)'),
      ]);
      expect(result.paragraphs[3]!.element).toBe('parenthetical');
      expect(result.paragraphs[3]!.basis).toBe('text');
    });

    it('marks a paragraph that disagrees with its cluster as unsure', () => {
      const result = classify([
        at(0, 'INT. KITCHEN - DAY'),
        at(DIALOGUE, 'I never said that.'),
        at(DIALOGUE, 'You did.'),
        at(DIALOGUE, 'And again.'),
        at(DIALOGUE, 'SHOUTED LINE'),
      ]);
      const odd = result.paragraphs[4]!;
      expect(odd.element).toBe('dialogue');
      expect(odd.confidence).toBeLessThan(0.7);
    });
  });

  describe('sequence, for what position and text both cannot separate', () => {
    /*
     * The tab-indented sample's actual shape: cues and parentheticals tabbed, dialogue left at the
     * margin. Dialogue there is geometrically identical to action and textually identical too, so
     * 31 of that document's lines classified as action until order was consulted.
     */
    it('reads prose directly after a cue as dialogue, not action', () => {
      const result = classify([
        at(0, 'INT. KITCHEN - DAY'),
        at(0, 'She opens the door.'),
        at(CHARACTER, 'ADA'),
        at(0, 'I never said that.'),
      ]);
      expect(result.paragraphs[1]!.element).toBe('action');
      expect(result.paragraphs[3]!.element).toBe('dialogue');
      expect(result.paragraphs[3]!.basis).toBe('sequence');
    });

    it('reads prose after a parenthetical that followed a cue as dialogue', () => {
      const result = classify([
        at(CHARACTER, 'ADA'),
        at(PARENTHETICAL, '(quietly)'),
        at(0, 'I never said that.'),
      ]);
      expect(result.paragraphs[2]!.element).toBe('dialogue');
    });

    it('steps over blank paragraphs rather than breaking the chain', () => {
      // Converters litter blanks between every element; the tab sample has 58 of them.
      const result = classify([at(CHARACTER, 'ADA'), at(0, ''), at(0, 'I never said that.')]);
      expect(result.paragraphs[2]!.element).toBe('dialogue');
    });

    it('does not reach across a scene heading', () => {
      const result = classify([
        at(CHARACTER, 'ADA'),
        at(0, 'INT. KITCHEN - DAY'),
        at(0, 'She opens the door.'),
      ]);
      expect(result.paragraphs[2]!.element).toBe('action');
    });

    it('never second-guesses a paragraph classified on real evidence', () => {
      // A slugline after a cue stays a slugline.
      const result = classify([at(CHARACTER, 'ADA'), at(0, 'INT. KITCHEN - DAY')]);
      expect(result.paragraphs[1]!.element).toBe('scene_heading');
      expect(result.paragraphs[1]!.basis).toBe('text');
    });

    it('does not override an explicit Action style, even directly after a cue', () => {
      /*
       * This is the case that actually exercises the `basis === 'fallback'` guard, and the reason
       * the guard is not redundant. At the left margin, action is only ever reached by fallback --
       * so a slugline-after-cue test exercises the `element === 'action'` check and nothing more.
       * A *styled* action paragraph is action on the author's own authority, and sequence must not
       * overrule it; without the guard, this becomes dialogue.
       */
      const result = classify(
        [at(CHARACTER, 'ADA'), at(0, 'She opens the door.')],
        ['Character', 'Action'],
      );
      expect(result.paragraphs[1]!.element).toBe('action');
      expect(result.paragraphs[1]!.basis).toBe('style');
    });

    it('does not fire after a parenthetical that did not follow a cue', () => {
      // A parenthetical in a stage direction is not a cue, so what follows is still action.
      const result = classify([
        at(0, 'INT. KITCHEN - DAY'),
        at(0, '(a beat)'),
        at(0, 'She opens the door.'),
      ]);
      expect(result.paragraphs[2]!.element).toBe('action');
    });
  });

  describe('non-positional paragraphs', () => {
    it('calls a right-aligned transition a transition', () => {
      const result = classify([
        at(0, 'CUT TO:', { alignment: 'right', exactness: 'notPositional' }),
      ]);
      expect(result.paragraphs[0]!.element).toBe('transition');
      expect(result.paragraphs[0]!.confidence).toBe(1);
    });

    it('excludes a centred title-page line rather than calling it a transition', () => {
      const result = classify([
        at(0, 'A Test Author', { alignment: 'center', exactness: 'notPositional' }),
      ]);
      expect(result.paragraphs[0]!.element).toBeUndefined();
      expect(result.paragraphs[0]!.excluded).toBe('nonBody');
    });
  });

  describe('table cells', () => {
    it('classifies dual-dialogue content by text and marks it as cell content', () => {
      const result = classify([
        at(0, 'INT. KITCHEN - DAY'),
        at(1296, 'ADA', { tableNesting: 1 }),
        at(0, 'You made it.', { tableNesting: 1 }),
      ]);
      expect(result.paragraphs[1]!.element).toBe('character');
      expect(result.paragraphs[1]!.excluded).toBe('tableCell');
      expect(result.paragraphs[2]!.element).toBe('dialogue');
    });

    it('keeps the cell marking when a style already decided the element', () => {
      /*
       * The regression this exists for: the style fast path returned `excluded: undefined`
       * unconditionally, so in a styled document -- the only kind where dual dialogue is reliably
       * detectable, because a converter that emits a two-column table also emits style ids -- cell
       * content was never marked. `assembleBlocks` counts the marking to report that simultaneous
       * speech was flattened into sequential speech, so losing it here made the one deliberately
       * lossy step of the import silent in exactly the documents where it happens.
       */
      const result = classify(
        [
          at(0, 'ADA', { tableNesting: 1 }),
          at(0, 'You made it.', { tableNesting: 1 }),
          at(0, 'She waits.'),
        ],
        ['Character', 'Dialogue', 'Action'],
      );
      expect(result.paragraphs.map((p) => p.element)).toEqual(['character', 'dialogue', 'action']);
      expect(result.paragraphs.map((p) => p.basis)).toEqual(['style', 'style', 'style']);
      expect(result.paragraphs.map((p) => p.excluded)).toEqual([
        'tableCell',
        'tableCell',
        undefined,
      ]);
    });
  });

  describe('blank paragraphs', () => {
    it('excludes them without inventing an element', () => {
      const result = classify([at(0, '')]);
      expect(result.paragraphs[0]!.element).toBeUndefined();
      expect(result.paragraphs[0]!.excluded).toBe('blank');
    });
  });
});

describe('classifyStyleName', () => {
  it('normalizes spelling, spacing and case', () => {
    for (const name of ['SceneHeading', 'Scene Heading', 'scene-heading', 'SCENE HEADING']) {
      expect(classifyStyleName(name), name).toEqual({
        element: 'scene_heading',
        kind: 'element',
      });
    }
  });

  it('maps General to action, matching the FDX importer', () => {
    expect(classifyStyleName('General')).toEqual({ element: 'action', kind: 'element' });
  });

  it('falls back to the display name when the id is opaque', () => {
    expect(classifyStyleName('Style17', 'Dialogue')).toEqual({
      element: 'dialogue',
      kind: 'element',
    });
  });

  it('separates uninformative from unknown', () => {
    expect(classifyStyleName('Normal').kind).toBe('uninformative');
    expect(classifyStyleName('Heading1').kind).toBe('uninformative');
    expect(classifyStyleName('WeirdCustom').kind).toBe('unknown');
  });
});
