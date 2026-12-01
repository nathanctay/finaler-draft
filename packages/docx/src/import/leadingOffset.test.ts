import { describe, expect, it } from 'vitest';
import { measureLeadingOffset } from './leadingOffset.js';
import {
  DEFAULT_TAB_STOP_TWIPS,
  TWIPS_PER_INCH,
  type OoxmlDocumentContext,
  type OoxmlParagraph,
  type OoxmlRun,
  type OoxmlStyle,
} from './ooxmlModel.js';

/**
 * `measureLeadingOffset`'s job is to make five unrelated indentation mechanisms produce one
 * comparable number. These tests are organised by mechanism for that reason, and each one asserts
 * an **exact** twip value rather than a range: the whole point of the function is that the number is
 * calculable, and a range assertion would pass for an implementation that was merely in the
 * neighbourhood.
 */

const COURIER: Pick<OoxmlRun, 'fontAscii' | 'fontHalfPoints'> = {
  fontAscii: 'Courier Prime',
  fontHalfPoints: 24,
};

function text(value: string, overrides: Partial<OoxmlRun> = {}): OoxmlRun {
  return { kind: 'text', text: value, ...COURIER, ...overrides };
}

const TAB: OoxmlRun = { kind: 'tab' };

function emptyContext(overrides: Partial<OoxmlDocumentContext> = {}): OoxmlDocumentContext {
  return { styles: new Map(), ...overrides };
}

function contextWithStyles(
  styles: readonly OoxmlStyle[],
  overrides: Partial<OoxmlDocumentContext> = {},
): OoxmlDocumentContext {
  return {
    styles: new Map(styles.map((style) => [style.styleId, style])),
    ...overrides,
  };
}

function paragraph(
  runs: readonly OoxmlRun[],
  properties: OoxmlParagraph['properties'] = {},
  extra: Partial<OoxmlParagraph> = {},
): OoxmlParagraph {
  return { properties, runs, ...extra };
}

