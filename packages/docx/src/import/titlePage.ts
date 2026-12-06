import { MAX_SCREENPLAY_TITLE_LENGTH, MAX_TITLE_PAGE_LINES } from '@finaler-draft/screenplay';

/**
 * Maps a document's non-body lines onto the canonical title page's named fields.
 *
 * **Why this is attempted at all, having previously been refused.** An earlier pass reported these
 * lines and assembled nothing, on the grounds that deciding which centred line is the author and
 * which is the credit needs a person. That reasoning was sound for the general case and wrong as a
 * blanket rule, because one part of a title page is not ambiguous at all: the **credit** line is a
 * fixed phrase from a closed set -- `written by`, `screenplay by`, `story by` -- and once it is
 * located, the lines around it are positionally determined. The title precedes it; the authors
 * follow it. That is a convention, not a guess.
 *
 * So the rule here is narrow by design: place what the conventions genuinely identify, and report
 * everything else as unplaced rather than filing it under a field it might not belong to. A line
 * this cannot confidently place is still shown to the writer, so nothing is lost silently -- the
 * previous pass's guarantee is kept, it is just no longer the only outcome.
 */

/**
 * The credit line's fixed phrases.
 *
 * Closed on purpose. These are the phrases that appear *alone on a line* between a title and an
 * author on screenplay title pages, and each is useless for anything else -- a line reading
 * `written by` is not a title, an author, or a line of action. `by` on its own is included because
 * it is common and equally unambiguous in this position.
 *
 * Matched after stripping case and surrounding punctuation, so `Written by`, `WRITTEN BY` and
 * `written by:` all land here. Both real FDX converters emit this line, differing only in case,
 * which is the evidence for normalizing rather than listing spellings.
 */
const CREDIT_PHRASES: ReadonlySet<string> = new Set([
  'by',
  'writtenby',
  'screenplayby',
  'screenplaywrittenby',
  'storyby',
  'teleplayby',
  'adaptedby',
  'createdby',
  'bookby',
  'basedonastoryby',
]);

/** A `source` line's opening. `Based on…` is the long-standing convention and nothing else uses it. */
const SOURCE_OPENING = /^based\s+(on|upon)\b/i;

/**
 * A `draftDate` line's shape: a draft designation, or a date-like line.
 *
 * **Both patterns were tightened after they misfiled real lines**, and the loosenings are worth
 * naming because each looked harmless:
 *
 * A bare month name matched `April`, `May` and `June` -- which are also ordinary given names, so
 * an author line reading `April Johnson` was a draft date. A month now has to sit next to a number
 * to count, which is what an actual date looks like.
 *
 * A bare four-digit year matched anything containing one, and is gone entirely: it added nothing a
 * real date pattern does not already cover, and claimed titles with a year in them.
 */
const DRAFT_DESIGNATION =
  /\b(draft|revision|revised|rev\.|polish|shooting\s+script|production\s+draft)\b/i;
const MONTH =
  'january|february|march|april|may|june|july|august|september|october|november|december';
const DATE_LIKE = new RegExp(
  [
    // 3/14/2026, 14-03-26
    String.raw`\b\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}\b`,
    // March 2026, March 14
    String.raw`\b(?:${MONTH})\s+\d{1,4}\b`,
    // 14 March
    String.raw`\b\d{1,2}\s+(?:${MONTH})\b`,
  ].join('|'),
  'i',
);

