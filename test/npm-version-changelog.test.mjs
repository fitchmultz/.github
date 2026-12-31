import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  changelogHeadings,
  changelogSection,
  stageVersion,
  treeFragments,
  versionHeadingPattern,
} from "../scripts/npm-version-files.mjs";
import {
  fixture,
  git,
  rawChangelog,
  read,
  success,
  write,
} from "./fixtures/npm-version-harness.mjs";

const releaseNotes = {
  version: "4.0.1",
  notes: "## Generated\n\n```md\n## Generated example\n```",
  date: "2026-12-29",
  supersededVersion: undefined,
  fragmentNotes: ["## Fragment section\n\n~~~md\n## Fragment example\n~~~"],
};

await test("fragments sort deterministically, survive pathspecs and filters, nest headings, and format", (t) => {
  const f = fixture(t, { unreleased: false });
  const fragments = join(f.writer, "changelog.d");
  mkdirSync(join(fragments, "nested"), { recursive: true });
  for (const [file, body] of /** @type {const} */ ([
    ["10-first.md", "* First fragment note.\n"],
    ["20-second.md", "## Added\n\n* Second fragment note.\n"],
    ["fix-[1].md", "* A note for fix-[1].md.\n"],
    ["fix-1.md", "* A note for fix-1.md.\n"],
    ["R*.md", "* A note for R*.md.\n"],
    ["README.md", "# Release fragments\n"],
    ["nested/hidden.md", "Hidden\n"],
    ["other.txt", "Ignored\n"],
  ])) {
    writeFileSync(join(fragments, file), body);
  }
  symlinkSync("README.md", join(fragments, "symlink.md"));
  writeFileSync(join(f.writer, ".gitattributes"), "CHANGELOG.md text eol=crlf\n");
  writeFileSync(
    join(f.writer, "format.cjs"),
    `const fs = require("node:fs");
const path = "CHANGELOG.md";
fs.writeFileSync(path, fs.readFileSync(path, "utf8").replace(/^\\* /gm, "- ").replace(/\\r?\\n/g, "\\r\\n"));
`,
  );
  const manifest = read(join(f.writer, "package.json"));
  write(join(f.writer, "package.json"), { ...manifest, scripts: { format: "node format.cjs" } });
  const main = f.advance("Add literal and ordered fragments");
  assert.deepEqual(treeFragments(f.writer, main).paths, [
    "changelog.d/10-first.md",
    "changelog.d/20-second.md",
    "changelog.d/R*.md",
    "changelog.d/fix-1.md",
    "changelog.d/fix-[1].md",
  ]);
  git(f.writer, "tag", "v999999999999999999.0.0");
  git(f.writer, "push", "--quiet", "origin", "v999999999999999999.0.0");

  success(f.reconcile());
  assert.equal(f.version(), "4.0.1");
  assert.equal(
    f.remoteGit("ls-tree", "-r", "--name-only", "main", "--", "changelog.d"),
    [
      "changelog.d/README.md",
      "changelog.d/nested/hidden.md",
      "changelog.d/other.txt",
      "changelog.d/symlink.md",
    ].join("\n"),
  );
  const notes = rawChangelog(f);
  assert.ok(notes.endsWith("\n"));
  assert.doesNotMatch(notes, /\r/);
  assert.match(readFileSync(join(f.source, "CHANGELOG.md"), "utf8"), /\r\n/);
  const block =
    /<!-- npm-release:unreleased:start -->\n([\s\S]*?)\n<!-- npm-release:unreleased:end -->/.exec(
      notes,
    )?.[1];
  assert.equal(
    block,
    [
      "- First fragment note.",
      "### Added\n\n- Second fragment note.",
      "- A note for R*.md.",
      "- A note for fix-1.md.",
      "- A note for fix-[1].md.",
    ].join("\n\n"),
  );
  const section = notes.slice(notes.indexOf("## 4.0.1"), notes.indexOf("## 4.0.0"));
  assert.ok(section.includes("<!-- npm-release:unreleased:end -->"));
  assert.match(section, /\n- Add literal and ordered fragments\n/);
});

