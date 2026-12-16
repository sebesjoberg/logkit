# Context and redaction

Three things decide which properties a record carries, lowest precedence first: the logger's `context`
provider, the properties bound with `with()`, and the properties given at the call site. `redact` then hides
values before the record reaches any sink.

## A context provider

`context` is a function that returns properties for every record. It is called once for each record that a
sink accepts, so the values are current.

```ts
import { createLogger, getConsoleSink } from "@sebesjoberg/logkit";

let userId: string | undefined;

export function signedIn(id: string): void {
  userId = id;
}

export const logger = createLogger({
  context: () => ({ UserId: userId, Release: "1.4.0" }),
  sinks: [getConsoleSink()],
});

logger.info("Loaded {Count} orders", { Count: 25 }); // properties: { UserId, Release, Count }
```

- A provider that throws, or returns `undefined`, adds nothing; the record is still logged.
- A record the provider logs itself is discarded, so keep logging out of it.
- This differs from the `context` option of the HTTP and OTLP sinks, which is sent once per batch and only by
  that sink; see [[Sinks]].

## The trace id of a request, on a server

A server handles many requests at once, so "the current request" cannot be a variable. `createLogContext`, from
the Node entry, keeps properties per asynchronous call chain with `AsyncLocalStorage`:

```ts
// log.ts
import { createLogger, getConsoleSink } from "@sebesjoberg/logkit";
import { createLogContext } from "@sebesjoberg/logkit/node";

export const requestContext = createLogContext();

export const logger = createLogger({
  category: "api",
  context: requestContext.get,
  sinks: [getConsoleSink()],
});
```

```ts
// server.ts
import { createServer } from "node:http";
import { traceProperties } from "@sebesjoberg/logkit/node";
import { logger, requestContext } from "./log";

const log = logger.child("orders");

async function loadOrders(): Promise<number> {
  log.info("Loading orders"); // carries traceId and spanId, with no parameter passed down
  return 25;
}

createServer((request, response) => {
  requestContext.run(traceProperties(request.headers.traceparent), async () => {
    const count = await loadOrders();
    log.info("Answered with {Count} orders", { Count: count });
    response.end(String(count));
  });
}).listen(8080);
```

- `run(properties, fn)` runs `fn` and returns what it returns. Every record logged inside it, also after an
  `await`, carries the properties. Concurrent runs do not see each other's.
- A `run` inside another adds to the outer properties, and wins where the names are the same:
  `requestContext.run({ UserId: session.userId }, next)` after authentication keeps the trace id.
- `get()` returns the properties of the surrounding `run`, or `undefined` outside one.
- `traceProperties(traceparent)` reads `{ traceId, spanId }` from a W3C `traceparent` header value, and gives no
  properties when the header is missing or not valid. The network sinks send `traceId` and `spanId` as the
  record's trace context, so the log lines of a request line up with its trace. The browser side of the header
  is in [[Tracing]].

## Redaction

```ts
import { createLogger, getConsoleSink } from "@sebesjoberg/logkit";

const logger = createLogger({
  redact: ["password", "authorization", "token"],
  sinks: [getConsoleSink()],
});

logger.info("Signing in {User} with {Password}", { User: "ada", Password: "hunter2" });
// message: "Signing in ada with [redacted]", properties: { User: "ada", Password: "[redacted]" }
```

- A key matches when it equals a listed name, whatever its case: `password` hides `Password` and `PASSWORD`,
  but not `passwordHint`.
- Keys are matched at any depth: in nested objects, arrays, maps, and in an error's own fields and its `cause`,
  such as the request headers an HTTP client attaches to the error it throws.
- It covers call-site, `with()` and `context` properties. It happens once per record, before any sink, and the
  message is rendered from the redacted values. The objects you passed are not changed.
- It does not look inside strings: a token in an error message or a URL is logged as it is.
- It does not cover the per-batch `context` of the HTTP and OTLP sinks.

For anything other than replacing whole values, pass a function. It is called for every key at any depth and
returns the value to log; returning the value it was given keeps it.

```ts
import { createLogger, getConsoleSink } from "@sebesjoberg/logkit";

const logger = createLogger({
  redact: (key, value) => {
    if (key.toLowerCase() === "email" && typeof value === "string") return value.replace(/^[^@]+/, "***");
    return value;
  },
  sinks: [getConsoleSink()],
});

logger.info("Invited {Email}", { Email: "ada@example.com" }); // message: "Invited ***@example.com"
```

A function that throws for a key hides that value. With `redact` set, a value that refers back to itself is
logged as `"[Circular]"`, and properties that cannot be read at all are left out of the record.

## Types

`LoggerOptions` and `Redact` are exported from `@sebesjoberg/logkit`. `LogContext` and `TraceProperties` are
exported from `@sebesjoberg/logkit/node`.
