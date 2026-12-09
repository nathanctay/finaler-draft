# Scope: the root build scripts, and the drift they allowed

The root `package.json` kept **three hand-maintained, explicitly ordered lists** of
`pnpm --filter <name> build` calls -- `build:packages` (14 entries), `build` (18), and `typecheck`
(18). Every workspace package appeared in two or three of them, in an order maintained by hand, with
nothing checking any of it.

## What it cost

Extracting `@finaler-draft/xml-parse` from `packages/fdx` meant adding it to all three lists. It
went into two. `typecheck` therefore ran `layout -> xml-escape -> fdx`, so `fdx`'s `tsc` ran before
`xml-parse/dist` existed and CI reported:

```
src/xmlParser.ts(29,8): error TS2307: Cannot find module '@finaler-draft/xml-parse'
```

plus eleven cascading `TS7006` implicit-`any` errors where `parseXml` had degraded to `any`. It
passed locally only because `packages/xml-parse/dist` was already on disk from an earlier manual
build -- a gate green on a stale artifact.

That is the third bug of this class in this repository (a service whose build did not produce its own
start entry; a Railway config nothing type-checks; this). The pattern is a hand-maintained list of
something a tool already knows.

## The change

pnpm already resolves workspace build order topologically, so the lists are gone:

| script           | before                 | after                                                          |
| ---------------- | ---------------------- | -------------------------------------------------------------- |
| `build:packages` | 14 ordered `--filter`s | `pnpm --recursive --filter "./packages/*" run build`           |
| `build`          | 18 ordered `--filter`s | `pnpm --recursive run build`                                   |
| `typecheck`      | 18 ordered `--filter`s | packages `build`, then `pnpm -r --filter "./apps/*" typecheck` |

`typecheck` still builds the packages rather than type-checking them, because a package's `build`
_is_ a real `tsc` that type-checks as a side effect; only the apps need a separate `--noEmit` pass,
since their builds are vite and astro.

## Verified, not assumed

These are Railway's production build commands (`pnpm build` for api and collab,
`pnpm build:packages && pnpm --filter api build` for the purge cron), so equivalence had to be
proved rather than trusted.

**Artifacts are identical.** From a wiped tree, before and after produced the same 18 `dist`
directories and the same **496 files, name for name** -- including vite's content-hashed chunk
names, which only match if the inputs did.

**`build:packages` produces the same 14 package directories**, diffed.

**Each Railway service's own command still produces its entry point**: `apps/api/dist/server.js`,
`apps/collab/dist/server.js`, the landing build, and `apps/api/dist/accountPurgeCli.js` -- the last
one specifically because a cron whose build did not produce its entry point is the first bug in this
class, and it failed silently for weeks.

**It still bails on failure.** With a deliberate type error introduced into `packages/xml-escape`,
`build` and `typecheck` both exit 2 and no app is built against the broken package.

**The drift is now impossible, demonstrated rather than argued.** A throwaway package was added with
a real `workspace:*` dependency from `packages/xml-escape` -- the exact shape of the original bug --
and nothing was added to any list:

- the **new** scripts built it and passed, `EXIT=0`;
- the **old** hand-written chain, run against the same tree, failed with
  `TS2307: Cannot find module '@finaler-draft/drift-probe'` -- the original error, reproduced.

**Builds got faster**, as a side effect of the concurrency that topological ordering allows:
`build` 32s -> 12s, `build:packages` 14s -> 6s, `typecheck` -> 9s.

## The risk this introduced, measured

`pnpm --recursive` runs up to four package scripts concurrently by default, where the old chains
were strictly sequential -- and these are production build commands, so a builder that ran out of
memory would mean failed deploys.

Measured peak resident memory across all node/tsc/esbuild/vite processes: **1536 MB parallel versus
869 MB sequential**. Both are comfortably inside any realistic builder, so the default concurrency
stands. If a constrained builder ever does run out, the knob is
`pnpm --recursive --workspace-concurrency=1 run build`, which restores the old profile without
bringing the lists back.

## What the change moved, and the guard for it

Removing the lists does not remove the possibility of a mistake, it relocates it. Two things are now
load-bearing, and **neither fails loudly on its own**:

1. **A package with no `build` script is silently skipped** by `pnpm --recursive run build` -- no
   error, no mention, just absent output that something downstream later fails to import.
2. **The dependency graph is now the build order.** While the lists were written by hand they
   supplied an order whether or not `package.json` declared the dependency behind it, so an
   undeclared cross-package import could still build, by luck. Topological ordering has no such luck
   available: an undeclared edge is one pnpm cannot see, so the importing package is free to build
   first, and whether it fails depends on scheduling.

`scripts/check-workspace-graph.mjs` enforces both, wired into CI ahead of `typecheck` (it is cheap --
it reads manifests and greps sources -- and it validates the very scripts every later step depends
on). It follows `check-bundle-budget.mjs`, this repo's established pattern for a repo-level invariant
enforced as a CI step.

Each of its three assertions was verified by breaking the thing it checks:

| injected fault                                       | result          |
| ---------------------------------------------------- | --------------- |
| `packages/xml-escape` loses its `build` script       | **caught**      |
| `apps/landing` loses its `typecheck` script          | **caught**      |
| `packages/xml-escape` imports `xml-parse` undeclared | **caught**      |
| a package named only in a **comment**                | correctly quiet |

That last row is the one that makes the check usable. A first version grepped for the scope name
anywhere and reported three packages as having undeclared dependencies -- every hit a doc comment,
because this repository names other packages in prose constantly (`packages/database` mentions
`@finaler-draft/screenplay-editor` without importing it). The check now matches only real import
positions (`from '…'`, `import('…')`, `require('…')`). A check that cries wolf on comments gets
switched off within a week.

It reads test files as well as sources, because the `typecheck` chain type-checks them: a test file's
undeclared import needs a built `dist` exactly as much as a production one does.

## Still true, and deliberately unchanged

`.railway/railway.ts` is still not type-checked -- `build: 12345` passes `pnpm typecheck` because
nothing compiles that file; only `railway config plan` validates it. Same class of problem, separate
slice, and listed as open.
