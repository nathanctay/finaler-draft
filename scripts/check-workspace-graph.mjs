#!/usr/bin/env node
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Enforces the two invariants that the root `build`, `build:packages` and `typecheck` scripts now
 * depend on.
 *
 * **Why this script exists.** Those three scripts used to be hand-maintained, explicitly ordered
 * lists of `pnpm --filter <name> build` calls -- one per workspace package, repeated three times,
 * kept in the right order by hand with nothing checking any of it. Extracting
 * `@finaler-draft/xml-parse` meant adding it to all three; it went into two, and the omission
 * reached CI as `TS2307: Cannot find module '@finaler-draft/xml-parse'` plus eleven cascading
 * implicit-`any` errors. It passed locally only because that package's `dist` was already on disk
 * from an earlier build. Three duplicate ordered lists is the kind of thing a tool should own, and
 * pnpm already does: `pnpm --recursive run` walks the workspace in topological order, so the lists
 * are gone and the ordering comes from the dependency graph.
 *
 * That trade is worth making, but it moves where the mistake can happen rather than removing the
 * possibility of one. Two new things are load-bearing, and neither fails loudly on its own:
 *
 *  1. **A package with no `build` script is silently skipped** by `pnpm --recursive run build` --
 *     no error, no mention, just absent output that something downstream later fails to import.
 *     Same for an app with no `typecheck` script under the `typecheck` chain.
 *
 *  2. **The dependency graph is now the build order.** While the lists were written by hand they
 *     supplied an order whether or not `package.json` declared the dependency behind it, so a
 *     cross-package import that was never declared could still build, by luck. Topological
 *     ordering has no such luck available: an undeclared edge is an edge pnpm cannot see, so the
 *     importing package is free to build first, and whether it does depends on scheduling.
 *
 * Both are checked here rather than left to be discovered by a red CI run on an unrelated branch.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_GLOBS = ['packages', 'apps'];
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.astro', '.mjs', '.js', '.jsx']);
const SKIP_DIRECTORIES = new Set(['node_modules', 'dist', 'build', '.astro', 'coverage']);

/**
 * Matches a module specifier in a real import position only -- `from '…'`, a dynamic `import('…')`,
 * or `require('…')`.
 *
 * Deliberately *not* a bare search for the scope name. This repository names other packages in
 * prose constantly (a doc comment in `packages/database` mentions `@finaler-draft/screenplay-editor`
 * without importing it), and a looser pattern reported three packages as having undeclared
 * dependencies when every one of those hits was a comment. A check that cries wolf on comments
 * would be turned off within a week.
 */
const IMPORT_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"](@finaler-draft\/[^'"/]+)/g;

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function collectWorkspacePackages() {
  const packages = new Map();
  for (const group of WORKSPACE_GLOBS) {
    const groupDirectory = path.join(ROOT, group);
    for (const entry of await readdir(groupDirectory)) {
      const directory = path.join(groupDirectory, entry);
      if (!(await stat(directory)).isDirectory()) continue;
      let manifest;
      try {
        manifest = await readJson(path.join(directory, 'package.json'));
      } catch {
        // A directory with no manifest is not a workspace package; pnpm ignores it and so does this.
        continue;
      }
      const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
      packages.set(manifest.name, {
        declared: new Set(
          Object.entries(dependencies)
            .filter(([, range]) => typeof range === 'string' && range.startsWith('workspace:'))
            .map(([name]) => name),
        ),
        directory,
        group,
        relativeDirectory: path.relative(ROOT, directory),
        scripts: manifest.scripts ?? {},
      });
    }
  }
  return packages;
}

async function* sourceFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      yield* sourceFiles(path.join(directory, entry.name));
      continue;
    }
    if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) yield path.join(directory, entry.name);
  }
}

/**
 * Every workspace package this one actually imports, test files included.
 *
 * Tests count because the `typecheck` chain type-checks them: each package's tsconfig includes its
 * whole `src`, so a test file's import of an undeclared package is exactly as capable of needing a
 * `dist` that has not been built yet as a production import is.
 */
async function importedWorkspacePackages(directory, ownName, known) {
  const imported = new Set();
  for await (const file of sourceFiles(directory)) {
    const text = await readFile(file, 'utf8');
    for (const [, specifier] of text.matchAll(IMPORT_SPECIFIER)) {
      if (specifier !== ownName && known.has(specifier)) imported.add(specifier);
    }
  }
  return imported;
}

async function main() {
  const packages = await collectWorkspacePackages();
  const problems = [];

  for (const [name, info] of packages) {
    if (info.scripts.build === undefined) {
      problems.push(
        `${name} (${info.relativeDirectory}) has no "build" script, so \`pnpm --recursive run ` +
          'build` skips it silently and nothing it should emit is ever produced.',
      );
    }
    // Only apps are type-checked through their own `typecheck` script; a package's `build` is a
    // real `tsc` that type-checks it as a side effect, which is why the chain does not run both.
    if (info.group === 'apps' && info.scripts.typecheck === undefined) {
      problems.push(
        `${name} (${info.relativeDirectory}) has no "typecheck" script, so \`pnpm --recursive ` +
          '--filter "./apps/*" run typecheck` skips it silently and it is never type-checked.',
      );
    }
  }

  for (const [name, info] of packages) {
    const imported = await importedWorkspacePackages(info.directory, name, packages);
    for (const dependency of [...imported].sort()) {
      if (info.declared.has(dependency)) continue;
      problems.push(
        `${name} (${info.relativeDirectory}) imports ${dependency} but does not declare it as a ` +
          'workspace dependency. The root build scripts order the workspace topologically, so an ' +
          'undeclared edge is an edge pnpm cannot see: this package may build before ' +
          `${dependency} does, and whether it fails depends on scheduling. Add ` +
          `"${dependency}": "workspace:*" to its package.json.`,
      );
    }
  }

  if (problems.length > 0) {
    console.error(
      '[workspace-graph] The root build scripts rely on invariants this repo now breaks:\n',
    );
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(
      '\nThese are not style rules. `pnpm --recursive run` derives both what to build and the ' +
        'order to build it in from the manifests, so a manifest that understates reality produces ' +
        'a build that works until it does not.',
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `[workspace-graph] ok   ${packages.size} workspace packages: every one builds, every app ` +
      'type-checks, and every cross-package import is declared.',
  );
}

main().catch((error) => {
  console.error(`[workspace-graph] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
