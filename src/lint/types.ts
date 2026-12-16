// The parts of the linter's rule API and of the ESTree syntax tree that the rules use, written out here so that the
// declarations of the lint entry import nothing from `eslint` or `estree`. A project that runs the plugin only
// through oxlint then type-checks without ESLint installed. The tests check that ESLint's types accept the plugin
// and that ESTree's nodes and ESLint's scopes fit the types here.

/** A rule as ESLint and oxlint load it. Only the linter calls `create`, with its own context and nodes. */
export interface LintRule {
    meta: {
        type: "problem" | "suggestion";
        docs: { description: string };
        fixable?: "code";
        hasSuggestions?: boolean;
        /** JSON Schema of the options. */
        schema: object[];
        messages: Record<string, string>;
    };
    create(context: unknown): { CallExpression?(node: unknown): void };
}

/** A configuration object for ESLint's flat config. */
export interface LintConfig {
    name: string;
    plugins?: Record<string, LintPlugin>;
    rules: Record<string, "off" | "warn" | "error">;
}

/** The plugin as ESLint and oxlint load it. */
export interface LintPlugin {
    meta: { name: string; version: string };
    rules: Record<string, LintRule>;
    configs: { recommended: LintConfig };
}

interface BaseNode {
    range?: readonly [number, number] | undefined;
}

export interface Identifier extends BaseNode {
    type: "Identifier";
    name: string;
}

export interface PrivateIdentifier extends BaseNode {
    type: "PrivateIdentifier";
    name: string;
}

export interface Super extends BaseNode {
    type: "Super";
}

export interface ThisExpression extends BaseNode {
    type: "ThisExpression";
}

export interface Literal extends BaseNode {
    type: "Literal";
    value?: unknown;
}

export interface TemplateElement extends BaseNode {
    type: "TemplateElement";
    value: { cooked?: string | null | undefined };
}

export interface TemplateLiteral extends BaseNode {
    type: "TemplateLiteral";
    quasis: readonly TemplateElement[];
    expressions: readonly Expression[];
}

export interface BinaryExpression extends BaseNode {
    type: "BinaryExpression";
    operator: string;
    left: Expression | PrivateIdentifier;
    right: Expression;
}

export interface MemberExpression extends BaseNode {
    type: "MemberExpression";
    object: Expression | Super;
    property: Expression | PrivateIdentifier;
    computed: boolean;
}

export interface CallExpression extends BaseNode {
    type: "CallExpression";
    callee: Expression | Super;
    arguments: readonly (Expression | SpreadElement)[];
}

export interface SpreadElement extends BaseNode {
    type: "SpreadElement";
}

export interface Property extends BaseNode {
    type: "Property";
    key: Expression | PrivateIdentifier;
    computed: boolean;
    shorthand: boolean;
}

export interface ObjectExpression extends BaseNode {
    type: "ObjectExpression";
    properties: readonly (Property | SpreadElement)[];
}

/** An expression whose parts the rules do not read. */
export interface OtherExpression extends BaseNode {
    type:
        | "ArrayExpression"
        | "ArrowFunctionExpression"
        | "AssignmentExpression"
        | "AwaitExpression"
        | "ChainExpression"
        | "ClassExpression"
        | "ConditionalExpression"
        | "FunctionExpression"
        | "ImportExpression"
        | "LogicalExpression"
        | "MetaProperty"
        | "NewExpression"
        | "SequenceExpression"
        | "TaggedTemplateExpression"
        | "UnaryExpression"
        | "UpdateExpression"
        | "YieldExpression";
}

export type Expression =
    | BinaryExpression
    | CallExpression
    | Identifier
    | Literal
    | MemberExpression
    | ObjectExpression
    | TemplateLiteral
    | ThisExpression
    | OtherExpression;

export type Node = Expression | PrivateIdentifier | Property | SpreadElement | Super | TemplateElement;

export interface Scope {
    upper: Scope | null;
    set: { get(name: string): Variable | undefined };
}

export interface Variable {
    defs: readonly Definition[];
}

/** Where a name is declared. Only a `const`, `let` or `var` declaration is read further. */
export type Definition =
    | { type: "Variable"; node: { init?: Expression | null | undefined }; parent: { kind: string } }
    | { type: "CatchClause" | "ClassName" | "FunctionName" | "ImplicitGlobalVariable" | "ImportBinding" | "Parameter" };

export interface Fix {
    range: readonly [number, number];
    text: string;
}

export interface RuleFixer {
    replaceText(node: Node, text: string): Fix;
    replaceTextRange(range: readonly [number, number], text: string): Fix;
}

export type FixFunction = (fixer: RuleFixer) => Fix | Fix[];

export interface ReportDescriptor {
    node: Node;
    messageId: string;
    data?: Record<string, string>;
    fix?: FixFunction | null;
    suggest?: { messageId: string; data?: Record<string, string>; fix: FixFunction }[];
}

export interface RuleContext {
    options: readonly unknown[];
    settings: Readonly<Record<string, unknown>>;
    sourceCode: {
        getText(node: Node): string;
        getScope(node: Node): Scope;
    };
    report(descriptor: ReportDescriptor): void;
}

/** A rule as the rules are written: `create` gets the context that the rules read. */
export interface Rule extends Omit<LintRule, "create"> {
    create(context: RuleContext): { CallExpression(node: CallExpression): void };
}
