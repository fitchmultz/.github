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
        const negativeTest = typeTest.test(context.filename);
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (
                comment.value
                  .split(/[\r\n\u2028\u2029]/)
                  .some((line) => forbidden(line, negativeTest))
              ) {
                context.report({
                  node: comment,
                  message:
                    "Only @ts-expect-error with a description of at least 10 characters in a *.test-d or *.spec-d TypeScript file is allowed.",
                });
              }
            }
          },
        };
      },
    },
  },
});
