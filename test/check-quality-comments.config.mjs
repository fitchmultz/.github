import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { tsCommentViolations } from "../scripts/oxlint-ts-comments.mjs";
import { qualityCheckout } from "./fixtures/check-quality-fixture.mjs";

await test("tsCommentViolations enforces 10-code-point boundary, suffixes, and exact offsets", () => {
  const ten = "😀".repeat(10);
  const nine = "😀".repeat(9);
  /** @type {readonly [string, string, number][]} */
  const cases = [
    ["a.test-d.ts", ` @ts-expect-error ${ten} `, 0],
    ["a.test-d.mts", " @ts-expect-error 1234567890", 0],
    ["a.test-d.cts", " @ts-expect-error 1234567890", 0],
    ["a.test-d.tsx", " @ts-expect-error 1234567890", 0],
    ["a.spec-d.ts", " @ts-expect-error 1234567890", 0],
    ["a.spec-d.mts", ` @ts-expect-error   ${nine}   `, 1],
    ["a.spec-d.cts", " @ts-expect-error 1234567890", 0],
    ["a.spec-d.tsx", " @ts-expect-error 1234567890", 0],
    ["a.test.ts", " @ts-expect-error valid ten plus chars", 1],
    ["a.spec.ts", " @ts-expect-error valid ten plus chars", 1],
    ["a.test-d.js", " @ts-expect-error valid ten plus chars", 1],
    ["a.d.ts", " @ts-expect-error valid ten plus chars", 1],
    ["a.mjs", " @ts-expect-error valid ten plus chars", 1],
    ["a.test-d.ts", " @ts-ignore valid ten plus chars", 1],
    ["a.test-d.ts", " @ts-nocheck valid ten plus chars", 1],
    ["a.spec-d.ts", " @TS-EXPECT-ERROR valid ten plus chars", 1],
    ["a.test-d.ts", " \uFEFF@ts-expect-error valid ten plus chars", 1],
    ["a.mjs", " @ts-check", 0],
  ];
  for (const [file, comment, count] of cases) {
    assert.equal(tsCommentViolations(file, comment).length, count, `${file}:${comment}`);
  }

  const crlf = tsCommentViolations("a.ts", " line 0\r\n * @ts-ignore\r\n * line 2");
  assert.deepEqual(
    crlf.map(({ lineOffset, columnOffset, length }) => ({ lineOffset, columnOffset, length })),
    [{ lineOffset: 1, columnOffset: 3, length: 10 }],
  );
  const unicode = tsCommentViolations("a.ts", " line 0\u2028 * line 1\u2029 * @ts-nocheck");
  assert.deepEqual(
    unicode.map(({ lineOffset, columnOffset, length }) => ({ lineOffset, columnOffset, length })),
    [{ lineOffset: 2, columnOffset: 3, length: 11 }],
  );
});

await test("automation lint allows negative type tests and blocks suppressions and self-disables", (t) => {
  const { run, write } = qualityCheckout(t, "automation");
  write("example.test-d.ts", '// @ts-expect-error Not number\nMath.abs("bad");\n');
  write("library.mjs", "// @ts-check\nexport const value = 1;\n");
  write("scripts/observer/probe.ts", "export const observed = 1;\n");
  run(0, "lint");

  write("example.test.ts", '// @ts-expect-error Not number\nMath.abs("bad");\n');
  write("library.mjs", '// @ts-nocheck\n/** @type {number} */\nexport const value = "bad";\n');
  write(
    "scripts/observer/probe.ts",
    "/* explanation\n * @TS-NOCHECK\n */\n  /* @ts-ignore\n   */\nexport const observed = 1;\n",
  );
  const rejected = stripVTControlCharacters(run(1, "lint").log);
  assert.match(rejected, /repo-policy(?:\/|\()ban-ts-comment/);
  assert.match(rejected, /example\.test\.ts:1\b/);
  assert.match(rejected, /library\.mjs:1\b/);
  assert.match(rejected, /scripts\/observer\/probe\.ts:2:4\b/);
  assert.match(rejected, /scripts\/observer\/probe\.ts:4:6\b/);

  write("example.test.ts", "export const ok = 1;\n");
  write("scripts/observer/probe.ts", "export const observed = 1;\n");
  write(
    "library.mjs",
    "// oxlint-disable-next-line repo-policy/ban-ts-comment\n// @ts-nocheck\nexport const value = 1;\n",
  );
  const bypassed = run(1, "lint").log;
  assert.match(bypassed, /Disabling repo-policy\/ban-ts-comment is prohibited/);
  assert.match(bypassed, /^directives: exit 1$/m);
});
