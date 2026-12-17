import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint, RuleTester } from "eslint";
import type { Linter, Rule, Scope } from "eslint";
import type { SimpleCallExpression } from "estree";
import { describe, expect, expectTypeOf, it } from "vitest";
import { configs, meta, plugin, rules } from "../../src/lint.js";
import type { CallExpression, Scope as LocalScope } from "../../src/lint/types.js";
import { renderTemplate } from "../../src/core/render.js";
import { parsePlaceholders } from "../../src/core/template.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: "module" } });

function ruleNamed(name: string) {
    const rule = rules[name];
    if (rule === undefined) throw new Error(`no rule named ${name}`);
    return rule;
}

const notConstant = { messageId: "notConstant", suggestions: [] };

tester.run("constant-template", ruleNamed("constant-template"), {
    valid: [
        'log.info("Loaded {Count} orders", { Count: 3 });',
        "logger.warn(`Order is late`);",
        'const message = "Order {OrderId} is late"; logger.warn(message, { OrderId: 7 });',
        "const message = `Order is late`; function report() { this.log.warn(message); }",
        'logger.error("Could not save " + "order {OrderId}", error, { OrderId: 7 });',
        "console.log(`Saved order ${orderId}`);",
        "audit.info(`Saved order ${orderId}`);",
        "logger.child(`orders ${area}`).info('Loaded');",
        "logger.flush(`${name}`);",
        { code: "logger.info(`Saved order ${orderId}`);", options: [{ loggerNames: ["audit"] }] },
    ],
    invalid: [
        {
            code: "log.info(`Saved order ${order.id} for ${customer}`);",
            errors: [
                {
                    messageId: "notConstant",
                    suggestions: [
                        {
                            messageId: "usePlaceholders",
                            output: 'log.info("Saved order {Id} for {Customer}", { Id: order.id, Customer: customer });',
                        },
                    ],
                },
            ],
        },
        {
            code: "this.orderLog.debug(`Loaded ${count} orders`);",
            options: [{ placeholderCasing: "camelCase" }],
            errors: [
                {
                    messageId: "notConstant",
                    suggestions: [
                        {
                            messageId: "usePlaceholders",
                            output: 'this.orderLog.debug("Loaded {count} orders", { count });',
                        },
                    ],
                },
            ],
        },
        { code: "logger.warn(`Saved order ${orderId}`, { area });", errors: [notConstant] },
        { code: "logger.warn(`Took ${end - start} ms`);", errors: [notConstant] },
        { code: "logger.warn(`Order ${a.id} replaces ${b.id}`);", errors: [notConstant] },
        { code: "logger.warn(`Order {id} is ${state}`);", errors: [notConstant] },
        { code: 'logger.child("orders").warn("Saved order " + orderId);', errors: [notConstant] },
        { code: "function report(message) { ctx.logger.error(message); }", errors: [notConstant] },
        { code: 'let message = "Order is late"; logger.warn(message);', errors: [notConstant] },
        { code: "logger.info(describe(order));", errors: [notConstant] },
        {
            code: "audit.info(`Saved order ${orderId}`);",
            options: [{ loggerNames: ["audit"] }],
            errors: [{ messageId: "notConstant", suggestions: 1 }],
        },
        {
            code: "trail.info(`Saved order ${orderId}`);",
            settings: { logkit: { loggerNames: "^trail$" } },
            errors: [{ messageId: "notConstant", suggestions: 1 }],
        },
    ],
});

