import type { Rule } from "eslint";
import type * as ESTree from "estree";
import { parsePlaceholders } from "../template.js";
import type { Placeholder } from "../template.js";
import {
    findProperties,
    hasCasing,
    readOptions,
    resolveConstantTemplate,
    sharedOptionProperties,
    toCasing,
    toLoggerCall,
} from "./shared.js";
import type { PropertiesArgument } from "./shared.js";

/**
 * Where the placeholders sit in the literal's source text. Escapes make source and value differ, so the positions
 * are used only when the source holds the same placeholders as the value.
 */
function placeholdersInSource(
    literal: ESTree.Literal | ESTree.TemplateLiteral,
    names: readonly string[],
    textOf: (node: ESTree.Node) => string,
): { placeholders: Placeholder[]; offset: number } | undefined {
    if (literal.range === undefined) return undefined;
    const placeholders = parsePlaceholders(textOf(literal));
    if (placeholders.length !== names.length || placeholders.some((found, index) => found.name !== names[index])) {
        return undefined;
    }
    return { placeholders, offset: literal.range[0] };
}

function canRenameKey(properties: PropertiesArgument, from: string, to: string): boolean {
    if (properties.kind !== "object" || properties.keys.has(to)) return false;
    return properties.keys.get(from)?.key.type === "Identifier";
}

export const placeholderCasing: Rule.RuleModule = {
    meta: {
        type: "suggestion",
        docs: {
            description: "Require one casing convention for the placeholder names of log message templates",
        },
        fixable: "code",
        schema: [
            {
                anyOf: [
                    { enum: ["PascalCase", "camelCase"] },
                    { type: "object", properties: sharedOptionProperties, additionalProperties: false },
                ],
            },
        ],
        messages: {
            casing: "Placeholder {{placeholder}} is not in {{casing}}.",
        },
    },
    create(context) {
        const options = readOptions(context);
        const casing = options.placeholderCasing;
        const textOf = (node: ESTree.Node): string => context.sourceCode.getText(node);
        return {
            CallExpression(node) {
                const call = toLoggerCall(node, options.isLoggerName);
                if (call === undefined) return;
                const template = resolveConstantTemplate(call.template, context);
                if (template === undefined) return;
                const names = parsePlaceholders(template.value).map((placeholder) => placeholder.name);
                const properties = findProperties(call);
                const source =
                    template.literal === undefined ? undefined : placeholdersInSource(template.literal, names, textOf);

                const renames = new Map<string, string>();
                const flagged: string[] = [];
                for (const [index, name] of names.entries()) {
                    if (hasCasing(name, casing) || names.indexOf(name) !== index) continue;
                    // The library itself names the caught value of error(template, caught) "error".
                    if (call.method === "error" && name === "error") continue;
                    flagged.push(name);
                    const renamed = toCasing(name, casing);
                    if (
                        renamed !== undefined &&
                        source !== undefined &&
                        !names.includes(renamed) &&
                        canRenameKey(properties, name, renamed)
                    ) {
                        renames.set(name, renamed);
                    }
                }

                // Every report carries the renames of the whole call, so one pass of --fix settles it.
                function fixAll(fixer: Rule.RuleFixer): Rule.Fix[] {
                    const fixes: Rule.Fix[] = [];
                    if (source === undefined || properties.kind !== "object") return fixes;
                    for (const [name, renamed] of renames) {
                        const property = properties.keys.get(name);
                        if (property === undefined) continue;
                        fixes.push(
                            property.shorthand
                                ? fixer.replaceText(property, `${renamed}: ${name}`)
                                : fixer.replaceText(property.key, renamed),
                        );
                        for (const [position, placeholder] of source.placeholders.entries()) {
                            if (names[position] !== name) continue;
                            const range: [number, number] = [
                                source.offset + placeholder.start,
                                source.offset + placeholder.end,
                            ];
                            fixes.push(fixer.replaceTextRange(range, `{${renamed}}`));
                        }
                    }
                    return fixes;
                }

                for (const name of flagged) {
                    context.report({
                        node: call.template,
                        messageId: "casing",
                        data: { placeholder: `{${name}}`, casing },
                        fix: renames.has(name) ? fixAll : null,
                    });
                }
            },
        };
    },
};
