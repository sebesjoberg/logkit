import type { Rule, Scope } from "eslint";
import type * as ESTree from "estree";
import {
    findVariable,
    isRecord,
    literalText,
    logMethods,
    propertyName,
    readOptions,
    sharedOptionProperties,
    templateLiteralParts,
    toPlaceholderMessage,
} from "./shared.js";
import type { MessagePart, PlaceholderCasing } from "./shared.js";

const defaultMethods = ["log", "debug", "info", "warn", "error"];
const defaultLoggers = ["log", "logger"];
const caughtNames = /^(?:e|err|error|ex|exception|caught|cause|reason)$/;
const formatSpecifier = /%[sdifoOcj]/;

function readStrings(value: unknown): string[] | undefined {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

// A function or a class named `log` is not a logger, and a call on it would not be a logging call.
function holdsValue(definition: Scope.Definition): boolean {
    if (definition.type === "ImportBinding" || definition.type === "Parameter") return true;
    if (definition.type !== "Variable") return false;
    const kind = definition.node.init?.type;
    return kind !== "FunctionExpression" && kind !== "ArrowFunctionExpression" && kind !== "ClassExpression";
}

function findLogger(scope: Scope.Scope, candidates: readonly string[]): string | undefined {
    return candidates.find((name) => {
        const definitions = findVariable(scope, name)?.defs ?? [];
        return definitions.length > 0 && definitions.every(holdsValue);
    });
}

interface Replacement {
    /** A fix keeps what is logged; a suggestion changes its shape and is for a person to accept. */
    kind: "fix" | "suggestion";
    arguments: string;
}

function replace(
    call: ESTree.CallExpression,
    method: string,
    casing: PlaceholderCasing,
    textOf: (node: ESTree.Node) => string,
): Replacement | undefined {
    const values: ESTree.Expression[] = [];
    for (const argument of call.arguments) {
        if (argument.type === "SpreadElement") return undefined;
        values.push(argument);
    }
    const [first, ...others] = values;
    if (first === undefined) return undefined;
    const text = literalText(first);
    if (text !== undefined && others.length === 0) {
        return /[{}]/.test(text) ? undefined : { kind: "fix", arguments: textOf(first) };
    }
    // console substitutes %s and its kin from the arguments that follow, which a template does not.
    if (text !== undefined && formatSpecifier.test(text)) return undefined;

    const last = others.at(-1);
    const caught =
        method === "error" && last?.type === "Identifier" && caughtNames.test(last.name) ? others.pop() : undefined;

    const parts: MessagePart[] | undefined =
        first.type === "TemplateLiteral" ? templateLiteralParts(first) : text === undefined ? undefined : [text];
    if (parts === undefined) return undefined;
    for (const other of others) parts.push(" ", literalText(other) ?? other);

    const message = toPlaceholderMessage(parts, casing, textOf);
    if (message === undefined) return undefined;
    const converted = [message.template, caught === undefined ? undefined : textOf(caught), message.properties];
    return { kind: "suggestion", arguments: converted.filter((part) => part !== undefined).join(", ") };
}

export const noConsole: Rule.RuleModule = {
    meta: {
        type: "suggestion",
        docs: {
            description: "Disallow logging through console where a logger should be used",
        },
        fixable: "code",
        hasSuggestions: true,
        schema: [
            {
                type: "object",
                properties: {
                    allow: { type: "array", items: { type: "string" }, uniqueItems: true },
                    methods: { type: "array", items: { type: "string" }, uniqueItems: true },
                    logger: { type: "string" },
                    placeholderCasing: sharedOptionProperties.placeholderCasing,
                },
                additionalProperties: false,
            },
        ],
        messages: {
            unexpected: "Unexpected console.{{method}}. Log through the logger instead.",
            useLogger: "Use {{logger}}.{{method}} with placeholders and a properties object",
        },
    },
    create(context) {
        const first: unknown = context.options[0];
        const own = isRecord(first) ? first : {};
        const allowed = new Set(readStrings(own.allow));
        const reported = new Set((readStrings(own.methods) ?? defaultMethods).filter((name) => !allowed.has(name)));
        const loggers = typeof own.logger === "string" ? [own.logger] : defaultLoggers;
        const casing = readOptions(context).placeholderCasing;
        const textOf = (node: ESTree.Node): string => context.sourceCode.getText(node);
        return {
            CallExpression(node) {
                const { callee } = node;
                if (callee.type !== "MemberExpression" || callee.object.type !== "Identifier") return;
                if (callee.object.name !== "console") return;
                const method = propertyName(callee);
                if (method === undefined || !reported.has(method)) return;
                const scope = context.sourceCode.getScope(node);
                const local = findVariable(scope, "console");
                if (local !== undefined && local.defs.length > 0) return;

                const logger = logMethods.has(method) ? findLogger(scope, loggers) : undefined;
                const replacement = logger === undefined ? undefined : replace(node, method, casing, textOf);
                if (logger === undefined || replacement === undefined) {
                    context.report({ node: callee, messageId: "unexpected", data: { method } });
                    return;
                }
                // The logger's log() is an alias of info(), kept for this move; info says what the level is.
                const loggerMethod = method === "log" ? "info" : method;
                const rewrite = (fixer: Rule.RuleFixer): Rule.Fix =>
                    fixer.replaceText(node, `${logger}.${loggerMethod}(${replacement.arguments})`);
                context.report({
                    node: callee,
                    messageId: "unexpected",
                    data: { method },
                    fix: replacement.kind === "fix" ? rewrite : null,
                    suggest:
                        replacement.kind === "suggestion"
                            ? [{ messageId: "useLogger", data: { logger, method: loggerMethod }, fix: rewrite }]
                            : [],
                });
            },
        };
    },
};