tester.run("placeholders-have-properties", ruleNamed("placeholders-have-properties"), {
    valid: [
        'log.info("Loaded orders");',
        'log.info("Loaded {Count} of {Total} orders", { Count: 3, Total: 9, Area: "north" });',
        'log.info("Loaded {Count} orders", { "Count": 3 });',
        'const message = "Order {OrderId} is late"; logger.warn(message, { OrderId });',
        'logger.info("Loaded {Count} orders", properties);',
        'logger.info("Loaded {Count} orders", { ...properties });',
        'logger.info("Loaded {Count} orders", { [key]: 3 });',
        'logger.error("Could not save order {OrderId}: {error}", caught, { OrderId: 7 });',
        'logger.error("Could not save order {OrderId}", caught);',
        'logger.error("Could not save order {OrderId}", caught, properties);',
        "logger.info(`Loaded ${count} orders`);",
        'console.log("Loaded {Count} orders");',
    ],
    invalid: [
        {
            code: 'log.info("Loaded {Count} of {Total} orders", { Count: 3 });',
            errors: [{ messageId: "missingProperty", data: { placeholder: "{Total}", name: "Total" } }],
        },
        {
            code: 'log.info("Loaded {Count} orders", { count: 3 });',
            errors: [{ messageId: "missingProperty", data: { placeholder: "{Count}", name: "Count" } }],
        },
        {
            code: 'this.log.warn("Order {OrderId} is {MinutesLate} minutes late");',
            errors: [{ messageId: "missingProperties", data: { placeholders: "{OrderId}, {MinutesLate}" } }],
        },
        {
            code: 'logger.child("orders").info("Moved {OrderId} next to {OrderId}", { OrderId: 7 });',
            errors: [{ messageId: "duplicatePlaceholder", data: { placeholder: "{OrderId}" } }],
        },
        {
            code: 'logger.error("Could not save order {OrderId}", caught, { Area: "north" });',
            errors: [{ messageId: "missingProperty", data: { placeholder: "{OrderId}", name: "OrderId" } }],
        },
        {
            code: 'logger.error("Could not save order {OrderId}: {error}", { OrderId: 7 });',
            errors: [{ messageId: "missingProperty", data: { placeholder: "{error}", name: "error" } }],
        },
        {
            code: 'const message = "Order {OrderId} is late"; logger.warn(message, {});',
            errors: [{ messageId: "missingProperty" }],
        },
    ],
});

tester.run("placeholder-casing", ruleNamed("placeholder-casing"), {
    valid: [
        'log.info("Loaded {Count} orders", { Count: 3 });',
        { code: 'log.info("Loaded {orderCount} orders", { orderCount: 3 });', options: ["camelCase"] },
        {
            code: 'log.info("Loaded {orderCount} orders", { orderCount: 3 });',
            options: [{ placeholderCasing: "camelCase" }],
        },
        {
            code: 'log.info("Loaded {orderCount} orders", { orderCount: 3 });',
            settings: { logkit: { placeholderCasing: "camelCase" } },
        },
        'logger.error("Could not save order {OrderId}: {error}", caught, { OrderId: 7 });',
        'console.log("Loaded {count} orders", { count: 3 });',
    ],
    invalid: [
        {
            code: 'log.info("Loaded {count} of {total_count} orders", { count: 3, total_count });',
            output: 'log.info("Loaded {Count} of {TotalCount} orders", { Count: 3, TotalCount: total_count });',
            errors: [
                { messageId: "casing", data: { placeholder: "{count}", casing: "PascalCase" } },
                { messageId: "casing", data: { placeholder: "{total_count}", casing: "PascalCase" } },
            ],
        },
        {
            code: "this.log.warn(`Order {OrderID} from {HTTPStatus}`, { OrderID: 7, HTTPStatus: 500 });",
            output: "this.log.warn(`Order {orderID} from {httpStatus}`, { orderID: 7, httpStatus: 500 });",
            options: ["camelCase"],
            errors: 2,
        },
        {
            code: 'logger.error("Could not save order {orderId}", caught, { orderId });',
            output: 'logger.error("Could not save order {OrderId}", caught, { OrderId: orderId });',
            errors: 1,
        },
        { code: 'logger.info("Loaded {count} orders", { "count": 3 });', output: null, errors: 1 },
        { code: 'logger.info("Loaded {count} orders", properties);', output: null, errors: 1 },
        { code: 'logger.info("Loaded {count} orders", { count: 3, Count: 4 });', output: null, errors: 1 },
        { code: 'logger.info("Loaded {0} orders", { 0: 3 });', output: null, errors: 1 },
        {
            code: 'const message = "Loaded {count} orders"; logger.info(message, { count: 3 });',
            output: null,
            errors: 1,
        },
        {
            code: 'logger.info("Line\\n{count}", { count: 3 });',
            output: 'logger.info("Line\\n{Count}", { Count: 3 });',
            errors: 1,
        },
    ],
});

