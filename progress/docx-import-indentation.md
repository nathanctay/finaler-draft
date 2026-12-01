# Scope: DOCX import, indentation inference

Branch: `feature/docx-import-indentation`
Worktree: `~/Documents/finaler-draft-worktrees/docximport`
Base: `origin/main` @ `2af6578`

## What this slice is, and what it deliberately is not

The owner asked about DOC/DOCX import and named the hard part himself: inferring a paragraph's
element kind from how it is styled and indented. He then raised the sharper version of it -- a
writer may indent by adjusting a margin, by pressing Tab, or by typing spaces, and by a slightly
different amount than this project's own export uses.

This slice builds the layer that makes that tractable, and nothing else:

- `ooxmlModel.ts` -- the WordprocessingML this importer reasons about, modelled as the XML actually
  is rather than as a convenient abstraction.
- `paragraphProperties.ts` -- resolves `w:docDefaults` -> `w:basedOn` style chain -> direct
  formatting into effective indentation, justification and tab stops.
- `leadingOffset.ts` -- collapses every indentation mechanism into **one** offset in twips.
- `indentClusters.ts` -- groups those offsets into the handful of positions the document uses.

**Not in this slice:** reading a `.docx` file (zip + XML), classifying clusters into element kinds,
and any UI. Those are named as follow-ups below. The consequence worth stating plainly: **this cannot
yet be pointed at a real file.** It is exercised by fixtures, not documents.

## The decisions, and why

**One number, not four code paths.** A margin, a first-line indent, a hanging indent, a tab, and a
literal space are five ways of answering one question: where does the text begin. They are all
resolved in `measureLeadingOffset`, once, and nothing downstream branches on mechanism again. A
sixth mechanism later changes that one file.

**Offsets are measured from the text margin, not the page edge.** `w:ind` is already
margin-relative, so a writer who set 1.25in page margins produces the same offsets as one who did
not. Their screenplay's structure did not change, so the analysis should not either.

**Rank, never absolute values.** Matching offsets against known constants fails on ordinary
documents (a writer who indents dialogue to 0.9in) and -- more damningly -- would fail on _this
project's own_ exports, because `characterIndentIn` is a per-document setting, so Finaler emits
different character indents for different screenplays. Clusters are ordered left to right and
identified by rank.

**Gap clustering, not k-means.** k-means needs k, and k is exactly the unknown: a document might use
two positions or five. Gap clustering derives the count from the data and is deterministic, which a
confirmation UI needs -- no seeding, so no run-to-run variation in what the writer is shown.

**The tolerance is 360 twips, chosen against the two spacings that actually occur.** The tightest
real separation is the 0.5in (720 twip) tab grid, which a tab-indented screenplay lands on; merging
across it would collapse genuinely distinct positions. The widest jitter is a writer eyeballing a
margin, which stays inside a quarter inch. 360 sits between with room either side.

**Approximation is reported, never hidden.** Spaces in a monospace face convert exactly; in a
proportional face they cannot. A tab is exact only once stops are known. Each measurement carries its
contributing mechanisms, an `exactness`, and human-readable caveats -- so a confirmation UI can
explain itself instead of presenting a number as fact.

## The limit that shapes everything downstream

**Geometry cannot separate scene headings from action from shots.** All three sit at offset zero --
in the specification (`ELEMENT_INDENTS`), in this project's export, and in every conventional
screenplay. They are one cluster, always. Content signals (an `INT.`/`EXT.` prefix, all-caps, a
`TO:` suffix) are not a refinement layered on top of geometry; for that cluster they are the only
evidence there is. `clusterIndents` reports `geometryUsable: false` when geometry has nothing to
contribute at all, so a caller cannot mistake silence for structure.

## Two defects found in my own work, by re-reading rather than by the tests

Recorded because both passed a green suite:

1. **Monospace width ignored font size.** The first revision stored characters-per-inch (10 for
   Courier) and returned `TWIPS_PER_INCH / 10` unconditionally, so ten leading spaces measured a
   full inch at _any_ type size. Wrong for any document not set at 12pt, and invisible because the
   screenplay default is exactly 12pt. Worse, the test was named "scales with type size" while
   asserting the non-scaling value. Now stored as an advance per em (Courier is 0.6em, which the
   codebase independently corroborates: `pageFormat.ts` records a 1228/2048 glyph advance), and the
   test asserts real scaling.
