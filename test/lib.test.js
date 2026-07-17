import { test, describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateTypes } from "../src/lib.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, "__fixtures__");

function findPair(pairs, dtsBasename) {
  return pairs.find((p) => path.basename(p.dts) === dtsBasename);
}

describe("evaluateTypes", () => {
  test("reports 100% for a fully-covered pair", () => {
    const { pairs, orphans } = evaluateTypes(path.join(FIXTURES, "simple"));
    assert.deepEqual(orphans, []);
    assert.equal(pairs.length, 1);
    const [{ result }] = pairs;
    assert.equal(result.percent, 100);
    assert.equal(result.total, 1);
    assert.equal(result.uncovered.length, 0);
    assert.equal(result.covered[0].name, "Foo");
  });

  test("reports partial coverage with uncovered names", () => {
    const { pairs } = evaluateTypes(path.join(FIXTURES, "partial"));
    const [{ result }] = pairs;
    assert.equal(result.total, 2);
    assert.equal(result.covered.length, 1);
    assert.equal(result.uncovered.length, 1);
    assert.equal(result.percent, 50);
    assert.equal(result.uncovered[0].name, "Missed");
  });

  test("empty .d.ts reports 100%", () => {
    const { pairs } = evaluateTypes(path.join(FIXTURES, "empty-dts"));
    const [{ result }] = pairs;
    assert.equal(result.total, 0);
    assert.equal(result.percent, 100);
  });

  test("orphan test files are surfaced separately and returns early when there are no pairs", () => {
    const { pairs, orphans } = evaluateTypes(path.join(FIXTURES, "orphan"));
    assert.equal(pairs.length, 0);
    assert.ok(Array.isArray(orphans));
    assert.equal(orphans.length, 1);
  });

  test("covers every declaration kind when each is asserted", () => {
    const { pairs } = evaluateTypes(path.join(FIXTURES, "decls"));
    const pair = findPair(pairs, "all.d.ts");
    assert.ok(pair, "decls pair should be discovered");
    const { result } = pair;
    const coveredNames = result.covered.map((d) => d.name).sort();
    // IFace, Alias, Klass, Enum, Ns, fn, CONST_V, _default all asserted.
    for (const name of ["IFace", "Alias", "Klass", "Enum", "Ns", "fn", "CONST_V", "_default"]) {
      assert.ok(coveredNames.includes(name), `expected ${name} in covered, got ${coveredNames.join(", ")}`);
    }
    assert.ok(result.unrecognized.length > 0, "expected some unrecognized assertions");
  });

  test("re-exports resolve to underlying symbol and count as covered", () => {
    const { pairs } = evaluateTypes(path.join(FIXTURES, "reexport"));
    const pair = findPair(pairs, "index.d.ts");
    assert.ok(pair);
    assert.equal(pair.result.percent, 100);
    assert.equal(pair.result.covered[0].name, "Src");
  });

  test(".d.ts files without a sibling test count as 0% covered", () => {
    const { pairs, orphans } = evaluateTypes(path.join(FIXTURES, "untested"));
    assert.deepEqual(orphans, []);
    assert.equal(pairs.length, 1);
    const [{ test: testPath, result }] = pairs;
    assert.equal(testPath, null);
    assert.equal(result.total, 2);
    assert.equal(result.covered.length, 0);
    assert.equal(result.uncovered.length, 2);
    assert.equal(result.percent, 0);
  });

  test("module augmentation is ignored by default (a free 100%)", () => {
    const { pairs } = evaluateTypes(path.join(FIXTURES, "augmentation"));
    const pair = findPair(pairs, "aug.d.ts");
    assert.ok(pair, "augmentation pair should be discovered");
    // No top-level exports → nothing counted → passes with no test at all.
    assert.equal(pair.result.total, 0);
    assert.equal(pair.result.percent, 100);
  });

  test("--augmentation counts members added via `declare module`", () => {
    const { pairs } = evaluateTypes(path.join(FIXTURES, "augmentation"), {
      includeAugmentation: true,
    });
    const pair = findPair(pairs, "aug.d.ts");
    assert.ok(pair, "augmentation pair should be discovered");
    // The two augmented members are now counted; the wrapping `Host` namespace
    // is descended into, not counted itself. No test file → all uncovered.
    assert.equal(pair.result.total, 2);
    assert.equal(pair.result.percent, 0);
    const names = pair.result.uncovered.map((d) => d.name).sort();
    assert.deepEqual(names, ["added", "version"]);
  });

  test("ignore globs skip matching files", () => {
    const withoutIgnore = evaluateTypes(path.join(FIXTURES, "ignore"));
    assert.ok(findPair(withoutIgnore.pairs, "keep.d.ts"));
    assert.ok(findPair(withoutIgnore.pairs, "skip.d.ts"), "skip.d.ts present without ignore");

    const withIgnore = evaluateTypes(path.join(FIXTURES, "ignore"), {
      ignore: ["**/vendor/**"],
    });
    assert.ok(findPair(withIgnore.pairs, "keep.d.ts"), "keep.d.ts still discovered");
    assert.equal(findPair(withIgnore.pairs, "skip.d.ts"), undefined, "vendor/skip.d.ts ignored");
  });

  test("--namespace-members counts unexported members, skipping _internal", () => {
    const dir = path.join(FIXTURES, "namespace-members");

    // Off: only the namespace + its explicitly-exported member.
    const without = evaluateTypes(dir);
    assert.equal(findPair(without.pairs, "ns.d.ts").result.total, 2);

    // On: unexported `hidden` and `value` are counted too; `_internal` skipped.
    const on = evaluateTypes(dir, { countNamespaceMembers: true });
    const r = findPair(on.pairs, "ns.d.ts").result;
    assert.equal(r.total, 4);
    const names = [...r.covered, ...r.uncovered].map((d) => d.name).sort();
    assert.deepEqual(names, ["NS", "exported", "hidden", "value"]);
  });

  test("--tsconfig applies paths so aliased imports resolve", () => {
    const dir = path.join(FIXTURES, "tsconfig-paths");

    // Without the tsconfig, the alias "pkg/thing" does not resolve, so the
    // assertion can't be attributed to the declaration.
    const without = evaluateTypes(dir);
    assert.equal(findPair(without.pairs, "thing.d.ts").result.percent, 0);

    // With it, the alias resolves to thing.d.ts and the declaration is covered.
    const withTs = evaluateTypes(dir, { tsconfig: path.join(dir, "tsconfig.json") });
    assert.equal(findPair(withTs.pairs, "thing.d.ts").result.percent, 100);
  });
});