function unexpected(method: string, suggestion?: { logger: string; method: string; output: string }) {
    const suggestions =
        suggestion === undefined
            ? []
            : [
                  {
                      messageId: "useLogger",
                      data: { logger: suggestion.logger, method: suggestion.method },
                      output: suggestion.output,
                  },
              ];
    return { messageId: "unexpected", data: { method }, suggestions };
}

tester.run("no-console", ruleNamed("no-console"), {
    valid: [
        'log.info("Started");',
        "console.table(rows);",
        'console["log"]("Started");',
        'const console = { log() {} }; console.log("Started");',
        { code: 'console.error("Could not start");', options: [{ allow: ["error"] }] },
        { code: 'console.log("Started");', options: [{ methods: ["table"] }] },
    ],
    invalid: [
        {
            code: 'const log = logger.child("orders"); console.warn("Order is late");',
            output: 'const log = logger.child("orders"); log.warn("Order is late");',
            errors: [unexpected("warn")],
        },
        {
            code: 'import { logger } from "./log"; function start() { console.log(`Started`); }',
            output: 'import { logger } from "./log"; function start() { logger.info(`Started`); }',
            errors: [unexpected("log")],
        },
        {
            code: "const audit = createAudit(); const log = 1; console.debug('Started');",
            output: "const audit = createAudit(); const log = 1; audit.debug('Started');",
            options: [{ logger: "audit" }],
            errors: [unexpected("debug")],
        },
        { code: 'console.warn("Order is late");', output: null, errors: [unexpected("warn")] },
        { code: 'function log() {} console.warn("Order is late");', output: null, errors: [unexpected("warn")] },
        {
            code: 'const log = root; console.warn("Order is late");',
            output: null,
            options: [{ logger: "audit" }],
            errors: [unexpected("warn")],
        },
        { code: 'const log = root; console.warn("Order {7} is late");', output: null, errors: [unexpected("warn")] },
        {
            code: "const log = root; console.log(`Saved order ${order.id} for ${customer}`);",
            output: null,
            errors: [
                unexpected("log", {
                    logger: "log",
                    method: "info",
                    output: 'const log = root; log.info("Saved order {Id} for {Customer}", { Id: order.id, Customer: customer });',
                }),
            ],
        },
        {
            code: 'const logger = root; console.warn("Order is late:", orderId, order.minutes, "min");',
            output: null,
            options: [{ placeholderCasing: "camelCase" }],
            errors: [
                unexpected("warn", {
                    logger: "logger",
                    method: "warn",
                    output: 'const logger = root; logger.warn("Order is late: {orderId} {minutes} min", { orderId, minutes: order.minutes });',
                }),
            ],
        },
        {
            code: 'const log = root; try { save(); } catch (error) { console.error("Could not save order", order.id, error); }',
            output: null,
            errors: [
                unexpected("error", {
                    logger: "log",
                    method: "error",
                    output: 'const log = root; try { save(); } catch (error) { log.error("Could not save order {Id}", error, { Id: order.id }); }',
                }),
            ],
        },
        {
            code: 'const log = root; promise.catch((err) => console.error("Could not save", err));',
            output: null,
            errors: [
                unexpected("error", {
                    logger: "log",
                    method: "error",
                    output: 'const log = root; promise.catch((err) => log.error("Could not save", err));',
                }),
            ],
        },
        { code: 'const log = root; console.log("Took", end - start);', output: null, errors: [unexpected("log")] },
        { code: 'const log = root; console.log("Took %d ms", elapsed);', output: null, errors: [unexpected("log")] },
        { code: "const log = root; console.log(order);", output: null, errors: [unexpected("log")] },
        { code: 'const log = root; console.log("Loaded", ...orders);', output: null, errors: [unexpected("log")] },
        {
            code: 'const log = root; console.trace("Started");',
            output: null,
            options: [{ methods: ["trace"] }],
            errors: [unexpected("trace")],
        },
    ],
});

