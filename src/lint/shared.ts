import type { Rule, Scope } from "eslint";
import type * as ESTree from "estree";

export type PlaceholderCasing = "PascalCase" | "camelCase";

export interface SharedOptions {
    /** Names of logger variables and members, or the source of a regular expression that matches them. */
    loggerNames?: readonly string[] | string;
    placeholderCasing?: PlaceholderCasing;
}

/** A logging call on something that is named like a logger. */
export interface LoggerCall {
    node: ESTree.CallExpression;
    method: string;
    /** The first argument. */
    template: ESTree.Expression;
}

/** A template whose text is known without running the code. */
export interface ConstantTemplate {
    value: string;
    /** The literal, when it is written in the call itself and can be edited there. */
    literal: ESTree.Literal | ESTree.TemplateLiteral | undefined;
}

export type PropertiesArgument =
    | { kind: "none" }
    | { kind: "unknown" }
    | { kind: "object"; node: ESTree.ObjectExpression; keys: Map<string, ESTree.Property>; hasError: boolean };

export const settingsKey = "logkit";

export const sharedOptionProperties = {
    loggerNames: {
        anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
    },
    placeholderCasing: { enum: ["PascalCase", "camelCase"] },
} as const;

export const logMethods: ReadonlySet<string> = new Set(["log", "debug", "info", "warn", "error"]);
const defaultLoggerNames = /^(?:log|logger)$|(?:Log|Logger)$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readLoggerNames(value: unknown): readonly string[] | string | undefined {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
    return undefined;
}

function readCasing(value: unknown): PlaceholderCasing | undefined {
    return value === "PascalCase" || value === "camelCase" ? value : undefined;
}

/** Reads a rule's options object, falling back to the plugin's shared settings. */
export function readOptions(context: Rule.RuleContext): Required<Pick<SharedOptions, "placeholderCasing">> & {
    isLoggerName: (name: string) => boolean;
} {
    const first: unknown = context.options[0];
    const own = isRecord(first) ? first : {};
    const sharedSettings: unknown = context.settings[settingsKey];
    const shared = isRecord(sharedSettings) ? sharedSettings : {};
    const loggerNames = readLoggerNames(own.loggerNames) ?? readLoggerNames(shared.loggerNames);
    const casing = readCasing(first) ?? readCasing(own.placeholderCasing) ?? readCasing(shared.placeholderCasing);

    const pattern = typeof loggerNames === "string" ? new RegExp(loggerNames) : defaultLoggerNames;
    const names = Array.isArray(loggerNames) ? new Set(loggerNames) : undefined;
    return {
        placeholderCasing: casing ?? "PascalCase",
        isLoggerName: (name) => name !== "console" && (names?.has(name) ?? pattern.test(name)),
    };
}

export function propertyName(member: ESTree.MemberExpression): string | undefined {
    if (member.computed) return undefined;
    return member.property.type === "Identifier" || member.property.type === "PrivateIdentifier"
        ? member.property.name
        : undefined;
}

function isLogger(node: ESTree.Expression | ESTree.Super, isLoggerName: (name: string) => boolean): boolean {
    if (node.type === "Identifier") return isLoggerName(node.name);
    if (node.type === "MemberExpression") {
        const name = propertyName(node);
        return name !== undefined && isLoggerName(name);
    }
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression") {
        return propertyName(node.callee) === "child" && isLogger(node.callee.object, isLoggerName);
    }
    return false;
}

export function toLoggerCall(
    node: ESTree.CallExpression,
    isLoggerName: (name: string) => boolean,
): LoggerCall | undefined {
    if (node.callee.type !== "MemberExpression") return undefined;
    const method = propertyName(node.callee);
    if (method === undefined || !logMethods.has(method)) return undefined;
    if (!isLogger(node.callee.object, isLoggerName)) return undefined;
    const template = node.arguments[0];
    if (template === undefined || template.type === "SpreadElement") return undefined;
    return { node, method, template };
}

export function findVariable(scope: Scope.Scope | null, name: string): Scope.Variable | undefined {
    for (let current = scope; current !== null; current = current.upper) {
        const variable = current.set.get(name);
        if (variable !== undefined) return variable;
    }
    return undefined;
}

/** The text of a string literal or of a template literal without `${}`. */
export function literalText(node: ESTree.Node): string | undefined {
    if (node.type === "Literal") return typeof node.value === "string" ? node.value : undefined;
    if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
        return node.quasis[0]?.value.cooked ?? undefined;
    }
    return undefined;
}

function constantText(node: ESTree.Node, context: Rule.RuleContext, followIdentifier: boolean): string | undefined {
    const literal = literalText(node);
    if (literal !== undefined) return literal;
    if (node.type === "BinaryExpression" && node.operator === "+") {
        const left = constantText(node.left, context, followIdentifier);
        const right = constantText(node.right, context, followIdentifier);
        return left === undefined || right === undefined ? undefined : left + right;
    }
    if (node.type === "Identifier" && followIdentifier) {
        const definition = findVariable(context.sourceCode.getScope(node), node.name)?.defs;
        const [only] = definition ?? [];
        if (definition?.length !== 1 || only === undefined || only.type !== "Variable") return undefined;
        if (only.parent.kind !== "const" || only.node.init === null || only.node.init === undefined) return undefined;
        // One step only: a const that names another const is rare for messages and keeps this cheap.
        return constantText(only.node.init, context, false);
    }
    return undefined;
}

