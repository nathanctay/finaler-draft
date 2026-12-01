# Scope: DOCX import -- parsing and classification

Branch: `feature/docx-import-parser`
Worktree: `~/Documents/finaler-draft-worktrees/docximport`
Base: `origin/main` @ `34e75d7`

The indentation layer this builds on shipped in PR #90; its own record is
`progress/docx-import-indentation.md`, which remains the account of that slice and of the five real
documents it was validated against.

The indentation layer shipped in PR #90. This slice adds the two layers either side of it: reading a
real `.docx`, and deciding what each paragraph is.

### The XML parser was extracted, not duplicated

`packages/xml-parse` is new and holds the hardened reader that was `packages/fdx/src/xmlParser.ts`:
source-length, nesting-depth and element-count bounds, plus DOCTYPE rejection. DOCX import needs the
same guarantees, and the alternatives were both bad -- duplicating a parser whose entire value is its
hardening, or making `packages/docx` depend on `packages/fdx`, which would say something false about
how the two formats relate.

`packages/fdx/src/xmlParser.ts` is now a **re-export shim** keeping the FDX-flavoured names
(`parseFdxXml`, `MAX_FDX_*`, `FdxXmlError`). That was the point: FDX's own 127 tests ran unchanged
against the moved implementation and passed immediately, including `import.test.ts`'s
`vi.doMock('./xmlParser.js', ...)`, which mocks by module path and would have broken silently if the
shim had not preserved it.

Two things the move surfaced. The error **class** `FdxXmlError` was missed by a first pass that
renamed only its code type -- caught by the build, not by a test. And one test in the moved file reads
a real Final Draft reference fixture, which makes it an FDX test that happens to use the parser; it
went back to `packages/fdx`, where it now doubles as an end-to-end check that the shim reaches a
working implementation rather than merely that the names line up.

### A zip is a second attack surface

Every bound the XML reader enforces applies to text that has **already been decompressed**, so
`readArchive.ts` bounds the container: total archive size, per-part inflated size, and compression
ratio -- all checked against the entry's declared sizes inside `fflate`'s `filter`, which runs
_before_ decompression. A 50 KB archive that inflates to gigabytes never gets inflated.

Path traversal is not a concern and the test says so explicitly rather than leaving it to be assumed:
nothing writes to the filesystem, and parts are matched against an exact three-name allowlist, so an
entry called `../../etc/passwd` is simply never selected.

### Classification: style, then text, then position

The ordering is the design. **Style first**, because a styled document carries its author's own
answer. **Text second**, because it is the only thing that can separate the three kinds sharing the
left margin. **Position last** -- not because it is weak but because it is _relative_: the two FDX
converters placed dialogue at 1.0in and 1.403in, so a position means "further right than that one",
never a number.

Clusters are labelled from the **consensus of their members' text** rather than by rank, because
rank assumes a cluster count and the samples disagree about geometry entirely. A paragraph whose own
text is unambiguous still overrides its cluster -- a bracketed line is a parenthetical wherever it
sits.

### The sequence pass, which one real file forced

The tab-indented sample tabs its cues and parentheticals but leaves **dialogue at the left margin**.
There, dialogue is geometrically identical to action _and_ textually identical to it -- both are
prose -- so 31 of that document's lines classified as action.

The one thing that separates them is order: **dialogue follows a cue, and nothing else does.** The
sequence pass revisits only paragraphs that fell through to `action` by `fallback`, only directly
after a cue (or a parenthetical that itself followed a cue), stepping over blanks because converters
litter them between every element.

It is worth recording that `classifyAtLeftMargin` had carried a comment referring to "the sequence
pass below" **before any such pass existed** -- a promise in a comment that nothing kept. The file is
now honest either way: the pass exists, and the comment that over-claimed has been corrected.

### What the five real documents now produce

All three Word samples -- the same screenplay indented by tabs, by margins, and by spaces -- classify
**identically**: 8 scene headings, 11 action, 31 character, 31 dialogue, 16 parenthetical, 8
transition. Three different mechanisms, three different geometries, one answer.

The two FDX conversions agree on everything recoverable: 6 scene headings, 9 character, 9 dialogue,
3 parenthetical, 3 transition, 3 shot. They differ only in `action` (3 vs 6), because the second
converter **flattened dual dialogue** into a single paragraph reading
`ADA You made it. MILES The train was late.` -- information destroyed in the file, not lost by this
importer.

`shot` detection needed its own signal for the same reason: Screenweaver keeps
`CLOSE ON THE ARRIVAL CLOCK` as a `Shot` style, while the other converter emits
`CLOSE ON the arrival clock` with no style and mixed case. Capitals cannot identify it; the opening
phrase survives, so `looksLikeShot` matches that instead.

### Verification

| Check                                      | Result                                  |
| ------------------------------------------ | --------------------------------------- |
| `pnpm lint` / `typecheck` / `format:check` | exit 0                                  |
| `@finaler-draft/docx`                      | **192 passed**                          |
| `@finaler-draft/xml-parse`                 | 32 passed                               |
| `@finaler-draft/fdx`                       | 100 passed (94 original + 6 shim tests) |
| `apps/web`                                 | 1358 passed, run alone                  |

**Note on `apps/web`.** In a full `pnpm test` under load 13, three of its tests failed on 5000ms
timeouts after 49, 56 and 106 seconds of wall clock. This branch touches zero files in `apps/web`,
and the suite passes 1358/1358 when run alone. That is starvation, not a regression -- the same
pattern this repo has now produced three times, and the duration is what distinguishes it.

### Mutations

Twenty applied singly across this slice, each reverted after, every one confirmed to fail a named
test. Highlights: ignoring the style fast path (2), labelling every indented cluster dialogue (2),
dropping the character-cue length bound (1), stopping style-name normalization (7), skipping the
sequence pass (3), and each of the three archive guards individually (1 each).

**Three of my own tests were vacuous and were fixed.** A zip-bomb test that accepted _either_
guard's error code still passed when one guard was deleted -- split into two tests that each pin one.
A traversal test that never asserted other entries go _un-inflated_. And a sequence test using a
slugline, which the `element === 'action'` check already excluded, so the `basis === 'fallback'`
guard it was meant to cover was never exercised; replaced with a styled `Action` paragraph following
a cue, which is the case that actually needs the guard.

### What remains unverified or unbuilt

- **No confirmation UI.** Clusters, labels, confidences and unknown style names are all reported for
  one, but nothing presents them.
- **Nothing converts a classification into screenplay blocks yet**, so this still cannot complete an
  import.
- **Dual dialogue is detected but not reconstructed.** Table-cell paragraphs are classified and
  marked, not assembled into the paired structure the canonical model has.
- **Part names are matched exactly** rather than resolved through `_rels/.rels`. All five samples use
  the conventional names; a document that does not is refused with a clear error.
- **`w:firstLine` with `w:hanging`** precedence is still unverified against a real document.
- The shot-opening list, the cue length bound (38), and the cluster tolerance (360 twips) are
  reasoned from the specification and five documents, not tuned against a corpus.
