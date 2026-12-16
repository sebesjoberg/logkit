import type { Rule } from "eslint";
import { parsePlaceholders } from "../template.js";
import {
    findProperties,
    readOptions,
    resolveConstantTemplate,
    sharedOptionProperties,
    toLoggerCall,
} from "./shared.js";

export const placeholdersHaveProperties: Rule.RuleModule = {
    meta: {
        type: "problem",
        docs: {
            description: "Require every placeholder of a log message template to have a matching property",
        },
        schema: [{ type: "object", properties: sharedOptionProperties, additionalProperties: false }],
        messages: {
            missingProperty: "Placeholder {{placeholder}} has no property named '{{name}}'. Names are case-sensitive.",
            missingProperties: "The template has placeholders ({{placeholders}}) but the call passes no properties.",
            duplicatePlaceholder: "Placeholder {{placeholder}} is used more than once in the template.",
        },
    },
    create(context) {
        const options = readOptions(context);
        return {
            CallExpression(node) {
                const call = toLoggerCall(node, options.isLoggerName);
                if (call === undefined) return;
                const template = resolveConstantTemplate(call.template, context);
                if (template === undefined) return;
                const names = parsePlaceholders(template.value).map((placeholder) => placeholder.name);
                if (names.length === 0) return;

                const unique = new Set(names);
                for (const name of unique) {
                    if (names.indexOf(name) === names.lastIndexOf(name)) continue;
                    context.report({
                        node: call.template,
                        messageId: "duplicatePlaceholder",
                        data: { placeholder: `{${name}}` },
                    });
                }

                const properties = findProperties(call);
                if (properties.kind === "unknown") return;
                if (properties.kind === "none") {
                    context.report({
                        node: call.template,
                        messageId: "missingProperties",
                        data: { placeholders: [...unique].map((name) => `{${name}}`).join(", ") },
                    });
                    return;
                }
                for (const name of unique) {
                    // error(template, caught, properties) stores the caught value as the property "error".
                    if (properties.keys.has(name) || (properties.hasError && name === "error")) continue;
                    context.report({
                        node: call.template,
                        messageId: "missingProperty",
                        data: { placeholder: `{${name}}`, name },
                    });
                }
            },
        };
    },
};