describe('measureLeadingOffset', () => {
  describe('paragraph margin (w:ind)', () => {
    it('reads a direct left indent and reports it as direct', () => {
      const result = measureLeadingOffset(
        paragraph([text('They walk away.')], { indent: { leftTwips: 1440 } }),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(1440);
      expect(result.mechanisms).toContain('directIndent');
      expect(result.exactness).toBe('exact');
      expect(result.text).toBe('They walk away.');
    });

    it('treats an absent indent as zero without inventing a mechanism', () => {
      const result = measureLeadingOffset(paragraph([text('INT. KITCHEN - DAY')]), emptyContext());
      expect(result.offsetTwips).toBe(0);
      expect(result.mechanisms).toEqual([]);
    });

    it('accepts an explicit zero as an instruction, not as "unset"', () => {
      // A style indents, and the paragraph explicitly cancels it. Conflating `0` with `undefined`
      // would inherit the style's indent and place this paragraph 1 inch too far right.
      const result = measureLeadingOffset(
        paragraph([text('Back to the left margin.')], {
          indent: { leftTwips: 0 },
          styleId: 'Dialogue',
        }),
        contextWithStyles([{ indent: { leftTwips: 1440 }, styleId: 'Dialogue' }]),
      );
      expect(result.offsetTwips).toBe(0);
    });
  });

  describe('style inheritance', () => {
    it('finds indentation on the named style when the paragraph itself carries none', () => {
      // The case that matters most in practice: other screenwriting software emits styled
      // paragraphs with no direct w:ind at all.
      const result = measureLeadingOffset(
        paragraph([text('I never said that.')], { styleId: 'Dialogue' }),
        contextWithStyles([{ indent: { leftTwips: 1440 }, styleId: 'Dialogue' }]),
      );
      expect(result.offsetTwips).toBe(1440);
      expect(result.mechanisms).toContain('styleIndent');
      expect(result.mechanisms).not.toContain('directIndent');
    });

    it('follows a basedOn chain, with the nearer style winning', () => {
      const result = measureLeadingOffset(
        paragraph([text('Dialogue line.')], { styleId: 'Dialogue' }),
        contextWithStyles([
          { indent: { leftTwips: 720 }, styleId: 'ScreenplayBase' },
          { basedOn: 'ScreenplayBase', indent: { leftTwips: 1440 }, styleId: 'Dialogue' },
        ]),
      );
      expect(result.offsetTwips).toBe(1440);
    });

    it('inherits a field the nearer style does not set', () => {
      // `Dialogue` sets only firstLine; `left` must survive from the parent rather than being
      // erased by an object-level merge.
      const result = measureLeadingOffset(
        paragraph([text('Dialogue line.')], { styleId: 'Dialogue' }),
        contextWithStyles([
          { indent: { leftTwips: 1440 }, styleId: 'ScreenplayBase' },
          { basedOn: 'ScreenplayBase', indent: { firstLineTwips: 180 }, styleId: 'Dialogue' },
        ]),
      );
      expect(result.offsetTwips).toBe(1620);
      expect(result.mechanisms).toContain('firstLineIndent');
    });

    it('applies document defaults beneath styles', () => {
      const result = measureLeadingOffset(
        paragraph([text('Action line.')]),
        emptyContext({ documentDefaults: { indent: { leftTwips: 240 } } }),
      );
      expect(result.offsetTwips).toBe(240);
      expect(result.mechanisms).toContain('documentDefaultIndent');
    });

    it('survives a basedOn cycle and says the chain was truncated', () => {
      const result = measureLeadingOffset(
        paragraph([text('Cyclic.')], { styleId: 'A' }),
        contextWithStyles([
          { basedOn: 'B', indent: { leftTwips: 1440 }, styleId: 'A' },
          { basedOn: 'A', styleId: 'B' },
        ]),
      );
      expect(result.offsetTwips).toBe(1440);
      expect(result.exactness).toBe('approximate');
      expect(result.caveats.join(' ')).toMatch(/cut short/i);
    });

    it('tolerates a w:pStyle naming a style that does not exist', () => {
      const result = measureLeadingOffset(
        paragraph([text('Orphan style.')], { styleId: 'Missing' }),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(0);
      expect(result.exactness).toBe('exact');
    });
  });

  describe('tabs', () => {
    it("advances to Word's default stop when no stops are defined", () => {
      const result = measureLeadingOffset(paragraph([TAB, text('Tabbed once.')]), emptyContext());
      expect(result.offsetTwips).toBe(DEFAULT_TAB_STOP_TWIPS);
      expect(result.mechanisms).toContain('tabs');
    });

    it('advances twice for two tabs', () => {
      const result = measureLeadingOffset(
        paragraph([TAB, TAB, text('Tabbed twice.')]),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(DEFAULT_TAB_STOP_TWIPS * 2);
    });

    it('uses an explicit tab stop in preference to the default grid', () => {
      // The reason "a tab is half an inch" is wrong as a rule: with a custom stop at 0.3in, one
      // tab lands at 0.3in, not 0.5in.
      const result = measureLeadingOffset(
        paragraph([TAB, text('Custom stop.')], {
          tabStops: [{ alignment: 'left', positionTwips: 432 }],
        }),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(432);
    });

    it('respects a document-provided default tab stop rather than assuming 720', () => {
      const result = measureLeadingOffset(
        paragraph([TAB, text('Half-sized grid.')]),
        emptyContext({ defaultTabStopTwips: 360 }),
      );
      expect(result.offsetTwips).toBe(360);
      expect(result.exactness).toBe('exact');
    });

    it('warns when it had to assume the default stop', () => {
      const result = measureLeadingOffset(paragraph([TAB, text('Assumed.')]), emptyContext());
      expect(result.exactness).toBe('approximate');
      expect(result.caveats.join(' ')).toMatch(/default/i);
    });

    it('advances from the paragraph indent, not from zero', () => {
      // Tab stops are absolute from the margin, so a tab inside an already-indented paragraph
      // advances to the next stop beyond that indent.
      const result = measureLeadingOffset(
        paragraph([TAB, text('Indented then tabbed.')], { indent: { leftTwips: 800 } }),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(1440);
    });

    it('does not treat a centre, right, decimal or bar stop as a left stop', () => {
      const result = measureLeadingOffset(
        paragraph([TAB, text('Centred stop ignored.')], {
          tabStops: [
            { alignment: 'center', positionTwips: 300 },
            { alignment: 'decimal', positionTwips: 400 },
            { alignment: 'bar', positionTwips: 500 },
            { alignment: 'right', positionTwips: 600 },
            { alignment: 'left', positionTwips: 900 },
          ],
        }),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(900);
    });

    it('honours a cleared inherited stop', () => {
      const result = measureLeadingOffset(
        paragraph([TAB, text('Cleared.')], {
          styleId: 'Tabbed',
          tabStops: [{ alignment: 'clear', positionTwips: 432 }],
        }),
        contextWithStyles([
          { styleId: 'Tabbed', tabStops: [{ alignment: 'left', positionTwips: 432 }] },
        ]),
      );
      // With 432 cleared, the tab falls through to the default grid.
      expect(result.offsetTwips).toBe(DEFAULT_TAB_STOP_TWIPS);
    });

    it('advances strictly, so a tab at an exact multiple still moves', () => {
      const result = measureLeadingOffset(
        paragraph([TAB, text('From a grid position.')], {
          indent: { leftTwips: DEFAULT_TAB_STOP_TWIPS },
        }),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(DEFAULT_TAB_STOP_TWIPS * 2);
    });
  });

  describe('literal spaces', () => {
    it('measures spaces exactly in a monospace face', () => {
      // Courier Prime at 12pt is 10 characters per inch, so a space is exactly 144 twips.
      const result = measureLeadingOffset(
        paragraph([text('          Ten spaces.')]),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(TWIPS_PER_INCH);
      expect(result.mechanisms).toContain('spaces');
      expect(result.exactness).toBe('exact');
      expect(result.text).toBe('Ten spaces.');
    });

    it('scales with type size, because monospace pitch is per em and not per inch', () => {
      const result = measureLeadingOffset(
        paragraph([text('          Ten spaces at 6pt.', { fontHalfPoints: 12 })]),
        emptyContext(),
      );
      // Courier is 0.6em, so ten spaces span 6 em: an inch at 12pt, half an inch at 6pt. An
      // implementation storing characters-per-inch returns a full inch here and is wrong.
      expect(result.offsetTwips).toBe(TWIPS_PER_INCH / 2);
    });

    it('flags an estimate for a proportional face', () => {
      const result = measureLeadingOffset(
        paragraph([text('     Five spaces.', { fontAscii: 'Times New Roman' })]),
        emptyContext(),
      );
      expect(result.mechanisms).toContain('spaces');
      expect(result.exactness).toBe('approximate');
      expect(result.caveats.join(' ')).toMatch(/monospace/i);
    });

    it('counts non-breaking spaces, which a writer cannot distinguish by eye', () => {
      const result = measureLeadingOffset(
        paragraph([text('\u00a0\u00a0Two nbsp.')]),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(288);
    });

    it('handles a literal tab character inside the text', () => {
      const result = measureLeadingOffset(paragraph([text('\tTab in w:t.')]), emptyContext());
      expect(result.offsetTwips).toBe(DEFAULT_TAB_STOP_TWIPS);
      expect(result.mechanisms).toContain('tabs');
    });

    it('stops measuring at the first visible character', () => {
      const result = measureLeadingOffset(
        paragraph([text('   Leading, then  interior  spaces.')]),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(432);
      expect(result.text).toBe('Leading, then  interior  spaces.');
    });
  });

  describe('fonts inherited rather than set on the run', () => {
    /*
     * Modelled on three real Word documents inspected on 2026-11-20 (the owner's own samples, one
     * each indenting by tabs, margins and spaces). In all three, **no run in `word/document.xml`
     * carried `w:rFonts` at all**: the face and size appear once, in `word/styles.xml`'s
     * `w:docDefaults/w:rPrDefault`, as `Courier Prime` at `w:sz 24`.
     *
     * An earlier revision read the font off the run only, so for those documents it saw no face,
     * fell back to the proportional estimate, and measured each leading space as 60 twips instead
     * of 144 -- wrong by a factor of 2.4 on precisely the space-indented file, while labelling
     * itself "approximate" rather than wrong.
     */
    const COURIER_DEFAULTS = {
      documentDefaults: { runFont: { ascii: 'Courier Prime', halfPoints: 24 } },
    } as const;

    function bareText(value: string): OoxmlRun {
      // No font on the run, exactly as Word writes it.
      return { kind: 'text', text: value };
    }

    it('measures spaces exactly using a face inherited from document defaults', () => {
      const result = measureLeadingOffset(
        paragraph([bareText('          Ten spaces, no run font.')]),
        emptyContext(COURIER_DEFAULTS),
      );
      expect(result.offsetTwips).toBe(TWIPS_PER_INCH);
      expect(result.exactness).toBe('exact');
    });

    it('inherits a face from the style chain as well', () => {
      const result = measureLeadingOffset(
        paragraph([bareText('     Five spaces.')], { styleId: 'Screenplay' }),
        contextWithStyles([
          { runFont: { ascii: 'Courier New', halfPoints: 24 }, styleId: 'Screenplay' },
        ]),
      );
      expect(result.offsetTwips).toBe(720);
      expect(result.exactness).toBe('exact');
    });

    it("lets a run's own font win over the inherited one", () => {
      const result = measureLeadingOffset(
        paragraph([text('     Five spaces.', { fontAscii: 'Times New Roman' })]),
        emptyContext(COURIER_DEFAULTS),
      );
      expect(result.exactness).toBe('approximate');
    });

    it('inherits size independently of face', () => {
      // A style setting only a size must not erase the inherited face.
      const result = measureLeadingOffset(
        paragraph([bareText('          Ten spaces at 6pt.')], { styleId: 'Small' }),
        contextWithStyles([{ runFont: { halfPoints: 12 }, styleId: 'Small' }], COURIER_DEFAULTS),
      );
      expect(result.offsetTwips).toBe(TWIPS_PER_INCH / 2);
      expect(result.exactness).toBe('exact');
    });
  });

  describe('mixed mechanisms, which is what real documents do', () => {
    it('adds a margin, a tab and spaces together', () => {
      const result = measureLeadingOffset(
        paragraph([TAB, text('  Mixed.')], { indent: { leftTwips: 200 } }),
        emptyContext(),
      );
      // 200 -> tab to 720 -> two spaces at 144 each.
      expect(result.offsetTwips).toBe(1008);
      expect(result.mechanisms).toEqual(expect.arrayContaining(['directIndent', 'tabs', 'spaces']));
    });

    it('walks through whitespace-only runs between tabs', () => {
      // Word splits runs on formatting boundaries, so leading whitespace arrives fragmented.
      const result = measureLeadingOffset(
        paragraph([TAB, text(' '), TAB, text('Fragmented.')]),
        emptyContext(),
      );
      // 720 -> one space 144 -> next stop beyond 864 is 1440.
      expect(result.offsetTwips).toBe(1440);
    });
  });

  describe('first-line and hanging indents', () => {
    it('adds a first-line indent', () => {
      const result = measureLeadingOffset(
        paragraph([text('First line pushed.')], {
          indent: { firstLineTwips: 360, leftTwips: 720 },
        }),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(1080);
    });

    it('subtracts a hanging indent, allowing a negative result', () => {
      const result = measureLeadingOffset(
        paragraph([text('Pulled left of the margin.')], {
          indent: { hangingTwips: 900, leftTwips: 720 },
        }),
        emptyContext(),
      );
      // Clamping to zero would make this indistinguishable from an unindented paragraph.
      expect(result.offsetTwips).toBe(-180);
    });

    it('prefers hanging over first-line and says so when both are set', () => {
      const result = measureLeadingOffset(
        paragraph([text('Both set.')], {
          indent: { firstLineTwips: 360, hangingTwips: 180, leftTwips: 720 },
        }),
        emptyContext(),
      );
      expect(result.offsetTwips).toBe(540);
      expect(result.caveats.join(' ')).toMatch(/both/i);
    });
  });

  describe('alignment', () => {
    it('marks a right-aligned paragraph as not positional', () => {
      // The transition case: its left offset is meaningless, and the alignment is itself evidence.
      const result = measureLeadingOffset(
        paragraph([text('CUT TO:')], { justification: 'right' }),
        emptyContext(),
      );
      expect(result.alignment).toBe('right');
      expect(result.exactness).toBe('notPositional');
    });

    it('treats the strict spelling "end" as right', () => {
      const result = measureLeadingOffset(
        paragraph([text('FADE OUT.')], { justification: 'end' }),
        emptyContext(),
      );
      expect(result.alignment).toBe('right');
    });

    it('marks centred text as not positional', () => {
      const result = measureLeadingOffset(
        paragraph([text('THE END')], { justification: 'center' }),
        emptyContext(),
      );
      expect(result.exactness).toBe('notPositional');
    });

    it('keeps justified text positional, because its left edge is still its left edge', () => {
      const result = measureLeadingOffset(
        paragraph([text('A justified action paragraph.')], {
          indent: { leftTwips: 720 },
          justification: 'both',
        }),
        emptyContext(),
      );
      expect(result.alignment).toBe('justified');
      expect(result.exactness).toBe('exact');
      expect(result.offsetTwips).toBe(720);
    });
  });

  describe('numbering', () => {
    it('warns that a list-numbered paragraph may be measured short', () => {
      const result = measureLeadingOffset(
        paragraph([text('A numbered line.')], {}, { hasNumbering: true }),
        emptyContext(),
      );
      expect(result.exactness).toBe('approximate');
      expect(result.caveats.join(' ')).toMatch(/numbered/i);
    });
  });

  describe('text extraction', () => {
    it('joins runs after the leading whitespace', () => {
      const result = measureLeadingOffset(
        paragraph([text('  JOHN'), text(' (CONT'), text("'D)")]),
        emptyContext(),
      );
      expect(result.text).toBe("JOHN (CONT'D)");
    });

    it('reports an empty string for a blank paragraph', () => {
      const result = measureLeadingOffset(paragraph([]), emptyContext());
      expect(result.text).toBe('');
    });

    it('reports an empty string for a whitespace-only paragraph', () => {
      const result = measureLeadingOffset(paragraph([text('   ')]), emptyContext());
      expect(result.text).toBe('');
    });
  });
});
