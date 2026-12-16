import type { Rule } from "eslint";
import type * as ESTree from "estree";
import {
    readOptions,
    resolveConstantTemplate,
    sharedOptionProperties,
    templateLiteralParts,
    toLoggerCall,
    toPlaceholderMessage,
} from "./shared.js";
import type { PlaceholderCasing } from "./shared.js";

/** `Saved order ${order.id}` becomes `"Saved order {Id}", { Id: order.id }` when every value has a name. */
function rewrite(
    template: ESTree.TemplateLiteral,
    casing: PlaceholderCasing,
    textOf: (node: ESTree.Node) => string,
): string | undefined {
    const parts = templateLiteralParts(template);
    const message = parts === undefined ? undefined : toPlaceholderMessage(parts, casing, textOf);
    return message?.properties === undefined ? undefined : `${message.template}, ${message.properties}`;
}

export const constantTemplate: Rule.RuleModule = {
    meta: {
        type: "problem",
        docs: {
            description: "Require the message template of a logging call to be a constant string",
        },
        hasSuggestions: true,
        schema: [{ type: "object", properties: sharedOptionProperties, additionalProperties: false }],
        messages: {
            notConstant:
                "The log message template must be a constant string. Put each value in a {Placeholder} and pass it in the properties object.",
            usePlaceholders: "Use placeholders and a properties object",
        },
    },
    create(context) {
        const options = readOptions(context);
        return {
            CallExpression(node) {
                const call = toLoggerCall(node, options.isLoggerName);
                if (call === undefined || resolveConstantTemplate(call.template, context) !== undefined) return;
                const { template } = call;
                const replacement =
                    template.type === "TemplateLiteral" && node.arguments.length === 1
                        ? rewrite(template, options.placeholderCasing, (part) => context.sourceCode.getText(part))
                        : undefined;
                context.report({
                    node: template,
                    messageId: "notConstant",
                    suggest:
                        replacement === undefined
                            ? []
                            : [
                                  {
                                      messageId: "usePlaceholders",
                                      fix: (fixer) => fixer.replaceText(template, replacement),
                                  },
                              ],
                });
            },
        };
    },
};
