import { describe, expect, it } from 'vitest';
import {
  isAllCaps,
  looksLikeCharacterCue,
  looksLikeParenthetical,
  looksLikeProse,
  looksLikeSceneHeading,
  looksLikeShot,
  looksLikeTransition,
  readTextEvidence,
} from './textEvidence.js';

describe('isAllCaps', () => {
  it('accepts capitals with digits and punctuation', () => {
    expect(isAllCaps('INT. UNION STATION - NIGHT')).toBe(true);
    expect(isAllCaps("JOHN (CONT'D)")).toBe(true);
  });

  it('rejects anything containing lower case', () => {
    expect(isAllCaps('CLOSE ON the clock')).toBe(false);
  });

  it('rejects a line with no cased letters at all', () => {
    // Otherwise "1." and "---" read as capitals and look like character cues.
    expect(isAllCaps('1.')).toBe(false);
    expect(isAllCaps('---')).toBe(false);
    expect(isAllCaps('')).toBe(false);
  });
});

describe('looksLikeSceneHeading', () => {
  it('accepts the standard openings', () => {
    for (const text of [
      'INT. KITCHEN - DAY',
      'EXT. STREET - NIGHT',
      'INT KITCHEN',
      'EST. THE CITY',
      'INT./EXT. CAR - MOVING',
      'I/E. CAR - DAY',
    ]) {
      expect(looksLikeSceneHeading(text), text).toBe(true);
    }
  });

  it('accepts a production draft with a leading scene number', () => {
    // Both real conversions carry these.
    expect(looksLikeSceneHeading('1  INT. UNION STATION - NIGHT')).toBe(true);
    expect(looksLikeSceneHeading('12A. EXT. ROOFTOP - DAWN')).toBe(true);
  });

  it('rejects action that merely mentions an interior', () => {
    expect(looksLikeSceneHeading('Interior decorators argue in the hall.')).toBe(false);
    expect(looksLikeSceneHeading('Intent on leaving, she stands.')).toBe(false);
  });
});

describe('looksLikeTransition', () => {
  it('accepts the open-ended TO: family', () => {
    for (const text of ['CUT TO:', 'DISSOLVE TO:', 'SMASH CUT TO:', 'MATCH CUT TO:']) {
      expect(looksLikeTransition(text), text).toBe(true);
    }
  });

  it('accepts fixed phrases that do not end in TO:', () => {
    for (const text of ['FADE IN:', 'FADE OUT.', 'FADE TO BLACK.', 'THE END']) {
      expect(looksLikeTransition(text), text).toBe(true);
    }
  });

  it('rejects dialogue that happens to end in "to"', () => {
    expect(looksLikeTransition('I never got around to')).toBe(false);
  });
});

describe('looksLikeParenthetical', () => {
  it('accepts a fully wrapped line', () => {
    expect(looksLikeParenthetical('(into her phone)')).toBe(true);
  });

  it('rejects action that merely contains or opens with a bracket', () => {
    // An unterminated parenthetical is far rarer than action with a bracketed aside.
    expect(looksLikeParenthetical('(he laughs) and leaves')).toBe(false);
    expect(looksLikeParenthetical('She waits (impatiently).')).toBe(false);
    expect(looksLikeParenthetical('()')).toBe(false);
  });
});

describe('looksLikeCharacterCue', () => {
  it('accepts a bare name and a name with an extension', () => {
    for (const text of ['JOHN', "JOHN (CONT'D)", 'JOHN (V.O.)', 'ADA AND MILES']) {
      expect(looksLikeCharacterCue(text), text).toBe(true);
    }
  });

  it('rejects capitalised action, which ends a sentence', () => {
    expect(looksLikeCharacterCue('HE RUNS INTO THE STREET.')).toBe(false);
    expect(looksLikeCharacterCue('STOP!')).toBe(false);
  });

  it('rejects a transition and a slugline, which are also capitals', () => {
    expect(looksLikeCharacterCue('CUT TO:')).toBe(false);
    expect(looksLikeCharacterCue('INT. KITCHEN - DAY')).toBe(false);
  });

  it('rejects a long capitalised line', () => {
    expect(
      looksLikeCharacterCue('CLOSE ON THE ARRIVAL CLOCK AS IT CHANGES TO MIDNIGHT AND BEYOND'),
    ).toBe(false);
  });

  it('rejects prose', () => {
    expect(looksLikeCharacterCue('John walks in.')).toBe(false);
  });

  it('measures length without the extension', () => {
    // `(CONT'D)` must not push a legitimate name past the bound.
    expect(looksLikeCharacterCue("MARGARET ANNE FITZGERALD (CONT'D)")).toBe(true);
  });
});

describe('looksLikeShot', () => {
  it('accepts shot openings even in mixed case', () => {
    // The whole reason this signal exists: one converter lowercased the body of a Shot and
    // dropped its style, so capitals cannot identify it.
    expect(looksLikeShot('CLOSE ON the arrival clock as it changes to midnight')).toBe(true);
    expect(looksLikeShot('ANGLE ON the door')).toBe(true);
    expect(looksLikeShot('MONTAGE')).toBe(true);
  });

  it('rejects action that merely contains a shot word', () => {
    expect(looksLikeShot('She moves close on tiptoe.')).toBe(false);
    expect(looksLikeShot('The insertion point blinks.')).toBe(false);
  });
});

describe('readTextEvidence', () => {
  it('reports every signal for one line', () => {
    const evidence = readTextEvidence('  (into her phone)  ');
    expect(evidence.parenthetical).toBe(true);
    expect(evidence.prose).toBe(true);
    expect(evidence.characterCue).toBe(false);
    expect(evidence.characters).toBe('(into her phone)'.length);
  });

  it('reports prose for dialogue and not for a cue', () => {
    expect(looksLikeProse('I never said that.')).toBe(true);
    expect(looksLikeProse('JOHN')).toBe(false);
  });
});
