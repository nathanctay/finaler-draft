/**
 * What a paragraph's own text says about which element it is, independent of where it sits.
 *
 * **Text evidence is not a refinement on top of geometry; for one whole cluster it is the only
 * evidence there is.** Scene headings, action and shots all sit at the same left offset -- in the
 * specification, in this project's export, and in every conventional screenplay -- so no
 * measurement can ever separate them. Everything that distinguishes them is in these signals.
 *
 * Each function answers one narrow question and nothing else. The combining happens in
 * `classify.ts`, where the answers can be weighed against position and against neighbours; a
 * signal that tried to conclude "this is a character cue" on its own would have to guess at exactly
 * the things this module deliberately does not know.
 */

/**
 * Upper case with no lower case letters, ignoring digits and punctuation.
 *
 * Screenplay convention puts scene headings, character cues, transitions and shots in capitals, so
 * this signal is strong and **deeply ambiguous at the same time** -- it narrows four kinds to four
 * kinds. It is useful only in combination.
 *
 * A line with no cased letters at all (`"1."`, `"---"`) is not all-caps: treating it as such would
 * make every numeric or decorative line look like a character cue.
 */
export function isAllCaps(text: string): boolean {
  if (!/\p{Lu}/u.test(text)) return false;
  return !/\p{Ll}/u.test(text);
}

/**
 * A scene heading's opening, with the scene number a production draft may carry stripped first.
 *
 * `INT`/`EXT` with or without the period, `INT./EXT.` and `I/E` for a scene that is both, and `EST.`
 * for an establishing shot. The real conversions carry leading scene numbers (`1  INT. UNION
 * STATION - NIGHT`), which is why the number is removed before matching rather than the pattern
 * trying to accommodate it.
 *
 * Anchored at the start and requiring a word boundary, so a line of *action* that happens to mention
 * an interior ("Interior decorators argue.") is not mistaken for a slugline.
 */
