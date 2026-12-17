import { definePlugin } from "@oxlint/plugins";
const tsEscapeComment = /(?:^|\r?\n)[\s/*]*@ts-(?:ignore|nocheck|expect-error)/i;

export default definePlugin({
  meta: { name: "repo-policy" },
  rules: {
    "ban-ts-comment": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow @ts-ignore, @ts-nocheck, and @ts-expect-error in maintained source.",
        },
      },
      create(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (tsEscapeComment.test(comment.value)) {
                context.report({
                  node: comment,
                  message:
                    "TypeScript suppression comments (@ts-ignore, @ts-nocheck, @ts-expect-error) are forbidden in maintained source.",
                });
              }
            }
          },
        };
      },
    },
  },
});
