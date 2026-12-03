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
3 parenthetical, 3 transition, 3 shot. They differ only in `action` (3 vs 6), and the reason was
worth running down rather than assuming.

An earlier revision of this document said the second converter had "destroyed" the dual dialogue by
flattening it into one paragraph. **That was wrong, and reading the actual paragraph window
disproved it.** That converter emits each exchange _twice_: once run-together as
`ADA You made it. MILES The train was late.` at offset 0, and then again immediately after as proper
sequential paragraphs -- `ADA` at 3880, `You made it.` at 2020, `MILES`, `The train was late.`. So
the three extra `action` blocks are a redundant copy, not a loss.

Nothing is done about that redundancy on purpose. Detecting it would mean deleting an action
paragraph because it resembles dialogue nearby, and a heuristic with that shape will eventually eat
a legitimate line of action. A redundant paragraph a writer can delete in one keystroke beats a
missing one they have to notice first.

The useful consequence is a consistency result: flattening the first converter's table produces
exactly the sequential form the second converter emits natively, so both files import to equivalent
screenplays -- differing only in that redundant paragraph and in scene numbers, which only the
Screenweaver conversion carries at all.

`shot` detection needed its own signal for the same reason: Screenweaver keeps
`CLOSE ON THE ARRIVAL CLOCK` as a `Shot` style, while the other converter emits
`CLOSE ON the arrival clock` with no style and mixed case. Capitals cannot identify it; the opening
phrase survives, so `looksLikeShot` matches that instead.

### Assembly into blocks

`assembleBlocks.ts` turns classified paragraphs into canonical blocks, and is deliberately the
dullest file in the slice: every judgement has already been made by the time a paragraph reaches it.
It owns only the three things that need the whole sequence in hand.

**Scene numbers are lifted out of the text into their own field.** Both FDX converters that emit
them at all put the number inside the text (`1  INT. UNION STATION - NIGHT`), while the canonical
model has a `sceneNumber` field and `packages/fdx/src/import.ts` populates it from Final Draft's own
attribute. Leaving it embedded would make one screenplay import two different ways depending on
which format it arrived in, and would put a number into text the renderer draws separately. Only a
leading number is taken, only when text remains after it, and only when it fits
`MAX_SCENE_NUMBER_LENGTH` -- the last two guards each exist because violating them produces a block
the schema rejects.

**Title-page lines are reported, not assembled.** `nonBodyLines` hands back the lines in document
order and stops there. The canonical title page has named fields (title, credit, author, source,
draft date, contact) and the real files offer no marker distinguishing which centred line is which
-- `FINALER DRAFT EXPORT TEST` / `written by` / `A Test Author` is legible to a person and not to a
rule. Guessing would file someone's name under "source". This needs the confirmation UI, and is
listed below as unbuilt rather than quietly approximated.

**Dual dialogue is flattened, on the owner's explicit decision.** The marking is detected and
preserved, but the cells are emitted in reading order -- left column then right -- so simultaneous
speech becomes sequential. The alternative was worse: `packages/layout` throws `UnsupportedBlockError`
on a `dual_dialogue` block because its column geometry is unspecified, and the editor opens any
screenplay containing one read-only with a banner. Importing faithfully would have produced documents
the writer cannot edit. `flattenedDualDialogueParagraphs` counts what was flattened so the loss is
reported rather than discovered; the marking survives in the classification, so the slice that
settles the geometry can reconstruct these without re-deriving anything.

**A bug here was found by that count reading zero.** The Screenweaver file has twelve table-cell
paragraphs, and reported `flattenedDual=0`. The style fast path in `classify.ts` returned
`excluded: undefined` unconditionally and ran _before_ the table check, so in a styled document --
the only kind where dual dialogue is reliably detectable, since a converter that emits a two-column
table also emits style ids -- cell content was never marked. The one deliberately lossy step of the
import was silent in exactly the documents where it happens. Being in a table cell is orthogonal to
how the element was decided, so the style branch now sets the marking too; the file reports
`flattenedDual=12`, and a test pins it.

### Verification

| Check                                      | Result                                  |
| ------------------------------------------ | --------------------------------------- |
| `pnpm lint` / `typecheck` / `format:check` | exit 0                                  |
| `@finaler-draft/docx`                      | **217 passed**, 96.32% stmts            |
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

**Eight more were applied to the assembler**, each reverted after: dropping the `tableCell`
marking from the style fast path (the bug above), never lifting a scene number, removing the
empty-text guard, removing the scene-number length guard, never incrementing the flattened count,
not skipping blanks, not reporting non-body lines, and removing the root-block cap. All eight fail a
named test.

**A fourth vacuous test was caught by that run and fixed.** The empty-text guard mutation
_survived_: the test asserted on `'42'`, which never matches the pattern at all -- it needs a
separator after the digits -- so it passed through the no-match branch and left the guard it claimed
to cover untested. `'42.'` is the input that reaches the guard, and with it the mutation is caught.

**Three of my own tests were vacuous and were fixed.** A zip-bomb test that accepted _either_
guard's error code still passed when one guard was deleted -- split into two tests that each pin one.
A traversal test that never asserted other entries go _un-inflated_. And a sequence test using a
slugline, which the `element === 'action'` check already excluded, so the `basis === 'fallback'`
guard it was meant to cover was never exercised; replaced with a styled `Action` paragraph following
a cue, which is the case that actually needs the guard.