2. **A vacuous assertion.** `expect(result.styleChainApplied ?? result.mechanisms).toBeDefined()`
   referenced a property that does not exist, fell back to one that always does, and could never
   fail. Replaced with an assertion that the style path, not the direct path, supplied the indent.

## Validated against three real documents, which found a flaw

The owner supplied three samples of the same screenplay, indented three different ways -- by tabs,
by margins, and by spaces. They were inspected by hand (unzipped, XML read) rather than run through
the importer, because the parsing layer does not exist yet. What they confirmed and what they broke:

**Confirmed:**

- `w:defaultTabStop` is **present** (720) in all three, so tab measurement is exact rather than
  assumed, and the "assumed default" caveat will not fire on documents like these.
- **No custom `<w:tabs>`** anywhere, in the documents or the styles -- the default grid applies.
- **No `w:numPr`** on body paragraphs.
- **No strict-spelling indentation.** `w:start=` appears exactly once per file, on
  `<w:pgNumType w:start="1">`, which is page numbering and not an indent. Accepting `w:start`/`w:end`
  as indentation remains correct defensively, but real Word output does not exercise it.
- `w:firstLine="0"` appears throughout, so the distinction between "absent" and "explicitly zero"
  is load-bearing on real files, not a hypothetical.
- Body paragraphs mostly carry **no `w:pStyle` at all** (only the title does), which places these
  files in the "typed by hand in Word" tier rather than the "exported by screenwriting software"
  tier. Style inheritance is therefore still unexercised by real evidence.

**Broken, and fixed:**

**The font is not on the run.** In all three documents, _no run in `word/document.xml` carries
`w:rFonts`_. The face and size live once, in `word/styles.xml`'s `w:docDefaults/w:rPrDefault`:
`Courier Prime` at `w:sz 24` (12pt).

The first implementation read the face and size off the run alone. For these documents it would have
seen nothing, fallen through to the proportional 0.25em estimate, and measured each leading space as
**60 twips instead of 144** -- wrong by a factor of 2.4, on precisely the space-indented file, while
reporting itself as "approximate" rather than wrong. A space-indented screenplay would have had
every indent collapse toward the left margin and its clusters would have merged.

Fixed by resolving the run font through the same inheritance chain as everything else: document
defaults, then the style chain, then the run's own `w:rPr`. `ResolvedParagraphProperties` now carries
`inheritedRunFont`, and `spaceWidthTwips` consults it. Four tests model the real structure (no run
font, face on `docDefaults`), and two mutations confirm they bite: reading the font off the run only
fails 3, and dropping document-default inheritance fails 2.

**This is the single most valuable thing the samples produced**, and it was invisible to a green
suite built from my own fixtures -- my fixtures put the font on the run, because that is where I
assumed it lived.

## Validated again against software-generated output, which found a second flaw

A fourth sample arrived: an FDX converted to DOCX by Screenweaver -- the "exported by screenwriting
software" tier the three Word files could not exercise, because those were typed by hand and carried
almost no styles.

**It is the fast path, and it is clean.** All 39 paragraphs carry a `w:pStyle`, and the ids map
one-to-one onto this project's own `ScreenplayElementKind`: `SceneHeading`, `Action`, `Character`,
`Dialogue`, `Parenthetical`, `Transition`, `Shot`, plus `TitlePage`. The style indents match
`ELEMENT_INDENTS` exactly, measured from the text margin: character 3168 twips (2.2in), parenthetical
2304 (1.6in), dialogue 1440 (1.0in), scene heading / action / shot unset (0). Every style is
`basedOn="Normal"`, so the inheritance chain is exercised, one level deep.

Two details worth keeping:

- **`Parenthetical` carries a real `w:hanging="144"`**, so its measured first-line position is 2160
  (1.5in) rather than the style's 2304. The hanging-indent path is production behaviour, not a
  hypothetical.