export function resolveConstantTemplate(
    node: ESTree.Expression,
    context: Rule.RuleContext,
): ConstantTemplate | undefined {
    const value = constantText(node, context, true);
    if (value === undefined) return undefined;
    const isLiteral = node.type === "Literal" || node.type === "TemplateLiteral";
    return { value, literal: isLiteral ? node : undefined };
}

function keyName(property: ESTree.Property): string | undefined {
    if (property.computed) return undefined;
    if (property.key.type === "Identifier") return property.key.name;
    if (
        property.key.type === "Literal" &&
        (typeof property.key.value === "string" || typeof property.key.value === "number")
    ) {
        return String(property.key.value);
    }
    return undefined;
}

function readObject(node: ESTree.ObjectExpression, hasError: boolean): PropertiesArgument {
    const keys = new Map<string, ESTree.Property>();
    for (const property of node.properties) {
        if (property.type !== "Property") return { kind: "unknown" };
        const name = keyName(property);
        if (name === undefined) return { kind: "unknown" };
        keys.set(name, property);
    }
    return { kind: "object", node, keys, hasError };
}

/**
 * Finds the properties argument of a logging call. At runtime `error(template, x)` reads a plain object `x` as
 * properties and anything else as the caught value; without types only an object literal is known to be
 * properties, so any other second argument of a two-argument `error` call is left unjudged.
 */
export function findProperties(call: LoggerCall): PropertiesArgument {
    const [, second, third] = call.node.arguments;
    if (call.method === "error" && third !== undefined) {
        return third.type === "ObjectExpression" ? readObject(third, true) : { kind: "unknown" };
    }
    if (second === undefined) return { kind: "none" };
    return second.type === "ObjectExpression" ? readObject(second, false) : { kind: "unknown" };
}

const pascalPattern = /^[A-Z][A-Za-z0-9]*$/;
const camelPattern = /^[a-z][A-Za-z0-9]*$/;

export function hasCasing(name: string, casing: PlaceholderCasing): boolean {
    return (casing === "PascalCase" ? pascalPattern : camelPattern).test(name);
}

/** Converts a name to the casing, or returns `undefined` when no valid name comes out of it. */
export function toCasing(name: string, casing: PlaceholderCasing): string | undefined {
    const parts = name.split(/[^A-Za-z0-9]+/).filter((part) => part !== "");
    const pascal = parts.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");
    const converted =
        casing === "PascalCase"
            ? pascal
            : pascal.replace(/^[A-Z]+(?=[A-Z][a-z]|$)|^[A-Z]/, (start) => start.toLowerCase());
    return hasCasing(converted, casing) ? converted : undefined;
}

/** The name a value gets as a placeholder: the last part of `order.id`, and none for a value that is not a name. */
function valueName(node: ESTree.Expression): string | undefined {
    if (node.type === "Identifier") return node.name;
    if (node.type !== "MemberExpression" || node.computed || node.property.type !== "Identifier") return undefined;
    if (
        node.object.type === "Super" ||
        (node.object.type !== "ThisExpression" && valueName(node.object) === undefined)
    ) {
        return undefined;
    }
    return node.property.name;
}

/** A piece of a message that is built at the call site: literal text, or a value. */
export type MessagePart = string | ESTree.Expression;

export function templateLiteralParts(template: ESTree.TemplateLiteral): MessagePart[] | undefined {
    const parts: MessagePart[] = [];
    for (const [index, quasi] of template.quasis.entries()) {
        if (typeof quasi.value.cooked !== "string") return undefined;
        parts.push(quasi.value.cooked);
        const expression = template.expressions[index];
        if (expression !== undefined) parts.push(expression);
    }
    return parts;
}

/**
 * Turns text and values into the source of a constant template and of its properties object: the parts of
 * `Saved order ${order.id}` become `"Saved order {Id}"` and `{ Id: order.id }`. There is no result when a value
 * has no name, two values get the same name, or the text has braces of its own.
 */
export function toPlaceholderMessage(
    parts: readonly MessagePart[],
    casing: PlaceholderCasing,
    textOf: (node: ESTree.Node) => string,
): { template: string; properties: string | undefined } | undefined {
    let message = "";
    const properties: string[] = [];
    const names = new Set<string>();
    for (const part of parts) {
        if (typeof part === "string") {
            if (/[{}]/.test(part)) return undefined;
            message += part;
            continue;
        }
        const source = valueName(part);
        const name = source === undefined ? undefined : toCasing(source, casing);
        if (name === undefined || names.has(name)) return undefined;
        names.add(name);
        message += `{${name}}`;
        properties.push(part.type === "Identifier" && part.name === name ? name : `${name}: ${textOf(part)}`);
    }
    return {
        template: JSON.stringify(message),
        properties: properties.length === 0 ? undefined : `{ ${properties.join(", ")} }`,
    };
}
