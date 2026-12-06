import { useEffect, useId, useRef, type KeyboardEvent } from 'react';

/**
 * The confirmation step for a Word (`.docx`) import.
 *
 * A sibling of `FdxImportConfirmDialog`, not a reuse of it, and the reason is the content rather
 * than the chrome: **an FDX import reports what it left behind, and a DOCX import has to report
 * how much of it was guessed.** A Final Draft paragraph states its own type; a Word paragraph
 * states, at best, a style name, and often only its indentation. So the facts a writer needs before
 * committing are different ones -- how many blocks were decided by position, which styles went
 * unrecognized, what was set aside -- and squeezing them through props named for FDX's problem
 * would have made both dialogs harder to read than two honest ones.
 *
 * The modal shell is deliberately identical (`role="dialog"`, `aria-modal="true"`, Tab/Shift+Tab
 * focus trap, Escape to cancel), following `RestoreRevisionDialog` and `FdxImportConfirmDialog`
 * rather than introducing another dialog pattern.
 *
 * **Cancelling creates no screenplay.** This dialog makes no API call: `onCancel` only dismisses
 * it, and `onConfirm` is the one path that reaches `api.createScreenplay`.
 */
/**
 * Writer-facing names for the title-page fields the importer reports.
 *
 * The report uses the canonical field names, which are the model's vocabulary rather than a
 * writer's -- `draftDate` and `authors` are how the schema spells them, not how a person reads
 * them. A field with no entry here is shown as-is rather than hidden, so a field added to the
 * canonical title page cannot silently disappear from this list.
 */
const TITLE_PAGE_FIELD_LABELS: Readonly<Record<string, string>> = {
  authors: 'author',
  contact: 'contact details',
  credit: 'credit line',
  draftDate: 'draft date',
  source: 'source',
  title: 'title',
};

function formatFieldList(fields: readonly string[]): string {
  const labels = fields.map((field) => TITLE_PAGE_FIELD_LABELS[field] ?? field);
  if (labels.length === 1) return labels[0]!;
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]!}`;
}

export function DocxImportConfirmDialog({
  blockCount,
  filename,
  flattenedDualDialogueParagraphs,
  inferredFromPosition,
  onCancel,
  onConfirm,
  titlePageFields,
  truncated,
  unknownStyles,
  unplacedTitlePageLines,
}: {
  blockCount: number;
  filename: string;
  /**
   * Paragraphs that were simultaneous (dual) dialogue and are now sequential. The one deliberately
   * lossy thing this import does, so it is stated as a change to the script, not as a statistic.
   */
  flattenedDualDialogueParagraphs: number;
  /**
   * How many blocks were decided from indentation rather than from a style name or their own text.
   * The honest measure of how much of this import is inference, and the single most useful number
   * here: a writer who sees most of their script in this count knows to read it over.
   */
  inferredFromPosition: number;
  /**
   * Non-body lines that could not be placed on the title page -- a header, a note, a stray line.
   * Narrowed from "every non-body line" once the importer began assembling a title page: calling a
   * line that *was* imported "not imported" would be a false report.
   */
  unplacedTitlePageLines: readonly string[];
  /**
   * Which title-page fields the document itself supplied (`title`, `authors`, `credit`, `source`,
   * `draftDate`, `contact`). Empty when it carried no title page, in which case the import still
   * creates a blank one -- so this says what was *recovered*, never whether a title page exists.
   */
  titlePageFields: readonly string[];
  onCancel: () => void;
  onConfirm: () => void;
  /** True when the document was longer than this product's block limit and the rest were dropped. */
  truncated: boolean;
  /** Style names this importer does not know, with how many paragraphs used each. */
  unknownStyles: ReadonlyMap<string, number>;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const headingId = useId();

  useEffect(() => {
    dialogRef.current?.querySelector<HTMLElement>('button')?.focus();
  }, []);

  function focusableElements(): HTMLElement[] {
    return Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(
        'a[href], button, [tabindex]:not([tabindex="-1"])',
      ) ?? [],
    );
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key !== 'Tab') return;
    const elements = focusableElements();
    const first = elements[0];
    const last = elements[elements.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  const unknownStyleEntries = Array.from(unknownStyles.entries());

  return (
    <div className="dialog-overlay">
      <div
        aria-labelledby={headingId}
        aria-modal="true"
        className="dialog docx-import-confirm-dialog"
        onKeyDown={handleKeyDown}
        ref={dialogRef}
        role="dialog"
      >
        <h2 id={headingId}>Importing &ldquo;{filename}&rdquo;</h2>
        <p>
          Imported {blockCount} {blockCount === 1 ? 'block' : 'blocks'}.
        </p>
        {inferredFromPosition > 0 ? (
          <p>
            {inferredFromPosition} of them were identified by how far the text was indented, because
            the document did not label them. Scene headings, action and dialogue are usually right;
            check character names and parentheticals.
          </p>
        ) : (
          <p>
            Every element was labelled in the document itself, so none of them had to be guessed
            from indentation.
          </p>
        )}
        {flattenedDualDialogueParagraphs > 0 && (
          <p role="alert">
            This script has dialogue written in two columns, for characters speaking at once. This
            editor cannot show that yet, so those {flattenedDualDialogueParagraphs} lines were
            imported one after another instead — the words are all there, but they no longer say the
            characters speak simultaneously.
          </p>
        )}
        {titlePageFields.length > 0 ? (
          <p>
            Its title page came across too: {formatFieldList(titlePageFields)}. Check it over, since
            a title page says which line is which only by where it sits.
          </p>
        ) : (
          <p>This document had no title page, so a blank one was created for you to fill in.</p>
        )}
        {unplacedTitlePageLines.length > 0 && (
          <>
            <p>
              Not imported — lines that are not screenplay text and did not fit a title-page field:
            </p>
            <ul>
              {unplacedTitlePageLines.map((line, index) => (
                <li key={`${index}-${line}`}>{line}</li>
              ))}
            </ul>
          </>
        )}
        {unknownStyleEntries.length > 0 && (
          <>
            <p>
              These styles were not recognized, so those paragraphs were identified by their
              indentation instead:
            </p>
            <ul>
              {unknownStyleEntries.map(([name, count]) => (
                <li key={name}>
                  {count} {name}
                </li>
              ))}
            </ul>
          </>
        )}
        {truncated && (
          <p role="alert">
            This document is longer than this product can hold, so only the first {blockCount}{' '}
            blocks were imported.
          </p>
        )}
        <div className="dialog-actions">
          <button onClick={onCancel} type="button">
            Cancel
          </button>
          <button className="primary-button" onClick={onConfirm} type="button">
            Import anyway
          </button>
        </div>
      </div>
    </div>
  );
}