- **`Transition` sets both `w:left="5760"` and `w:jc="right"`.** Alignment governs, the left indent
  is meaningless, and treating right-aligned paragraphs as non-positional is what keeps that from
  polluting the clusters.

**The second flaw: table cells.**

The file contains **three `w:tbl` elements**, and expresses **dual dialogue as a two-column table** --
the same approach this project's own DOCX export uses. Inside those cells the character cue carries a
direct `w:ind w:left="1296"` overriding its style's `3168`.

A first pass over this file flattened the document and clustered cell paragraphs alongside body
paragraphs. The result: the single `Character` style measured at **two unrelated offsets** (3168 and
1296), `Dialogue` at two more (1440 and 0), and one element kind split across two clusters. The
cause is that **`w:ind` inside a cell is measured from the cell's content edge, not the page's text
margin**, so the two are not on the same scale and never were.

`OoxmlParagraph.tableNesting` now records it, `measureLeadingOffset` carries it through, and
`clusterIndents` counts those paragraphs separately rather than clustering them. With that in place
the same file yields exactly four positions, one element kind each:

| rank | offset | paragraphs | element                                                |
| ---- | ------ | ---------- | ------------------------------------------------------ |
| 0    | 0in    | 12         | scene heading / action / shot                          |
| 1    | 1.0in  | 3          | dialogue                                               |
| 2    | 1.5in  | 3          | parenthetical (1.6in style, less its 144-twip hanging) |
| 3    | 2.2in  | 3          | character                                              |

Transitions and title-page lines are excluded as non-positional; the twelve dual-dialogue paragraphs
are excluded as table content.

**Both flaws found by real files were invisible to fixtures**, and for the same reason: a fixture
encodes what I already believed. The font lived where I did not expect, and table cells have an
origin I had not considered at all.

## A second converter, and the clearest vindication of rank over absolute values

A fifth sample: the **same source FDX** converted by a different site. It takes the opposite approach
to Screenweaver and is the hardest tier yet:

- **Zero `w:pStyle` references.** No named styles at all -- direct `w:ind` on all 89 paragraphs.
- **No `word/settings.xml`**, so no `w:defaultTabStop`. Harmless here because the file uses no tabs,
  which is exactly why the assumed-default caveat is raised only when tabs actually contributed.
- **No tables.** Dual dialogue is not represented as a table by this converter.
- **47 blank spacer paragraphs** (Screenweaver emitted none), so excluding blanks from clustering is
  load-bearing on real files rather than tidiness.
- Font again only on `docDefaults` (`Courier Prime`, 12pt), with no run carrying `w:rFonts`.

Clustering recovers the structure correctly -- four positions, one element kind each, 15 at the left
margin, 9 dialogue, 3 parenthetical, 9 character.

**But its absolute positions are not the specification's**, and the two converters disagree with each
other:

| element       | specification | Screenweaver | the other site | difference from spec |
| ------------- | ------------- | ------------ | -------------- | -------------------- |
| dialogue      | 1.0in         | 1.0in        | **1.403in**    | +0.403in             |
| parenthetical | 1.6in         | 1.5in        | **2.097in**    | +0.497in             |
| character     | 2.2in         | 2.2in        | **2.694in**    | +0.494in             |

Both files declare the **same page margin** (`w:pgMar w:left="2160"`, 1.5in), so this is not a
margin-relative artefact -- the converter simply uses its own placement, about half an inch to the
right of the specification throughout.

**This is the decisive argument for rank ordering.** At the 0.25in tolerance this importer uses,
matching measured offsets against `ELEMENT_INDENTS` would have failed on **every** element of this
file -- each is off by 0.4in or more -- and the document would have classified as nothing at all.
Ranking the positions left to right and letting the caller map rank plus text evidence works on both
converters without either file being special-cased. Had the design matched absolute values, this
sample is the one that would have exposed it, and only after the parser existed.

It also means the eventual classifier must not assume a cluster count or a spacing: two files from
one source FDX produced different geometry, and a third tier (hand-typed Word) produced different
geometry again.

## Verification