/** Lowercase alphanumerics only, so punctuation and case cannot hide a fixed phrase. */
function normalize(line: string): string {
  return line.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isCreditLine(line: string): boolean {
  return CREDIT_PHRASES.has(normalize(line));
}

/**
 * A contact block is one paragraph whose lines were separated by `w:br`, so it arrives as a single
 * line containing newlines -- which is exactly what distinguishes it from the separate paragraphs
 * every other field occupies. See `leadingOffset.ts`'s break handling for why those newlines exist.
 */
function isContactBlock(line: string): boolean {
  return line.includes('\n');
}

export interface AssembledTitlePage {
  readonly title?: string | undefined;
  readonly credit?: string | undefined;
  readonly authors?: string[] | undefined;
  readonly source?: string | undefined;
  readonly draftDate?: string | undefined;
  readonly contact?: string[] | undefined;
}

export interface TitlePageAssembly {
  readonly fields: AssembledTitlePage;
  /**
   * Lines the conventions above could not place, in document order. Reported so a writer can see
   * them and retype the ones that matter, rather than having them filed under a wrong field.
   */
  readonly unplacedLines: readonly string[];
}

/**
 * Splits non-body lines into title-page fields and leftovers.
 *
 * The walk is deliberately single-pass and order-sensitive, because the order *is* the evidence: a
 * line's meaning here comes from where it sits relative to the credit line, not from anything in
 * the line itself. Only the first of each single-valued field is taken -- a second line that looks
 * like a source is a leftover, not a replacement, since overwriting would silently discard the one
 * already found.
 */
export function assembleTitlePage(lines: readonly string[]): TitlePageAssembly {
  let title: string | undefined;
  let credit: string | undefined;
  let source: string | undefined;
  let draftDate: string | undefined;
  let contact: string[] | undefined;
  const authors: string[] = [];
  const unplacedLines: string[] = [];
  // Authors are the run of lines immediately following the credit line, so this records whether the
  // previous placed line was part of that run. A line that is placed elsewhere ends it.
  let collectingAuthors = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (line === '') continue;

    /*
     * **The title is claimed first, before any other rule gets to look at the line**, and that
     * ordering is load-bearing rather than incidental. A title page opens with its title -- that is
     * the most reliable convention on the page -- and testing the other patterns first let a title
     * be claimed by one of them: `FINALER DRAFT EXPORT TEST`, from a real converted file, was filed
     * as a draft date because it contains the word `DRAFT`, and the title then fell back to the
     * filename. Nothing but the first line can be the title, so nothing is given up by deciding it
     * here.
     */
    if (title === undefined && credit === undefined) {
      title = line.slice(0, MAX_SCREENPLAY_TITLE_LENGTH);
      continue;
    }

    if (isCreditLine(line)) {
      if (credit === undefined) {
        credit = line;
        collectingAuthors = true;
        continue;
      }
      collectingAuthors = false;
      unplacedLines.push(line);
      continue;
    }

    if (isContactBlock(line)) {
      collectingAuthors = false;
      const contactLines = line
        .split('\n')
        .map((part) => part.trim())
        .filter((part) => part !== '');
      if (contact === undefined && contactLines.length > 0) {
        contact = contactLines.slice(0, MAX_TITLE_PAGE_LINES);
        continue;
      }
      unplacedLines.push(...contactLines);
      continue;
    }

    if (SOURCE_OPENING.test(line)) {
      collectingAuthors = false;
      if (source === undefined) {
        source = line;
        continue;
      }
      unplacedLines.push(line);
      continue;
    }

    if (DRAFT_DESIGNATION.test(line) || DATE_LIKE.test(line)) {
      collectingAuthors = false;
      if (draftDate === undefined) {
        draftDate = line;
        continue;
      }
      unplacedLines.push(line);
      continue;
    }

    if (collectingAuthors) {
      if (authors.length < MAX_TITLE_PAGE_LINES) {
        authors.push(line);
        continue;
      }
      unplacedLines.push(line);
      continue;
    }

    // Everything reaching here -- a second pre-credit line, anything after the author run that no
    // convention identifies -- is a leftover, reported rather than filed under a guess.
    unplacedLines.push(line);
  }

  return {
    fields: {
      ...(authors.length > 0 ? { authors } : {}),
      ...(contact !== undefined ? { contact } : {}),
      ...(credit !== undefined ? { credit } : {}),
      ...(draftDate !== undefined ? { draftDate } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(title !== undefined ? { title } : {}),
    },
    unplacedLines,
  };
}
