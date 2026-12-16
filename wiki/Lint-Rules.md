# Lint rules

`@sebesjoberg/logkit/lint` is a plugin for ESLint and oxlint that checks the message templates of logging calls
and reports logging that goes around the logger.

## constant-template

The template must be a constant string, so every record from one call site has the same template.

```ts
import { logger as log } from "./log";

log.info(`Saved order ${order.id}`); // reported
log.info("Saved order {OrderId}", { OrderId: order.id });
```

A string literal, a template literal without `${}`, a `+` of those, and a `const` in the same file initialised
with one are constant. For a template literal that is the only argument and whose values are names, editors offer
a rewrite as a suggestion. The placeholder takes the last part of the name: `${order.id}` becomes `{Id}` with
`{ Id: order.id }`.

## placeholders-have-properties

Every placeholder needs a property of exactly that name, and a name may appear once.

```ts
import { logger as log } from "./log";

log.warn("Order {OrderId} is late", { orderId: 7 }); // reported: no property "OrderId"
log.warn("Order {OrderId} is late", { OrderId: 7 });
```

Only an object literal without spread is judged; extra keys are fine. In `error(template, caught, properties)`
the third argument holds the properties and `{error}` is always available. A two-argument `error` call is judged
only when the second argument is an object literal, because a variable there may be the caught value.

## placeholder-casing

Placeholder names follow one convention: `"PascalCase"` (default) or `"camelCase"`. The fix renames the
placeholder and the matching key together. `{error}` in an `error` call is exempt.

```ts
import { logger as log } from "./log";

log.info("Loaded {count} orders", { count: 3 }); // reported, fixed by --fix
log.info("Loaded {Count} orders", { Count: 3 });
```

## no-console

Reports `console.log`, `debug`, `info`, `warn` and `error`, so that every record goes through the logger and
reaches its sinks.

```ts
import { logger as log } from "./log";

console.warn("Order is late"); // reported, fixed by --fix
log.warn("Order is late");

console.log(`Saved order ${order.id}`); // reported, with a suggestion
log.info("Saved order {Id}", { Id: order.id });
```

What the rule offers depends on the call and on whether the file has a logger: a variable, import or parameter
named `log` or `logger` that is in scope at the call.

| Call                                                                   | Offered                                                 |
| ---------------------------------------------------------------------- | ------------------------------------------------------- |
| One argument, a string or a template literal without `${}`, `{` or `}` | A fix: `console.warn("x")` becomes `log.warn("x")`.     |
| A template literal with `${}`, or text followed by more arguments      | A suggestion with placeholders and a properties object. |
| Anything else, or no logger in scope                                   | The report only.                                        |

- A fix is applied by `--fix`. A suggestion changes what is logged, so an editor offers it and a person accepts
  it; oxlint applies it with `--fix-suggestions`.
- `console.log` becomes `info`. The other methods keep their name.
- A suggestion names each value as `constant-template` does, and joins the arguments with spaces as `console`
  does: `console.warn("Late:", orderId, order.minutes)` becomes
  `log.warn("Late: {OrderId} {Minutes}", { OrderId: orderId, Minutes: order.minutes })`.
- In `console.error`, a last argument named `error`, `err`, `e`, `ex`, `exception`, `caught`, `cause` or
  `reason` is passed as the caught value: `console.error("Could not save", error)` becomes
  `log.error("Could not save", error)`.
- There is no suggestion when a value has no name (`end - start`), two values get the same name, the text has
  `%s`-style specifiers or braces, or an argument is spread.
- A `console` that the file declares itself is not reported.

| Option              | Default                                 | Meaning                                                                                                 |
| ------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `allow`             | none                                    | Methods that are not reported, such as `["error"]`.                                                     |
| `methods`           | `log`, `debug`, `info`, `warn`, `error` | The methods that are reported. Others, such as `"table"`, are reported when listed and never rewritten. |
| `logger`            | `log`, then `logger`                    | The one name to look for in scope and rewrite to.                                                       |
| `placeholderCasing` | `"PascalCase"`                          | Casing of the placeholders in a suggestion; also read from `settings.logkit`.                           |

A file that is meant to write to the console, such as your own console sink or a command-line script, turns the
rule off for itself in the linter's configuration.

## Which calls are checked

No type information is used. The three template rules check a call when its method is `log`, `debug`, `info`,
`warn` or `error` and the object is named `log` or `logger` or ends in `Log` or `Logger`. `this.log`,
`ctx.logger` and `logger.child("x")` count; `console` never does, which is what `no-console` is for.
`loggerNames` (a list of names, or the source of a regular expression) replaces that pattern, and
`placeholderCasing` sets the casing. Both can be given in a rule's options
object, as in `["error", { "loggerNames": ["audit"] }]`, or once under `settings.logkit`. `placeholder-casing`
also takes the casing alone, as in the oxlint example below.

## ESLint

```js
// eslint.config.js
import logkit from "@sebesjoberg/logkit/lint";

export default [logkit.configs.recommended];
```

`configs.recommended` registers the plugin as `logkit` and sets the four rules to `"error"`. The module also
exports `rules`, `meta`, `plugin` (the same object as the default export) and the types `SharedOptions`,
`PlaceholderCasing`, `LintPlugin`, `LintRule` and `LintConfig`. ESLint's types accept the plugin and the config.

## oxlint

oxlint loads the plugin through its JS plugin support, which is in alpha. The plugin's types import nothing from
ESLint, so a project with only oxlint needs no ESLint installed, also with `skipLibCheck` off.

```json
{
  "jsPlugins": ["@sebesjoberg/logkit/lint"],
  "rules": {
    "logkit/constant-template": "error",
    "logkit/placeholders-have-properties": "error",
    "logkit/placeholder-casing": ["error", "PascalCase"],
    "logkit/no-console": ["error", { "allow": ["error"] }]
  },
  "settings": {
    "logkit": { "loggerNames": ["log", "logger", "audit"] }
  }
}
```