| Check                       | Result                                            |
| --------------------------- | ------------------------------------------------- |
| `pnpm lint`                 | exit 0                                            |
| `pnpm typecheck`            | exit 0                                            |
| `pnpm format:check`         | exit 0                                            |
| `@finaler-draft/docx` suite | exit 0, **112 passed** (58 pre-existing + 54 new) |
| `@finaler-draft/fdx` suite  | exit 0, **127 passed**, unchanged                 |

Note for anyone re-running this: a fresh worktree needs `pnpm build:packages` before any suite, or
workspace packages fail to resolve and every test errors with "Failed to resolve entry for package".
That is a build-ordering artifact, not a broken checkout.

### Mutation table

Every mutation applied singly, reverted after, and confirmed to fail a named test.

| Mutation                                                         | Result         |
| ---------------------------------------------------------------- | -------------- |
| Merge indent objects instead of field by field                   | **caught** (1) |
| Ignore the `w:basedOn` style chain entirely                      | **caught** (4) |
| Make a tab advance a fixed half inch instead of to the next stop | **caught** (6) |
| Clamp negative offsets to zero                                   | **caught** (1) |
| Treat centre/right/decimal/bar stops as left stops               | **caught** (1) |
| Take a cluster's centre as the mean instead of the median        | **caught** (1) |
| Include blank paragraphs in clustering                           | **caught** (3) |
| Stop treating U+00A0 as leading whitespace                       | **caught** (1) |

## What remains unverified

- **No real `.docx` has been read**, because parsing is not in this slice. Every test is a
  hand-built fixture. Fixtures can be wrong in ways real documents would expose.
- **`w:firstLine` together with `w:hanging`.** This treats `hanging` as the winner and emits a
  caveat when both are present. Word's actual precedence here was not verified against a real
  document and no sample was available. The combination is rare; the caveat makes a document that
  hits it visible rather than silent.
- **The monospace face list is an allowlist**, so a monospace face not on it is measured as
  proportional -- an approximation, correctly flagged, but an avoidable one if a real corpus shows
  which faces actually arrive.
- **The 0.25em proportional space width is a convention, not a measurement.** Any document indented
  by spaces in a proportional face is positioned approximately, and says so.
- **Numbering (`w:numPr`) indentation is not resolved**, only flagged. A list-numbered paragraph may
  measure short.
- `MAX_USABLE_CLUSTERS = 12` and `CLUSTER_TOLERANCE_TWIPS = 360` are reasoned from the specification
  rather than tuned against a corpus of real screenplays. Both are single constants, deliberately,
  so a corpus can move them without touching logic.

## Follow-ups, in the order they should happen

1. **The parsing layer**: unzip (`fflate`, already a dependency of this package) and read
   `word/document.xml`, `word/styles.xml`, `word/settings.xml` into `ooxmlModel` shapes. This needs
   an XML parser, and there is a structural decision to make deliberately rather than by accident:
   `packages/fdx` has a hardened one (size cap, nesting-depth bound, DOCTYPE rejection), but its
   public surface is FDX-named throughout (`parseFdxXml`, `MAX_FDX_*`, 27 references). Extracting it
   into a shared package with a re-export shim in `packages/fdx` is the right structure and keeps
   FDX's 127 tests as the safety net; it was **not** done here because refactoring a
   security-sensitive parser as a side effect of a new feature is the wrong order of operations.
   A zip is also a new attack surface (compression ratio, entry count, path traversal) and deserves
   its own guards rather than inheriting XML's.
2. **Classification**: map clusters plus text evidence onto `ScreenplayElementKind`, with a
   confidence per paragraph.
3. **Confirmation UI**: present clusters -- position, count, sample lines, inferred role -- and let a
   writer remap a whole cluster at once, following `fdxImportConfirmDialog`'s established pattern.
4. **Round-trip property test**: export a screenplay to DOCX, import it, assert identity. This
   project's own export writes named styles, so this path needs no inference at all and is a free
   oracle once parsing exists.
5. **`.doc` (legacy binary) is recommended out of scope.** A different format needing its own parser
   or a LibreOffice shell-out, for a small slice of files, and the only part of this work that would
   require a new dependency.
