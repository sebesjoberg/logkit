# Getting started

```sh
npm install @sebesjoberg/logkit
```

## One file for the setup

```ts
// log.ts
import { createLogger, getConsoleSink, getHttpSink } from "@sebesjoberg/logkit";

export const logger = createLogger({
  category: "app",
  sinks: [
    { sink: getConsoleSink(), minLevel: "debug" },
    { sink: getHttpSink({ url: "/api/logs" }), minLevel: "warn" },
  ],
});
```

| Option        | Default         | Meaning                                                               |
| ------------- | --------------- | --------------------------------------------------------------------- |
| `sinks`       | none            | Each entry is a sink, or `{ sink, minLevel?, categories? }`.          |
| `category`    | none            | Category of the root logger: a string or an array of segments.        |
| `minLevel`    | `"debug"`       | Minimum level for sinks that set none.                                |
| `levels`      | none            | Minimum level per category; see below.                                |
| `context`     | none            | Properties for every record; see [[Context and Redaction]].           |
| `redact`      | none            | Property keys whose values are hidden; see [[Context and Redaction]]. |
| `onSinkError` | `console.error` | Called when a sink throws; see [[Sinks]].                             |

A sink entry's `categories` is a list of category prefixes, each a string or an array of segments. The prefix
`["app", "orders"]` passes records from `app.orders` and everything below it.

Each logger owns its sinks. There is no global state, and the levels are exactly what you pass here.

To trace requests and work as well, create it with `createTelemetry` instead. It takes the same options, and
`spans` for a span sink, and gives you the logger, a traced `fetch` and spans with one `flush()` and `dispose()`;
see [[Tracing]]. Its `logger` is used as shown on this page.

## Level per category

```ts
import { createLogger, getConsoleSink } from "@sebesjoberg/logkit";

export const logger = createLogger({
  category: "app",
  minLevel: "warn",
  levels: { "app.orders": "debug", "app.orders.sync": "error" },
  sinks: [getConsoleSink()],
});
```

A key is a category prefix written with dots. The longest key that matches a record's category sets the minimum
level for it, in place of `minLevel`: here `app.orders.list` logs from `debug` and `app.orders.sync` from
`error`. A sink entry's own `minLevel` applies as well, so a sink with `minLevel: "warn"` still gets no `debug`
record from `app.orders`.

## Logging

```ts
import { logger } from "./log";

const log = logger.child("orders");

log.debug("Cache miss for {Key}", { Key: "orders:open" });
log.info("Loaded {Count} orders", { Count: 25 });
log.warn("Order {OrderId} is {MinutesLate} minutes late", { OrderId: 1042, MinutesLate: 17 });

try {
  await saveOrder(order);
} catch (error) {
  log.error("Could not save order {OrderId}", error, { OrderId: order.id });
}
```

- The methods are `debug`, `info`, `warn` and `error`, as on `console`. `log` is the same as `info`.
- The levels, lowest first, are `debug`, `info`, `warn` and `error`. `logLevels` is that list and
  `isLogLevel(value)` tells whether a value is one of them.
- The template is a constant string. `{Name}` is filled from the property of that name; a placeholder without a
  property stays as written. Keep values out of the template, so every record from one call site has the same
  template and the values stay searchable fields.
- `error(template, caught, properties?)` stores what was thrown as the property `error`. A plain object as the
  second argument is read as properties.
- `child(name)` returns a logger for a subcategory that writes to the same sinks. The name is a string or an
  array of segments.
- Logging never throws. A value that cannot be rendered becomes a marker, and a sink that throws is contained
  and reported; see [[Sinks]].

### A category from a class

`child` also takes a class or a function and uses its `name`:

```ts
import type { Logger } from "@sebesjoberg/logkit";
import { logger } from "./log";

export class OrderService {
  private readonly log: Logger = logger.child(OrderService); // category: app.OrderService
}
```

A class or function without a name gives the category `anonymous`. A minified browser bundle renames classes,
so the category becomes a short meaningless name there: use a string in code that is minified.

### Properties on every record of a logger

`with(properties)` returns a logger for the same category whose records carry those properties:

```ts
import { logger } from "./log";

const log = logger.child("orders").with({ Tenant: "acme" });

log.info("Loaded {Count} orders for {Tenant}", { Count: 25 }); // properties: { Tenant: "acme", Count: 25 }
```

A property given at the call site wins over one of the same name from `with`. `with` and `child` can be
chained in any order, and the logger they are called on is not changed. For properties that follow a request
instead of a logger, see [[Context and Redaction]].

A sink receives each record as a `LogRecord`: `timestamp` (milliseconds since the Unix epoch), `level`, `category`
(an array of segments), `template`, `message` (the template with its placeholders filled) and `properties`.

## Flush and dispose

Only the root logger has these.

```ts
import { logger } from "./log";

await logger.flush(); // sends what the sinks still hold; never rejects
await logger.dispose(); // flushes, then releases the sinks' timers and listeners; never rejects
```

- The logger is silent from the moment `dispose()` is called. Calling it again returns the same promise.
- `dispose()` waits for the sinks to deliver or give up, so with an unreachable backend it takes as long as
  their retries.
- On a server, `await logger.dispose()` before the process exits. In a browser the network sinks send what is
  queued when the page is hidden.
- The root logger has `Symbol.asyncDispose`, so `await using logger = createLogger(...)` disposes it at the end
  of the block. TypeScript needs `ESNext.Disposable` in `lib` for that.

## Unhandled errors

logkit registers no global error handlers. Register them in your own code and decide there what is worth logging.

In a browser:

```ts
import { logger } from "./log";

const log = logger.child("unhandled");

window.addEventListener("error", (event) => {
  log.error("Unhandled error: {Message}", event.error, {
    Message: event.message,
    Source: event.filename,
  });
});
window.addEventListener("unhandledrejection", (event) => {
  log.error("Unhandled rejection: {Reason}", event.reason, { Reason: String(event.reason) });
});
```

In Node:

```ts
import { logger } from "./log";

const log = logger.child("unhandled");

process.on("unhandledRejection", (reason) => {
  log.error("Unhandled rejection: {Reason}", reason, { Reason: String(reason) });
});
```

With this listener registered, Node does not exit on an unhandled rejection. To keep that behaviour, flush and
exit in the listener.

## Types

`LoggerOptions`, `SinkConfig`, `Category`, `CategorySource`, `Redact`, `Logger`, `RootLogger`, `LogLevel` and
`LogRecord` are exported from `@sebesjoberg/logkit`.
