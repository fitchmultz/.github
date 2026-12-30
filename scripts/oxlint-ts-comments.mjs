import { definePlugin } from "@oxlint/plugins";

const typeTest = /\.(?:test|spec)-d\.[cm]?ts$/;
const directive = /^[\s/*]*@ts-(ignore|nocheck|expect-error)(.*)$/i;
const lineBreak = /\r\n|[\r\n\u2028\u2029]/;
const violationMessage =
  "Only @ts-expect-error with a description of at least 10 characters in a *.test-d or *.spec-d TypeScript file is allowed.";

/** @param {string} line @param {boolean} negativeTest */
function forbidden(line, negativeTest) {
  const match = directive.exec(line);
  if (!match) {
    return false;
  }
  const [, kind, description = ""] = match;
  return !negativeTest || kind !== "expect-error" || !/^.{10}/u.test(description.trim());
}

/**
 * Finds each forbidden `@ts-*` directive line inside a comment value with its 0-based line and column offsets.
 * @param {string} filename
 * @param {string} value
 * @returns {{ lineOffset: number, columnOffset: number, length: number, message: string }[]}
 */
export function tsCommentViolations(filename, value) {
  const negativeTest = typeTest.test(filename);
  /** @type {{ lineOffset: number, columnOffset: number, length: number, message: string }[]} */
  const violations = [];
  for (const [lineOffset, line] of value.split(lineBreak).entries()) {
    if (forbidden(line, negativeTest)) {
      const index = line.search(/@ts-/i);
      const columnOffset = index >= 0 ? index : 0;
      violations.push({
        lineOffset,
        columnOffset,
        length: Math.max(1, line.length - columnOffset),
        message: violationMessage,
      });
    }
  }
  return violations;
}

/** @param {string} filename @param {string} value */
export function tsCommentViolation(filename, value) {
  return tsCommentViolations(filename, value)[0]?.message;
}

export default definePlugin({
  meta: { name: "repo-policy" },
  rules: {
    "ban-ts-comment": {
      meta: {
        type: "problem",
        docs: {
          description: "Allow only documented expected errors in negative type tests.",
        },
      },
      create(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              for (const violation of tsCommentViolations(context.filename, comment.value)) {
                if (violation.lineOffset === 0 && comment.loc.start.line === comment.loc.end.line) {
                  context.report({ node: comment, message: violation.message });
                } else {
                  const line = comment.loc.start.line + violation.lineOffset;
                  const column =
                    violation.lineOffset === 0
                      ? comment.loc.start.column + 2 + violation.columnOffset
                      : violation.columnOffset;
                  context.report({
                    loc: {
                      start: { line, column },
                      end: { line, column: column + violation.length },
                    },
                    message: violation.message,
                  });
                }
              }
            }
          },
        };
      },
    },
  },
});
