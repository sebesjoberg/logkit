// @vitest-environment node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ESLint, RuleTester } from "eslint";
import { describe, expect, it } from "vitest";
import { configs, meta, rules } from "../src/lint.js";
import { renderTemplate } from "../src/render.js";
import { parsePlaceholders } from "../src/template.js";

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
            settings: { "web-logkit": { loggerNames: "^trail$" } },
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
            settings: { "web-logkit": { placeholderCasing: "camelCase" } },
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
    const fixture = fileURLToPath(new URL("fixtures/logging.js", import.meta.url));
    const expectedRules = ["constant-template", "placeholders-have-properties", "placeholder-casing"];

    it("carries the package version", () => {
        const manifest: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

        expect(manifest).toMatchObject({ version: meta.version });
    });

    it("reports each rule once, in file order, on the fixture under ESLint with the recommended flat config", async () => {
        const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: [configs.recommended], ignore: false });

        const [result] = await eslint.lintFiles([fixture]);

        const ruleIds = result?.messages.map((message) => message.ruleId);
        expect(ruleIds).toEqual(expectedRules.map((rule) => `web-logkit/${rule}`));
    });

    it("reports the same rules on the fixture under oxlint, loaded from the built package as a JS plugin", () => {
        const oxlint = fileURLToPath(new URL("../node_modules/oxlint/bin/oxlint", import.meta.url));
        const config = fileURLToPath(new URL("fixtures/oxlintrc.json", import.meta.url));
        let output: unknown;
        try {
            output = execFileSync(process.execPath, [oxlint, "-c", config, "--format", "json", fixture], {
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
        expect(codes).toEqual(expectedRules.map((rule) => `web-logkit(${rule})`));
    });
});