### The CI failure, and what it exposed

The first push of this slice failed `checks`. The cause was mine and it was not in the import code
at all: the root `package.json` keeps **three hand-maintained, explicitly ordered chains of
per-package builds** -- `build:packages`, `build`, and `typecheck` -- and extracting
`@finaler-draft/xml-parse` meant adding it to all three. I added it to two. `typecheck` went
`layout -> xml-escape -> fdx`, so `fdx`'s `tsc` ran before `xml-parse/dist` existed, and reported
`TS2307: Cannot find module '@finaler-draft/xml-parse'` plus eleven `TS7006` implicit-`any` errors
downstream of it, where `parseXml` degraded to `any` under `noImplicitAny`.

**It passed locally because `packages/xml-parse/dist` was already on disk** from an earlier manual
build. The gate was green on a stale artifact and I reported it as a passing gate. Reproducing it
now requires deleting every `dist` first, which is what a CI runner's fresh clone does for free:

```
find apps packages -maxdepth 2 -name dist -type d -exec rm -rf {} +
```

That reproduced all 13 errors exactly, and the one-line fix brings the three chains back into
agreement -- `xml-parse` sits at the same position, before `xml-escape`, in each.

**The structural problem is still there**, and this is the third time this class of bug has cost a
cycle in this repo (a service whose build did not produce its own start entry; a Railway config
nothing typechecks). Three duplicate ordered lists must stay in sync by hand, and nothing checks
that they do. pnpm already resolves workspace build order topologically, so the chains are
reproducing by hand something the tool does correctly -- but replacing them touches how production
deploys are built, so it is written down here as a recommendation rather than done inside an import
slice.

**Six of the ten CI gates had never run.** The job died at step four, and locally I had only run
`lint`, `typecheck`, `format:check` and the unit suites. All ten now pass, run in CI's own order
(`test:integration` and `test:coverage` both need the package `dist` trees that `typecheck` builds,
so running them against a wiped tree fails for a reason that has nothing to do with the code):
`format:check`, `lint`, `typecheck`, `test:integration` (12 + 147 + 33), the migration-drift check
(`No schema changes`), `test:coverage`, `build`, `check:bundle-budget`, `test:system` (126), and
`test:system:persistence` (41). The DB-gated gates ran against a throwaway container on **55432**,
never the dev database on 5432.

### The entry point had no tests, and finding that found two more things

`pnpm test:coverage` passed, but its per-file report showed `analyze.ts` at **0%** -- the import
feature's only entry point, the function that threads arguments between all five stages, carried by
the aggregate up to a passing 93.59%. It had only ever been exercised by probe scripts in a
scratchpad directory, which is to say by nothing that survives.

`analyze.test.ts` covers it by **round-tripping this package's own export**: `screenplayToDocx`
produces real `.docx` bytes and the importer reads them back. That is both a composition test and a
real workflow -- export a screenplay, edit it in Word, import it again. `analyze.ts` is now at 100%
and the package aggregate rose to 96.32% statements / 94.09% branches.

Writing it turned up two things:

**Our own export did not round-trip its scene numbers.** WordprocessingML has no structural
equivalent to FDX's `Number` attribute, so `documentXml.ts` appends the number as a trailing run --
`INT. KITCHEN - DAY  (scene 12A)` -- deliberately, to avoid dropping it. Sound for export. But the
importer only lifted a _leading_ number, which is what the two FDX converters emit, so exporting a
numbered screenplay and importing it again welded `(scene 12A)` into the heading text permanently
and left the field empty. Our own export was the one producer whose round trip we could not survive.
`splitSceneNumber` now recognizes both positions, leading preferred; the trailing pattern requires
the literal word `scene` so that a heading ending `(CONTINUOUS)` is untouched.

**One of the new tests was wrong, and the type checker caught what vitest could not.** It passed
`author: '...'` to a title page whose canonical field is `authors: string[]`. Vitest does not
typecheck, so the test ran and failed with what looked like an export bug dropping the author line.
It was not: the export never received an author. `tsc` names it exactly -- `TS2561 ... Did you mean
to write 'authors'?` -- and the package's `include: ["src"]` covers test files, which was verified
by reintroducing the error rather than assumed. Had that test been pushed as written, it would have
been a second CI failure.

### What remains unverified or unbuilt

- **No confirmation UI.** Clusters, labels, confidences and unknown style names are all reported for
  one, but nothing presents them.
- **Title pages are reported, not assembled.** `nonBodyLines` carries the lines; mapping them onto
  the canonical title page's named fields needs a writer to confirm which line is which.
- **Dual dialogue is flattened, not reconstructed.** Decided deliberately (above) and counted, but a
  writer's simultaneous speech still becomes sequential until `packages/layout` has the column
  geometry.
- **No import entry point is wired up.** Blocks are assembled and schema-valid, but nothing in the
  API or the editor calls this yet, so a user still cannot import a `.docx`.
- **Part names are matched exactly** rather than resolved through `_rels/.rels`. All five samples use
  the conventional names; a document that does not is refused with a clear error.
- **`w:firstLine` with `w:hanging`** precedence is still unverified against a real document.
- The shot-opening list, the cue length bound (38), and the cluster tolerance (360 twips) are
  reasoned from the specification and five documents, not tuned against a corpus.
