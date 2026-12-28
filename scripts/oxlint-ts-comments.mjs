import { definePlugin } from "@oxlint/plugins";

const typeTest = /\.(?:test|spec)-d\.[cm]?ts$/;
const directive = /^[\s/*]*@ts-(ignore|nocheck|expect-error)(.*)$/i;

/** @param {string} line @param {boolean} negativeTest */
function forbidden(line, negativeTest) {
  const match = directive.exec(line);
  if (!match) {
    return false;
  }
  const [, kind, description = ""] = match;
  return !negativeTest || kind !== "expect-error" || !/^.{10}/u.test(description.trim());
}

/** @param {string} filename @param {string} value */
export function tsCommentViolation(filename, value) {
  const negativeTest = typeTest.test(filename);
  return value.split(/[\r\n\u2028\u2029]/).some((line) => forbidden(line, negativeTest))
    ? "Only @ts-expect-error with a description of at least 10 characters in a *.test-d or *.spec-d TypeScript file is allowed."
    : undefined;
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
              const message = tsCommentViolation(context.filename, comment.value);
              if (message !== undefined) {
                context.report({ node: comment, message });
              }
            }
          },
        };
      },
    },
  },
});
