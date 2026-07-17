// Drives the TypeScript compiler over the discovered .d.ts / .test-d.ts pairs.
//
// Coverage is measured by symbol identity: the checker resolves both files
// against a *single* Program so that a type imported by the test file ends up
// with the same Symbol object as its declaration in the .d.ts. That identity
// match is what lets collectAssertions mark a declaration as "covered".
//
// A single Program for all pairs is much faster than creating one per pair —
// TypeScript's lib files (lib.es*.d.ts) only get parsed once.

import path from "node:path";
import ts from "typescript";

import { collectDeclarations, collectAssertions } from "./tsAnalyze.js";
import { discoverPairs } from "./files.js";
import { displayPercent } from "./utils.js";

// Strict + noEmit: we only want the type checker, not JS output.
// types: [] prevents auto-inclusion of @types/* which would otherwise pull in
// huge global ambient declarations and slow the checker down.
const COMPILER_OPTIONS = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
  allowJs: false,
};

// Turns the raw output of collectDeclarations / collectAssertions into the
// shape the report and CLI consume:
//   - covered: declarations hit by at least one assertion
//   - uncovered: declarations with no matching assertion
//   - unrecognized: assertion calls we couldn't attribute to any declaration
//   - percent / total: overall coverage for this file pair
//
// The Symbol field is stripped here — it's only useful during matching and
// would serialize to `{}` in JSON output anyway.

function computeCoverage(declarations, covered, unrecognized) {
  // Sort by source line so the report reads top-to-bottom like the .d.ts file.
  const all = Array.from(declarations.values()).sort((a, b) => a.line - b.line);
  const coveredList = [];
  const uncoveredList = [];

  for (const decl of all) {
    // Drop `symbol` — callers only need the display fields.
    const { symbol, ...rest } = decl;
    if (covered.has(symbol)) coveredList.push(rest);
    else uncoveredList.push(rest);
  }

  const total = all.length;
  // Empty .d.ts → 100%. No declarations means nothing to miss. Never round up
  // to a misleading 100% when a declaration is actually uncovered.
  const percent = displayPercent(coveredList.length, total);

  return {
    covered: coveredList,
    uncovered: uncoveredList,
    unrecognized: [...unrecognized].sort((a, b) => a.line - b.line),
    percent,
    total,
  };
}


// Runs coverage for one (dts, test) pair using an already-built program.
// Returns null if either source file failed to load (shouldn't happen in walk
// mode since we passed both paths as root names, but we guard anyway).
function evaluatePair(program, checker, dtsPath, testPath, includeAugmentation, countNamespaceMembers) {
  const dtsSource = program.getSourceFile(dtsPath);
  const testSource = program.getSourceFile(testPath);
  /* node:coverage ignore next */
  if (!dtsSource || !testSource) return null;

  const declarations = collectDeclarations(dtsSource, checker, includeAugmentation, countNamespaceMembers);
  const { covered, unrecognized } = collectAssertions(testSource, checker, declarations);
  return computeCoverage(declarations, covered, unrecognized);
}

// Coverage for a .d.ts without a matching test file: every declaration is
// uncovered, so the percent is 0 (or 100 if the file declares nothing).
function evaluateUntested(program, checker, dtsPath, includeAugmentation, countNamespaceMembers) {
  const dtsSource = program.getSourceFile(dtsPath);
  /* node:coverage ignore next */
  if (!dtsSource) return null;
  const declarations = collectDeclarations(dtsSource, checker, includeAugmentation, countNamespaceMembers);
  return computeCoverage(declarations, new Set(), []);
}

// Pulls `baseUrl` + `paths` out of a tsconfig so bare module specifiers
// (e.g. `import { Meteor } from "meteor/meteor"`) resolve the same way the
// project's own `tsc` resolves them. Without this, augmentation of another
// package's module can't be matched, since the ambient `declare module` and
// the target module wouldn't line up. `paths` are resolved relative to the
// tsconfig's directory when it declares no `baseUrl`.
function resolutionFromTsconfig(tsconfigPath) {
  const resolved = path.resolve(tsconfigPath);
  const read = ts.readConfigFile(resolved, ts.sys.readFile);
  if (read.error) {
    const msg = ts.flattenDiagnosticMessageText(read.error.messageText, "\n");
    throw new Error(`Failed to read tsconfig "${tsconfigPath}": ${msg}`);
  }
  const configDir = path.dirname(resolved);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, configDir);
  return { baseUrl: parsed.options.baseUrl || configDir, paths: parsed.options.paths };
}

// Walk `root`, discover pairs, then evaluate them all in a single Program.
// `options.includeAugmentation` counts declarations added via `declare module`
// augmentation blocks (off by default for backwards compatibility).
// `options.ignore` is a list of globs whose matching files are skipped
// (e.g. vendored or submodule `.d.ts`).
// `options.tsconfig` is a tsconfig path whose baseUrl/paths are used for module
// resolution (needed to match augmentation across path-aliased modules).
export function evaluateTypes(root, options = {}) {
  const {
    includeAugmentation = false,
    ignore = [],
    tsconfig = null,
    countNamespaceMembers = false,
  } = options;
  const { pairs, orphans, untested } = discoverPairs(root, ignore);
  if (pairs.length === 0 && untested.length === 0) {
    return { pairs: [], orphans };
  }

  const compilerOptions = tsconfig
    ? { ...COMPILER_OPTIONS, ...resolutionFromTsconfig(tsconfig) }
    : COMPILER_OPTIONS;

  // Flatten every pair's paths into the Program root set — this is what makes
  // symbol identity work across pairs. Untested .d.ts files are included so
  // their declarations are parsed the same way.
  const rootNames = [...pairs.flatMap((p) => [p.dts, p.test]), ...untested];
  const program = ts.createProgram(rootNames, compilerOptions);
  const checker = program.getTypeChecker();

  const evaluated = [];
  for (const { dts, test } of pairs) {
    const result = evaluatePair(program, checker, dts, test, includeAugmentation, countNamespaceMembers);
    if (result) evaluated.push({ dts, test, result });
  }
  for (const dts of untested) {
    const result = evaluateUntested(program, checker, dts, includeAugmentation, countNamespaceMembers);
    if (result) evaluated.push({ dts, test: null, result });
  }

  return { pairs: evaluated, orphans };
}