describe("placeholder grammar", () => {
    it.each([
        "Order {OrderId} is {MinutesLate} minutes late",
        "{ Padded } and {a.b} and {0}",
        "{{Doubled}} {} { } {Unclosed and {Nested {Inner}}",
        "no placeholders } here {",
    ])("is the same for the lint rules as for the renderer: %s", (template) => {
        const placeholders = parsePlaceholders(template);
        const properties = Object.fromEntries(placeholders.map(({ name }, index) => [name, `<${index}>`]));

        let expected = "";
        let end = 0;
        for (const [index, placeholder] of placeholders.entries()) {
            expected += `${template.slice(end, placeholder.start)}<${index}>`;
            end = placeholder.end;
        }
        expect(renderTemplate(template, properties)).toBe(expected + template.slice(end));
        expect(renderTemplate(template, {})).toBe(template);
    });
});

describe("lint plugin", () => {
    const fixture = fileURLToPath(new URL("../fixtures/logging.js", import.meta.url));
    const expectedRules = ["constant-template", "placeholders-have-properties", "placeholder-casing", "no-console"];
    const oxlint = fileURLToPath(new URL("../../node_modules/oxlint/bin/oxlint", import.meta.url));
    const oxlintConfig = fileURLToPath(new URL("../fixtures/oxlintrc.json", import.meta.url));

    it("carries the package version", () => {
        const manifest: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

        expect(manifest).toMatchObject({ version: meta.version });
    });

    it("has its own types, which ESLint's plugin, config and rule types accept", () => {
        expectTypeOf(plugin).toExtend<ESLint.Plugin>();
        expectTypeOf(configs.recommended).toExtend<Linter.Config>();
        expectTypeOf(rules).toExtend<Record<string, Rule.RuleModule>>();
        // The rules read nodes and scopes through local types, which ESTree's nodes and ESLint's scopes must fit.
        expectTypeOf<SimpleCallExpression>().toExtend<CallExpression>();
        expectTypeOf<Scope.Scope>().toExtend<LocalScope>();
    });

    it("reports each rule once, in file order, on the fixture under ESLint with the recommended flat config", async () => {
        const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: [configs.recommended], ignore: false });

        const [result] = await eslint.lintFiles([fixture]);

        const ruleIds = result?.messages.map((message) => message.ruleId);
        expect(ruleIds).toEqual(expectedRules.map((rule) => `logkit/${rule}`));
    });

    it("reports the same rules on the fixture under oxlint, loaded from the built package as a JS plugin", () => {
        let output: unknown;
        try {
            output = execFileSync(process.execPath, [oxlint, "-c", oxlintConfig, "--format", "json", fixture], {
                encoding: "utf8",
            });
        } catch (error) {
            // oxlint exits with 1 when it reports errors, which is what the fixture is for.
            output = error instanceof Error && "stdout" in error ? error.stdout : undefined;
        }

        const report: unknown = JSON.parse(typeof output === "string" ? output : "{}");
        const diagnostics =
            typeof report === "object" &&
            report !== null &&
            "diagnostics" in report &&
            Array.isArray(report.diagnostics)
                ? report.diagnostics
                : [];
        const codes = diagnostics.map((diagnostic: { code?: unknown }) => diagnostic.code);
        expect(codes).toEqual(expectedRules.map((rule) => `logkit(${rule})`));
    });

    it("moves a console call to the logger in scope under --fix, in ESLint and in oxlint", async () => {
        const source = 'const log = { warn() {} };\nconsole.warn("Order is late");\n';
        const fixed = 'const log = { warn() {} };\nlog.warn("Order is late");\n';
        const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: [configs.recommended], fix: true });
        const directory = mkdtempSync(join(tmpdir(), "logkit-lint-"));
        const file = join(directory, "order.js");
        try {
            writeFileSync(file, source);
            execFileSync(process.execPath, [oxlint, "-c", oxlintConfig, "--fix", file], { encoding: "utf8" });

            const [result] = await eslint.lintText(source);

            expect(result?.output).toBe(fixed);
            expect(readFileSync(file, "utf8")).toBe(fixed);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});
