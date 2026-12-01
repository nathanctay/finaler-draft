import { type ScreenplayElementKind } from '@finaler-draft/screenplay/pageFormat';

/**
 * Maps a WordprocessingML style id or display name onto a screenplay element kind.
 *
 * **This is the fast path, and when it applies it beats geometry outright.** A document whose
 * paragraphs are all styled carries its author's own answer to the question this importer is
 * otherwise inferring. One of the two FDX converters inspected produces exactly that: 39 styled
 * paragraphs whose ids are `SceneHeading`, `Action`, `Character`, `Dialogue`, `Parenthetical`,
 * `Transition` and `Shot` -- one-to-one with this project's own `ScreenplayElementKind`.
 *
 * Geometry is still measured for such a document, because a disagreement between the two is worth
 * surfacing rather than hiding. But where a style says `Dialogue`, nothing about indentation should
 * be allowed to overrule it.
 *
 * **Why names are normalized rather than matched literally.** The same element reaches us as
 * `SceneHeading`, `Scene Heading`, `scene-heading` and `SCENE HEADING` depending on who wrote the
 * file; `packages/fdx`'s own `FDX_TYPE_TO_BLOCK_TYPE` already has to handle `'Scene Heading'` with a
 * space. Normalizing to lowercase alphanumerics collapses all of those without needing an entry per
 * spelling, and leaves the table listing genuine *synonyms* rather than typography.
 */

/** Lowercase, alphanumerics only -- so `Scene Heading`, `SceneHeading` and `scene_heading` agree. */
function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Style names that mean a screenplay element.
 *
 * Entries come from three evidenced sources, not invention: the style ids in the real Screenweaver
 * conversion; `packages/fdx`'s established `FDX_TYPE_TO_BLOCK_TYPE`, so the two importers agree
 * about what a name means; and the handful of long-standing alternative names for the same elements
 * (`slugline` for a scene heading, `speaker` for a character cue) that screenwriting tools have used
 * for decades.
 *
 * `general` maps to `action` for exactly the reason `packages/fdx/src/import.ts` records at length:
 * it is Final Draft's ordinary plain paragraph, carries action's own indent, and renders
 * identically -- so mapping it is faithful rather than a guess, and refusing it made real imports
 * fail.
 */
const STYLE_NAME_TO_KIND: ReadonlyMap<string, ScreenplayElementKind> = new Map([
  ['sceneheading', 'scene_heading'],
  ['slugline', 'scene_heading'],
  ['slug', 'scene_heading'],
  ['heading', 'scene_heading'],
  ['action', 'action'],
  ['general', 'action'],
  ['description', 'action'],
  ['character', 'character'],
  ['characterv', 'character'],
  ['speaker', 'character'],
  ['cue', 'character'],
  ['dialogue', 'dialogue'],
  ['dialog', 'dialogue'],
  ['speech', 'dialogue'],
  ['parenthetical', 'parenthetical'],
  ['paren', 'parenthetical'],
  ['wryly', 'parenthetical'],
  ['transition', 'transition'],
  ['shot', 'shot'],
]);

/**
 * Style names that are real and recognized but are **not** screenplay body content.
 *
 * Distinguished from "unrecognized" deliberately. A `TitlePage` paragraph is not a failure of
 * inference -- it is a title page, which this importer's caller handles separately or drops, and
 * reporting it as "unknown" would invite a writer to map it onto an element kind where it does not
 * belong. `Normal` and `TableNormal` are Word's own defaults and carry no information at all, which
 * is a third thing again: they mean "fall through to geometry", not "skip".
 */
const NON_BODY_STYLE_NAMES: ReadonlySet<string> = new Set([
  'titlepage',
  'title',
  'subtitle',
  'author',
  'byline',
  'credit',
  'source',
  'draftdate',
  'contact',
  'header',
  'footer',
  'pagenumber',
  'scenenumber',
  'note',
  'comment',
  'footnotetext',
  'endnotetext',
  'toc',
]);

/**
 * Style names that mean "this style says nothing" -- Word's defaults and its own heading ladder.
 *
 * `Heading1`..`Heading6` are included because they are Word's structural headings, not screenplay
 * elements, and a document that uses them for scene headings is indistinguishable from one that uses
 * them for anything else. Falling through to geometry and text is more honest than guessing that
 * `Heading1` means a slugline.
 */
const UNINFORMATIVE_STYLE_NAMES: ReadonlySet<string> = new Set([
  'normal',
  'tablenormal',
  'default',
  'defaultparagraphfont',
  'standard',
  'bodytext',
  'plaintext',
  'nospacing',
  'heading1',
  'heading2',
  'heading3',
  'heading4',
  'heading5',
  'heading6',
]);

export type StyleVerdict =
  /** The style names a screenplay element. */
  | { readonly kind: 'element'; readonly element: ScreenplayElementKind }
  /** Recognized, but not body content -- a title page line, a header, a note. */
  | { readonly kind: 'nonBody'; readonly name: string }
  /** A real style that carries no classification information; fall through to other evidence. */
  | { readonly kind: 'uninformative' }
  /** A style this table does not know. Worth showing a writer rather than guessing. */
  | { readonly kind: 'unknown'; readonly name: string };

/**
 * Classifies a style by id, falling back to its display name.
 *
 * Both are consulted because they disagree in practice: a style whose id is `Style17` can have the
 * display name `Dialogue`, which is the only readable signal in such a file.
 */
export function classifyStyleName(
  styleId: string | undefined,
  displayName?: string | undefined,
): StyleVerdict {
  for (const candidate of [styleId, displayName]) {
    if (candidate === undefined) continue;
    const normalized = normalize(candidate);
    if (normalized === '') continue;
    const element = STYLE_NAME_TO_KIND.get(normalized);
    if (element) return { element, kind: 'element' };
    if (NON_BODY_STYLE_NAMES.has(normalized)) return { kind: 'nonBody', name: candidate };
    if (UNINFORMATIVE_STYLE_NAMES.has(normalized)) return { kind: 'uninformative' };
  }
  const name = styleId ?? displayName;
  return name === undefined ? { kind: 'uninformative' } : { kind: 'unknown', name };
}
