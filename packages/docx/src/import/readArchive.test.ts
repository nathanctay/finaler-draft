import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  DOCUMENT_PART,
  DocxArchiveError,
  MAX_ARCHIVE_BYTES,
  MAX_COMPRESSION_RATIO,
  MAX_PART_BYTES,
  readDocxParts,
  SETTINGS_PART,
  STYLES_PART,
} from './readArchive.js';

/**
 * A `.docx` is a zip, so these tests are mostly about the container being hostile rather than the
 * XML being malformed. The XML reader has its own bounds; every one of them applies to text that has
 * already been decompressed, which is why the archive needs bounds of its own.
 */

function archive(entries: Record<string, string>): Uint8Array {
  const payload: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(entries)) payload[name] = strToU8(content);
  return zipSync(payload);
}

describe('readDocxParts', () => {
  it('reads the three parts it cares about', () => {
    const parts = readDocxParts(
      archive({
        [DOCUMENT_PART]: '<w:document/>',
        [SETTINGS_PART]: '<w:settings/>',
        [STYLES_PART]: '<w:styles/>',
      }),
    );
    expect(parts.document).toBe('<w:document/>');
    expect(parts.styles).toBe('<w:styles/>');
    expect(parts.settings).toBe('<w:settings/>');
  });

  it('accepts a document with no styles and no settings', () => {
    // Both are genuinely absent in the wild: one FDX converter ships no settings.xml at all.
    const parts = readDocxParts(archive({ [DOCUMENT_PART]: '<w:document/>' }));
    expect(parts.styles).toBeUndefined();
    expect(parts.settings).toBeUndefined();
  });

  it('ignores every other entry, including ones with traversal-shaped names', () => {
    // Nothing here writes to disk and parts are matched against an exact allowlist, so a traversal
    // name is simply not selected. Asserted so that property is not quietly lost later.
    const parts = readDocxParts(
      archive({
        '../../etc/passwd': 'root:x:0:0',
        [DOCUMENT_PART]: '<w:document/>',
        'word/media/image1.png': 'not really a png',
        'word/theme/theme1.xml': '<theme/>',
      }),
    );
    expect(parts.document).toBe('<w:document/>');
  });

  it('refuses an archive with no document part', () => {
    expect(() => readDocxParts(archive({ [STYLES_PART]: '<w:styles/>' }))).toThrow(
      expect.objectContaining({ code: 'missing_document_part' }) as Error,
    );
  });

  it('refuses bytes that are not a zip', () => {
    const notAZip = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    expect(() => readDocxParts(notAZip)).toThrow(DocxArchiveError);
    try {
      readDocxParts(notAZip);
    } catch (error) {
      expect((error as DocxArchiveError).code).toBe('not_a_zip');
    }
  });

  it('refuses an archive above the byte limit without reading it', () => {
    const tooBig = new Uint8Array(MAX_ARCHIVE_BYTES + 1);
    try {
      readDocxParts(tooBig);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as DocxArchiveError).code).toBe('archive_too_large');
    }
  });

  it('refuses a part that inflates at an implausible ratio', () => {
    /*
     * A zip bomb in miniature: a megabyte of zeros compresses to almost nothing, so the ratio is
     * enormous while the inflated size stays under the per-part limit. That isolates the ratio
     * guard -- an earlier version of this test accepted *either* error code and therefore still
     * passed when the per-part guard was deleted, which is exactly the kind of test that looks like
     * coverage and is not.
     */
    const bomb = zipSync({ [DOCUMENT_PART]: new Uint8Array(1024 * 1024) });
    try {
      readDocxParts(bomb);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as DocxArchiveError).code).toBe('suspicious_compression');
    }
  });

  /*
   * **These two tests are slow by construction, and need a timeout above the 5s default.**
   *
   * The guard reads an entry's *declared* `originalSize` out of the zip header, so a fixture that
   * exercises it has to genuinely declare more than `MAX_PART_BYTES` -- 64 MB. There is no cheaper
   * way to build one: a stored (uncompressed) entry that large would trip `MAX_ARCHIVE_BYTES`
   * first and the test would pass for the wrong reason, and forging the header's size fields would
   * trade a slow test for one no reviewer can check.
   *
   * Measured, not guessed: 3307ms and 3313ms on an idle developer machine under `--coverage`, which
   * is 66% of the default 5000ms budget. Raw `zipSync` of the same buffer is ~700ms, so the rest is
   * v8 coverage instrumentation. On a two-core CI runner with four package suites in parallel, that
   * margin is gone -- these two tests timed out on `main` in run 48202400821 and again on the
   * error-logging branch, in a package neither change touched. The default is simply the wrong
   * budget for this fixture; it was passing on hardware luck.
   */
  const HEAVY_FIXTURE_TIMEOUT_MS = 30_000;

  it(
    'refuses a part whose declared inflated size exceeds the per-part limit',
    () => {
      // Checked ahead of the ratio guard, so this pins the per-part bound on its own.
      const huge = zipSync({ [DOCUMENT_PART]: new Uint8Array(MAX_PART_BYTES + 1) });
      try {
        readDocxParts(huge);
        expect.unreachable('should have thrown');
      } catch (error) {
        expect((error as DocxArchiveError).code).toBe('part_too_large');
      }
    },
    HEAVY_FIXTURE_TIMEOUT_MS,
  );

  it(
    'never even considers an entry it does not want, however large that entry is',
    () => {
      /*
       * The filter rejects by name *before* any size or ratio check, so an enormous embedded font
       * or image is irrelevant rather than fatal -- and is never decompressed. Asserting success
       * here is what catches a filter that stopped filtering: with the name check removed, this
       * archive's unrelated entry trips the per-part guard and the call throws.
       */
      const withHugeExtra = zipSync({
        [DOCUMENT_PART]: strToU8('<w:document/>'),
        'word/media/enormous.bin': new Uint8Array(MAX_PART_BYTES + 1),
      });
      expect(readDocxParts(withHugeExtra).document).toBe('<w:document/>');
    },
    HEAVY_FIXTURE_TIMEOUT_MS,
  );

  it('accepts the compression ratio ordinary XML achieves', () => {
    // Real samples sit near 10:1, far under the limit. A bound tight enough to catch a bomb but
    // tight enough to reject real documents would be useless, so this pins the other side of it.
    const repetitive = `<w:document>${'<w:p><w:r><w:t>line</w:t></w:r></w:p>'.repeat(2000)}</w:document>`;
    const parts = readDocxParts(archive({ [DOCUMENT_PART]: repetitive }));
    expect(parts.document.length).toBe(repetitive.length);
    expect(MAX_COMPRESSION_RATIO).toBeGreaterThan(100);
  });
});
