import type { Rule } from "eslint";
import type * as ESTree from "estree";
import { readOptions, resolveConstantTemplate, sharedOptionProperties, toCasing, toLoggerCall } from "./shared.js";
import type { PlaceholderCasing } from "./shared.js";

function lastName(node: ESTree.Expression): string | undefined {
    if (node.type === "Identifier") return node.name;
    if (node.type !== "MemberExpression" || node.computed || node.property.type !== "Identifier") return undefined;
    if (
        node.object.type === "Super" ||
        (node.object.type !== "ThisExpression" && lastName(node.object) === undefined)
    ) {
        return undefined;
    }
    return node.property.name;
}

/** `Saved order ${order.id}` becomes `"Saved order {OrderId}", { OrderId: order.id }` when every value has a name. */
function rewrite(
    template: ESTree.TemplateLiteral,
    casing: PlaceholderCasing,
    textOf: (node: ESTree.Node) => string,
): string | undefined {
    let message = "";
    const properties: string[] = [];
    const names = new Set<string>();
    for (const [index, quasi] of template.quasis.entries()) {
        if (typeof quasi.value.cooked !== "string") return undefined;
        message += quasi.value.cooked;
        const expression = template.expressions[index];
        if (expression === undefined) continue;
        const source = lastName(expression);
        const name = source === undefined ? undefined : toCasing(source, casing);
        if (name === undefined || names.has(name)) return undefined;
        names.add(name);
        message += `{${name}}`;
        properties.push(
            expression.type === "Identifier" && expression.name === name ? name : `${name}: ${textOf(expression)}`,
        );
    }
    return `${JSON.stringify(message)}, { ${properties.join(", ")} }`;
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