const SCENE_NUMBER_PREFIX = /^[#\s]*\d+[a-zA-Z]?[.):\s]\s*/;
const SCENE_HEADING_OPENING =
  /^(?:int|ext|est|int\s*[./-]\s*ext|ext\s*[./-]\s*int|i\s*\/\s*e|e\s*\/\s*i)\b[.\s:-]/i;

export function looksLikeSceneHeading(text: string): boolean {
  const withoutNumber = text.replace(SCENE_NUMBER_PREFIX, '');
  return SCENE_HEADING_OPENING.test(withoutNumber);
}

/**
 * A transition's shape.
 *
 * Two forms, because transitions come in two: the open-ended `… TO:` family (`CUT TO:`,
 * `DISSOLVE TO:`, `SMASH CUT TO:`) which is matched structurally, and a small set of fixed phrases
 * that do not end in `TO:` and cannot be derived from a rule.
 *
 * `FADE IN:` is deliberately included even though it conventionally opens a screenplay rather than
 * transitioning between scenes -- it is formatted as a transition, and this module reports shape,
 * not narrative role.
 */
const FIXED_TRANSITIONS: ReadonlySet<string> = new Set([
  'fadein',
  'fadeout',
  'fadetoblack',
  'fadeup',
  'fadeaway',
  'cut',
  'smashcut',
  'matchcut',
  'jumpcut',
  'intercut',
  'dissolve',
  'theend',
  'endofact',
  'blackout',
  'wipeto',
]);

export function looksLikeTransition(text: string): boolean {
  const trimmed = text.trim();
  if (/\bto\s*:$/i.test(trimmed)) return true;
  const normalized = trimmed.toLowerCase().replace(/[^a-z]/g, '');
  return FIXED_TRANSITIONS.has(normalized);
}

/**
 * Wrapped in parentheses, start to end.
 *
 * The strongest single signal in the whole module, because nothing else in a screenplay is written
 * this way. Requiring the close paren matters: a line that merely *opens* with one is mid-sentence
 * action, and an unterminated parenthetical is far rarer than action containing a bracketed aside.
 */
export function looksLikeParenthetical(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('(') && trimmed.endsWith(')') && trimmed.length > 2;
}

/**
 * The shape of a character cue: short, capitals, and no sentence punctuation.
 *
 * The length bound is what keeps a capitalised *shot* or a shouted line of action out. A cue is a
 * name, optionally with an extension -- `JOHN`, `JOHN (CONT'D)`, `JOHN (V.O.)`, `JOHN AND MARY` --
 * so the extension is stripped before measuring, or `(CONT'D)` alone would push a short name past
 * the bound.
 *
 * Trailing sentence punctuation disqualifies: `HE RUNS.` is action in capitals, not a cue. A
 * trailing colon disqualifies too, because that is a transition's shape.
 */
const CUE_EXTENSION = /\s*\((?:[^()]*)\)\s*$/;
const MAX_CUE_CHARACTERS = 38;

export function looksLikeCharacterCue(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  if (!isAllCaps(trimmed)) return false;
  if (looksLikeTransition(trimmed)) return false;
  if (looksLikeSceneHeading(trimmed)) return false;
  const withoutExtension = trimmed.replace(CUE_EXTENSION, '').trim();
  if (withoutExtension === '') return false;
  if (withoutExtension.length > MAX_CUE_CHARACTERS) return false;
  // `.`, `!`, `?` and `:` all end something other than a name.
  return !/[.!?:]$/.test(withoutExtension);
}

/**
 * A shot's opening phrase.
 *
 * **This signal exists because of a real document.** The same source FDX, converted two ways:
 * Screenweaver kept `CLOSE ON THE ARRIVAL CLOCK...` as a `Shot` style, while the other converter
 * emitted `CLOSE ON the arrival clock as it changes to midnight` with no style and mixed case. By
 * capitals alone the second is indistinguishable from action -- the capitalisation that would have
 * identified it is simply gone. The opening phrase survives, so that is what this matches.
 *
 * Shots sit at the left margin like action and scene headings, so a false positive costs an action
 * line being called a shot. The list is therefore phrases that genuinely only open a shot -- no bare
 * `ON`, no `CUT` (a transition), nothing that could plausibly begin an ordinary sentence of action.
 */
const SHOT_OPENINGS: readonly string[] = [
  'close on',
  'close up on',
  'close up',
  'closeup',
  'angle on',
  'new angle',
  'reverse angle',
  'wide on',
  'wide shot',
  'insert',
  'pov',
  "character's pov",
  'aerial shot',
  'aerial view',
  'tracking shot',
  'crane shot',
  'push in on',
  'pull back to reveal',
  'back to scene',
  'series of shots',
  'montage',
  'split screen',
];

export function looksLikeShot(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return SHOT_OPENINGS.some(
    (opening) =>
      normalized === opening ||
      normalized.startsWith(`${opening} `) ||
      normalized.startsWith(`${opening}:`) ||
      normalized.startsWith(`${opening}-`),
  );
}

/**
 * Prose: contains lower-case letters and reads as a sentence.
 *
 * Used to recognise dialogue and action, which are the two kinds that are *not* conventionally
 * capitalised -- so this is the signal that says "whatever this is, it is not a cue, a slugline or a
 * transition".
 */
export function looksLikeProse(text: string): boolean {
  return /\p{Ll}/u.test(text);
}

export interface TextEvidence {
  readonly allCaps: boolean;
  readonly sceneHeading: boolean;
  readonly shot: boolean;
  readonly transition: boolean;
  readonly parenthetical: boolean;
  readonly characterCue: boolean;
  readonly prose: boolean;
  readonly characters: number;
}

export function readTextEvidence(text: string): TextEvidence {
  const trimmed = text.trim();
  return {
    allCaps: isAllCaps(trimmed),
    characterCue: looksLikeCharacterCue(trimmed),
    characters: trimmed.length,
    parenthetical: looksLikeParenthetical(trimmed),
    prose: looksLikeProse(trimmed),
    sceneHeading: looksLikeSceneHeading(trimmed),
    shot: looksLikeShot(trimmed),
    transition: looksLikeTransition(trimmed),
  };
}