await test("changelog versioning preserves fenced containers, tight headings, and line endings", (t) => {
  const f = fixture(t);
  const path = join(f.source, "CHANGELOG.md");
  const header = "# Changes\n\n````md\n## 4.0.1\n```\n## Unreleased\n````";
  const current = [
    header,
    "## Unreleased\n\n   ~~~~md\n## Unreleased\n## Example\n   ~~~~\n- Current",
    "## 4.0.0\n\nOld release",
  ].join("\n\n");
  writeFileSync(path, current.replaceAll("\n", "\r\n"));
  stageVersion(f.source, releaseNotes);
  const changelog = readFileSync(path, "utf8");
  assert.ok(changelog.startsWith(header));
  assert.match(
    changelog,
    /<!-- npm-release:unreleased:start -->\n {3}~~~~md\n## Unreleased\n## Example\n {3}~~~~/,
  );
  assert.match(changelog, /### Fragment section\n\n~~~md\n## Fragment example\n~~~/);
  assert.match(changelog, /### Generated\n\n```md\n## Generated example\n```/);
  assert.ok(changelog.endsWith("## 4.0.0\n\nOld release\n"));
  assert.doesNotMatch(changelog, /\r/);

  writeFileSync(path, "# Changes\n## Unreleased\n- Tight unreleased note.\n## 4.0.0\nPrevious.\n");
  stageVersion(f.source, { ...releaseNotes, fragmentNotes: [] });
  assert.match(
    readFileSync(path, "utf8"),
    /## 4\.0\.1[\s\S]*- Tight unreleased note\.[\s\S]*## 4\.0\.0\nPrevious\./,
  );

  writeFileSync(path, "");
  stageVersion(f.source, releaseNotes);
  const empty = readFileSync(path, "utf8");
  assert.ok(empty.startsWith("## 4.0.1 - "));
  assert.equal(empty.match(/\n+$/)?.[0], "\n");

  const orderedFence = "~~~js\n   example()\n   ~~~";
  const examples = [
    "- ```md\n  ## fake\n  ```",
    "1. ```js\n   code()\n   ```",
    "> ```js\n> code()\n> ```",
    "- > ```md\n  > ## quoted list\n  > ```",
    "> > + Intro\n> >\n> >   ~~~~md\n> >   ## nested\n> >     ~~~~~",
    "+\t~~~md\n\t## tab-indented\n\t~~~",
    "1) Intro\n\n   ```md\n   ## continuation\n     ```",
    "Steps:\n2. ~~~js\n   example()",
    "Steps:\n1.\n    ~~~js\n    example()",
    `Steps:\n\n2. ${orderedFence}`,
    `Steps:\n1. ${orderedFence}`,
    `Steps:\n===\n2. ${orderedFence}`,
    `Steps:\n---\n2. ${orderedFence}`,
    `Steps:\n* * *\n2. ${orderedFence}`,
    `### Heading\n2. ${orderedFence}`,
    `    Indented code\n2. ${orderedFence}`,
    `<!--\n## Commented heading\n\`\`\`md\n-->\n2. ${orderedFence}`,
    "> <!--\n> ## Quoted comment\n> ~~~\n> -->\n> 2. ~~~js\n>    example()\n>    ~~~",
    "> Steps:\n> 2. ~~~js\n>    example()",
  ];
  const preamble = "# Changes\n\n<!--\n## 4.0.1\n~~~\n-->\n\n> > ```md\n> > ## 4.0.1";
  writeFileSync(path, `${preamble}\n\n## Unreleased\n\n## 4.0.0\n\nPrevious release.\n`);
  stageVersion(f.source, {
    ...releaseNotes,
    fragmentNotes: ["## Fragment notes", ...examples],
  });
  const staged = readFileSync(path, "utf8");
  assert.ok(staged.startsWith(`${preamble}\n\n## Unreleased`));
  assert.match(staged, /^### Fragment notes$/m);
  for (const example of examples) {
    assert.ok(staged.includes(example), `Changed the example: ${example}`);
  }
});

await test("changelogHeadings and changelogSection normalize CRLF and CR line endings", () => {
  const crlf = [
    "# Changelog",
    "",
    "## 1.2.3 - 2026-12-30",
    "",
    "- Fix bug",
    "",
    "```md",
    "## 1.2.3 - fenced",
    "```",
    "",
    "## 1.2.2",
    "",
    "Old release",
    "",
  ].join("\r\n");
  const headings = changelogHeadings(crlf);
  assert.deepEqual(
    headings.map(({ line }) => line),
    ["## 1.2.3 - 2026-12-30", "## 1.2.2"],
  );
  const section = changelogSection(crlf, headings, versionHeadingPattern("1.2.3"));
  assert.ok(section !== null);
  assert.equal(section.body.trim(), "- Fix bug\n\n```md\n## 1.2.3 - fenced\n```");

  const cr = "# Changelog\r## 1.2.3\r- Note\r## 1.2.2\rOld\r";
  const crSection = changelogSection(cr, changelogHeadings(cr), versionHeadingPattern("1.2.3"));
  assert.ok(crSection !== null);
  assert.equal(crSection.body.trim(), "- Note");
});

await test("malformed changelog sections, fragments, and supersession markers fail before metadata changes", (t) => {
  const f = fixture(t);
  const { source } = f;
  const path = join(source, "CHANGELOG.md");
  const manifest = join(source, "package.json");
  const lock = join(source, "package-lock.json");
  const before = [readFileSync(manifest, "utf8"), readFileSync(lock, "utf8")];
  const pending =
    "<!-- npm-release:unreleased:start -->\nCurated note\n<!-- npm-release:unreleased:end -->";
  const carriedStart = "<!-- npm-release:carried:start -->";
  const carriedEnd = "<!-- npm-release:carried:end -->";
  const recovery = { ...releaseNotes, supersededVersion: "4.0.0" };
  const fence = /Unclosed fenced code block/;
  const comment = /Unclosed top-level HTML comment/;
  const cases = /** @type {const} */ ([
    ["```md\n", releaseNotes, fence],
    ["# Changes\n\n~~~~md\n## Example\n~~~", releaseNotes, fence],
    ["# Changes\n\n<!-- draft\n## Unreleased\n## 4.0.0", releaseNotes, comment],
    ["# Changes\n", { ...releaseNotes, fragmentNotes: ["- ~~~md\n  ## Example\n"] }, fence],
    ["# Changes\n", { ...releaseNotes, fragmentNotes: ["> > ```md\n> > ## Example\n\n"] }, fence],
    [
      "# Changes\n",
      { ...releaseNotes, fragmentNotes: ["Steps:\n\n2. ~~~js\n   example()"] },
      fence,
    ],
    [
      "# Changes\n",
      { ...releaseNotes, fragmentNotes: ["Steps:\n01) ~~~js\n    example()"] },
      fence,
    ],
    ["# Changes\n", { ...releaseNotes, fragmentNotes: ["<!-- draft\n## Example\n"] }, comment],
    ["## [v4.0.1] - yesterday\n", releaseNotes, /already has a heading/],
    ["## Unreleased\n\n## [UNRELEASED]\n", releaseNotes, /Duplicate changelog heading/],
    [`## Unreleased\n\n${pending}`, releaseNotes, /embedded npm-release markers/],
    ["# Changes\n", { ...releaseNotes, fragmentNotes: [pending] }, /embedded npm-release markers/],
    ["# Changes\n", { ...releaseNotes, notes: pending }, /embedded npm-release markers/],
    ["# Changes\n", recovery, /superseded version changelog section is missing/],
    ["## 4.0.0\n\n## [4.0.0]\n", recovery, /Duplicate changelog heading/],
    ["## 4.0.0\n\nMissing markers\n", recovery, /note markers are missing or ambiguous/],
    [`## 4.0.0\n\n${pending}\n${pending}`, recovery, /note markers are missing or ambiguous/],
    [`## 4.0.0\n\n${pending}\n${carriedStart}`, recovery, /note markers are missing or ambiguous/],
    [
      `## 4.0.0\n\n${carriedEnd}\n${pending}\n${carriedStart}`,
      recovery,
      /note markers are missing or ambiguous/,
    ],
    [
      `## 4.0.0\n\n${carriedStart}\n${pending}\n${carriedEnd}`,
      recovery,
      /note markers overlap or are out of order/,
    ],
    ["# Changes\n", { ...recovery, supersededVersion: "4.0.0-rc.1" }, /stable x\.y\.z/],
  ]);
  for (const [changelog, spec, error] of cases) {
    writeFileSync(path, changelog);
    assert.throws(
      () => stageVersion(source, { ...spec, fragmentNotes: [...spec.fragmentNotes] }),
      error,
    );
    assert.deepEqual([readFileSync(manifest, "utf8"), readFileSync(lock, "utf8")], before);
    assert.equal(readFileSync(path, "utf8"), changelog);
  }
  writeFileSync(
    path,
    `## 4.0.0\n\n${pending}\n${carriedStart}\n## Carried\n\n~~~md\n## Literal\n~~~\n${carriedEnd}`,
  );
  stageVersion(source, recovery);
  assert.match(
    readFileSync(path, "utf8"),
    /<!-- npm-release:carried:start -->\n### Carried\n\n~~~md\n## Literal\n~~~\n\nCurated note\n<!-- npm-release:carried:end -->/,
  );
});

await test("an unclosed committed fragment aborts reconciliation before staging version metadata", (t) => {
  const f = fixture(t);
  const dir = join(f.writer, "changelog.d");
  mkdirSync(dir);
  writeFileSync(join(dir, "unclosed.md"), "~~~md\n## Example\n");
  const main = f.advance("Add an unclosed Markdown block");
  const result = f.reconcile();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unclosed fenced code block/);
  assert.equal(f.ref(), main);
  assert.match(readFileSync(join(f.source, "package.json"), "utf8"), /"version": "4\.0\.0"/);
  assert.equal(readFileSync(f.output, "utf8"), "");
});
