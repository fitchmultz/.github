const jsFile = /\.[cm]?jsx?$/i;
const tsEscapeComment = /(?:^|\r?\n)[\s/*]*@ts-(?:ignore|nocheck|expect-error)/i;

/**
 * @typedef {{ value: string }} CommentNode
 * @typedef {{
 *   filename: string,
 *   sourceCode: { getAllComments: () => readonly CommentNode[] },
 *   report: (diagnostic: { node: CommentNode, message: string }) => void,
 * }} RuleContext
 * @typedef {{ Program: () => void }} RuleVisitor
 * @typedef {{
 *   meta: {
 *     type: "problem",
 *     docs: { description: string },
 *   },
 *   create: (context: RuleContext) => RuleVisitor | Record<string, never>,
 * }} RuleDefinition
 */

/** @type {{ meta: { name: string }, rules: Record<string, RuleDefinition> }} */
const plugin = {
  meta: { name: "repo-policy" },
  rules: {
    "ban-ts-comment": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow @ts-ignore, @ts-nocheck, and @ts-expect-error in checked JavaScript files.",
        },
      },
      /** @param {RuleContext} context */
      create(context) {
        if (!jsFile.test(context.filename)) {
          return {};
        }
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (tsEscapeComment.test(comment.value)) {
                context.report({
                  node: comment,
                  message:
                    "TypeScript suppression comments (@ts-ignore, @ts-nocheck, @ts-expect-error) are forbidden in checked JavaScript files.",
                });
              }
            }
          },
        };
      },
    },
  },
};

export default plugin;
