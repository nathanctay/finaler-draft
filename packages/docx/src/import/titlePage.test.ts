import { describe, expect, it } from 'vitest';
import { assembleTitlePage } from './titlePage.js';

/**
 * Title-page assembly, which is inference and therefore tested in both directions: what it places,
 * and what it refuses to place. The second half matters more -- a line filed under the wrong field
 * is worse than a line reported as unplaced, because the writer never sees that it was wrong.
 */

describe('assembleTitlePage', () => {
  it('places a title, credit and author from the conventional arrangement', () => {
    // Exactly the shape both real FDX converters produce.
    const { fields, unplacedLines } = assembleTitlePage([
      'UNION STATION',
      'written by',
      'A Test Author',
    ]);
    expect(fields).toEqual({
      authors: ['A Test Author'],
      credit: 'written by',
      title: 'UNION STATION',
    });
    expect(unplacedLines).toEqual([]);
  });

  it('places every field of a full title page', () => {
    const { fields, unplacedLines } = assembleTitlePage([
      'UNION STATION',
      'written by',
      'Ada Lovelace',
      'Miles Dyson',
      'Based on the novel by Someone Else',
      'First Draft, March 2026',
      'Ada Lovelace\n555 Example St\nada@example.com',
    ]);
    expect(fields).toEqual({
      authors: ['Ada Lovelace', 'Miles Dyson'],
      contact: ['Ada Lovelace', '555 Example St', 'ada@example.com'],
      credit: 'written by',
      draftDate: 'First Draft, March 2026',
      source: 'Based on the novel by Someone Else',
      title: 'UNION STATION',
    });
    expect(unplacedLines).toEqual([]);
  });

  it('recognizes the credit line whatever its case or punctuation', () => {
    for (const credit of ['Written by', 'WRITTEN BY', 'written by:', 'Screenplay by', 'by']) {
      const { fields } = assembleTitlePage(['TITLE', credit, 'An Author']);
      expect(fields.credit, credit).toBe(credit);
      expect(fields.authors, credit).toEqual(['An Author']);
    }
  });

  describe('the title is decided before any other rule', () => {
    it('keeps a title that contains the word draft', () => {
      /*
       * The regression this exists for, from a real converted file: `FINALER DRAFT EXPORT TEST`
       * was filed as a draft date because the draft pattern was tested first, and the title then
       * fell back to the filename.
       */
      const { fields } = assembleTitlePage(['FINALER DRAFT EXPORT TEST', 'written by', 'Someone']);
      expect(fields.title).toBe('FINALER DRAFT EXPORT TEST');
      expect(fields.draftDate).toBeUndefined();
    });

    it('keeps a title that reads like a date', () => {
      const { fields } = assembleTitlePage(['MARCH 2026', 'written by', 'Someone']);
      expect(fields.title).toBe('MARCH 2026');
      expect(fields.draftDate).toBeUndefined();
    });

    it('keeps a title that opens like a source line', () => {
      const { fields } = assembleTitlePage(['Based on a True Story', 'written by', 'Someone']);
      expect(fields.title).toBe('Based on a True Story');
      expect(fields.source).toBeUndefined();
    });
  });

  describe('an author name is not a date', () => {
    it.each(['April Johnson', 'May Smith', 'June Carter', 'Draftsman Jones'])(
      'keeps %s as an author',
      (name) => {
        // A bare month name used to match, so three common given names became draft dates.
        const { fields } = assembleTitlePage(['TITLE', 'written by', name]);
        expect(fields.authors).toEqual([name]);
        expect(fields.draftDate).toBeUndefined();
      },
    );

    it('still recognizes a real date after the author run', () => {
      // The other direction: tightening the pattern must not have cost it the genuine case.
      const { fields } = assembleTitlePage(['TITLE', 'written by', 'An Author', 'March 2026']);
      expect(fields.authors).toEqual(['An Author']);
      expect(fields.draftDate).toBe('March 2026');
    });

    it.each(['3/14/2026', '14 March', 'Second Revision'])(
      'recognizes %s as a draft date',
      (line) => {
        const { fields } = assembleTitlePage(['TITLE', 'written by', 'An Author', line]);
        expect(fields.draftDate).toBe(line);
      },
    );
  });

  describe('what it refuses to place', () => {
    it('reports a line no convention identifies', () => {
      const { fields, unplacedLines } = assembleTitlePage([
        'UNION STATION',
        'CONFIDENTIAL - DO NOT DISTRIBUTE',
      ]);
      expect(fields.title).toBe('UNION STATION');
      expect(unplacedLines).toEqual(['CONFIDENTIAL - DO NOT DISTRIBUTE']);
    });

    it('keeps the first of a single-valued field and reports the second', () => {
      // Overwriting would discard the one already found, silently.
      const { fields, unplacedLines } = assembleTitlePage([
        'TITLE',
        'written by',
        'An Author',
        'Based on one thing',
        'Based on another thing',
      ]);
      expect(fields.source).toBe('Based on one thing');
      expect(unplacedLines).toEqual(['Based on another thing']);
    });

    it('reports a second credit line rather than restarting the author run', () => {
      const { fields, unplacedLines } = assembleTitlePage([
        'TITLE',
        'written by',
        'An Author',
        'story by',
        'Another Person',
      ]);
      expect(fields.credit).toBe('written by');
      expect(fields.authors).toEqual(['An Author']);
      expect(unplacedLines).toEqual(['story by', 'Another Person']);
    });

    it('places nothing at all from no lines', () => {
      const { fields, unplacedLines } = assembleTitlePage([]);
      expect(fields).toEqual({});
      expect(unplacedLines).toEqual([]);
    });

    it('ignores blank and whitespace-only lines', () => {
      const { fields, unplacedLines } = assembleTitlePage(['', '   ', 'TITLE', '  ']);
      expect(fields.title).toBe('TITLE');
      expect(unplacedLines).toEqual([]);
    });
  });

  it('bounds the author list rather than accepting a document-sized one', () => {
    const many = Array.from({ length: 40 }, (_unused, index) => `Author ${index}`);
    const { fields, unplacedLines } = assembleTitlePage(['TITLE', 'written by', ...many]);
    expect(fields.authors).toHaveLength(20);
    expect(unplacedLines).toHaveLength(20);
  });
});
