import { unzipSync, type UnzipFileInfo } from 'fflate';

/**
 * Pulls the three WordprocessingML parts this importer reads out of a `.docx`, with the guards a
 * zip deserves.
 *
 * **A `.docx` is a zip, and that is a second attack surface on top of the XML inside it.** The XML
 * reader (`@finaler-draft/xml-parse`) already bounds source length, nesting depth and element count,
 * and rejects DOCTYPE declarations -- but every one of those bounds is applied to text that has
 * already been decompressed. A 50 KB archive can inflate to gigabytes, and a parser that is careful
 * about XML and careless about the container has simply moved the problem one layer out.
 *
 * So the limits here are enforced on the archive's own declared sizes, **before** anything is
 * inflated. `fflate`'s `filter` runs ahead of decompression and is handed each entry's
 * `originalSize`, which is what makes that possible rather than aspirational.
 *
 * **Path traversal is not a concern here and it is worth saying why**, so nobody later assumes it
 * was overlooked: nothing in this module writes to the filesystem, and entries are matched against
 * an exact allowlist of three names rather than joined onto a path. An entry called
 * `../../etc/passwd` is simply not in the allowlist.
 */

/**
 * The parts read, by exact name.
 *
 * Exact names rather than a relationship walk through `_rels/.rels` and `[Content_Types].xml`. All
 * five real documents inspected while building this layer -- three hand-typed in Word, two from
 * different FDX converters -- use exactly these names, which is the evidence for the shortcut
 * rather than an assumption behind it. A document that names its main part something else is
 * rejected with a clear error instead of being silently misread, and resolving the relationship
 * properly is recorded as a follow-up in `progress/docx-import-indentation.md`.
 */
export const DOCUMENT_PART = 'word/document.xml';
export const STYLES_PART = 'word/styles.xml';
export const SETTINGS_PART = 'word/settings.xml';

const WANTED_PARTS: readonly string[] = [DOCUMENT_PART, STYLES_PART, SETTINGS_PART];

/**
 * Largest archive this will open, in bytes.
 *
 * A feature-length screenplay's `.docx` is comfortably under a megabyte -- the five real samples
 * ranged from 4 KB to 150 KB. 32 MB leaves room for a document carrying embedded fonts or images
 * (which this importer ignores but does not refuse) while still being far below anything that could
 * exhaust memory.
 */
export const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;

/**
 * Largest single part this will inflate, in bytes. Checked against the entry's declared
 * `originalSize` before decompression.
 *
 * `word/document.xml` is the big one. The 150 KB samples held roughly 200 KB of XML; 64 MB is
 * generous for a very long screenplay with heavy revision markup and still bounded.
 */
export const MAX_PART_BYTES = 64 * 1024 * 1024;

/**
 * Largest ratio of inflated to compressed size tolerated for a single entry.
 *
 * XML compresses extremely well -- the samples sit around 10:1 -- so the bound has to be generous
 * to avoid rejecting ordinary documents. 500:1 is far above anything real XML achieves and far
 * below what a deliberate bomb needs (those reach 1000:1 and beyond on repeated single bytes).
 * Entries with a declared compressed size of zero are exempt, because a stored (uncompressed) entry
 * has no meaningful ratio.
 */
export const MAX_COMPRESSION_RATIO = 500;

export type DocxArchiveErrorCode =
  | 'archive_too_large'
  | 'not_a_zip'
  | 'part_too_large'
  | 'suspicious_compression'
  | 'missing_document_part';

export class DocxArchiveError extends Error {
  readonly code: DocxArchiveErrorCode;

  constructor(code: DocxArchiveErrorCode, message: string) {
    super(message);
    this.name = 'DocxArchiveError';
    this.code = code;
  }
}

export interface DocxParts {
  /** `word/document.xml`, always present -- its absence is an error, not an empty string. */
  readonly document: string;
  /** `word/styles.xml`. Absent in documents that define no styles. */
  readonly styles: string | undefined;
  /**
   * `word/settings.xml`. **Genuinely absent in the wild**: one of the two FDX converters inspected
   * omits it entirely, which is why `w:defaultTabStop` has to have a documented fallback rather
   * than being assumed present.
   */
  readonly settings: string | undefined;
}

/**
 * `fflate` hands the filter each entry before inflating it, so this is where the size and ratio
 * bounds are enforced. Throwing from inside the filter aborts the unzip rather than letting a
 * hostile entry through and checking afterwards.
 */
function makeFilter(): (file: UnzipFileInfo) => boolean {
  return (file) => {
    if (!WANTED_PARTS.includes(file.name)) return false;
    if (file.originalSize > MAX_PART_BYTES) {
      throw new DocxArchiveError(
        'part_too_large',
        `${file.name} declares ${file.originalSize} bytes, above the ${MAX_PART_BYTES}-byte limit for a single part.`,
      );
    }
    if (file.size > 0 && file.originalSize / file.size > MAX_COMPRESSION_RATIO) {
      throw new DocxArchiveError(
        'suspicious_compression',
        `${file.name} inflates ${Math.round(file.originalSize / file.size)}:1, above the ${MAX_COMPRESSION_RATIO}:1 limit.`,
      );
    }
    return true;
  };
}

const utf8 = new TextDecoder('utf-8', { fatal: false });

export function readDocxParts(archive: Uint8Array): DocxParts {
  if (archive.byteLength > MAX_ARCHIVE_BYTES) {
    throw new DocxArchiveError(
      'archive_too_large',
      `The file is ${archive.byteLength} bytes, above the ${MAX_ARCHIVE_BYTES}-byte limit.`,
    );
  }

  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(archive, { filter: makeFilter() });
  } catch (error) {
    // A guard this module threw is already the right error; anything else means the bytes are not
    // a zip this library can read, which is the one case worth rewording for a human.
    if (error instanceof DocxArchiveError) throw error;
    throw new DocxArchiveError(
      'not_a_zip',
      'The file could not be read as a .docx archive. It may be a different format, or damaged.',
    );
  }

  const document = entries[DOCUMENT_PART];
  if (!document) {
    throw new DocxArchiveError(
      'missing_document_part',
      `The archive contains no ${DOCUMENT_PART}, so it is not a Word document this importer can read.`,
    );
  }

  const styles = entries[STYLES_PART];
  const settings = entries[SETTINGS_PART];
  return {
    document: utf8.decode(document),
    settings: settings ? utf8.decode(settings) : undefined,
    styles: styles ? utf8.decode(styles) : undefined,
  };
}
