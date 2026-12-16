# logkit

Structured logging for browser apps, with no dependencies.

- a small logger with `{Name}` message templates, levels and categories,
- built-in sinks for the console, your own backend (batched JSON), an OTLP collector and memory,
- a building block for writing your own batched sink,
- capture of uncaught errors and unhandled promise rejections, rate-limited,
- W3C trace context (`traceparent`) on `fetch`, with a warning logged when a request fails,
- helpers for the backend endpoint that receives the batches,
- lint rules for message templates, for ESLint and oxlint.

The package has no dependencies and no peer dependencies, so it adds nothing to audit or keep in step, and the
logger and its sinks cannot drift apart in version.

A runnable demo with a relay, end-to-end tests and a Grafana stack is in
[logkit-demo](https://github.com/sebesjoberg/logkit-demo).

## Install

```sh
npm install @sebesjoberg/logkit
```

## Quick start

Create the logger once, in one file of your app:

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

Use it everywhere else:

```ts
import { logger } from "./log";

const log = logger.child("orders");

log.info("Loaded {Count} orders", { Count: 25 }); // console only
log.warn("Order {OrderId} is {MinutesLate} minutes late", { OrderId: 1042, MinutesLate: 17 }); // console and backend

try {
  await saveOrder(order);
} catch (error) {
  log.error("Could not save order {OrderId}", error, { OrderId: order.id });
}
```

Uncaught errors and unhandled promise rejections are logged through the same logger at `error` level.

## Logger

**`createLogger(options): RootLogger`**
Each logger owns its sinks. Loggers created separately share nothing, and there is no global state.

| Option                | Default          | Meaning                                                                                   |
| --------------------- | ---------------- | ----------------------------------------------------------------------------------------- |
| `sinks`               | required         | Each entry is a sink, or `{ sink, minLevel?, categories? }`.                              |
| `category`            | none             | Category of the root logger: a string or an array of segments.                            |
| `minLevel`            | `"debug"`        | Minimum level for sinks that set none.                                                    |
| `levelOverrideKey`    | `"logkit:level"` | `localStorage` key with a level that replaces every sink's minimum. `false` turns it off. |
| `captureGlobalErrors` | `true`           | `false`, or `installGlobalErrorHandlers` options plus `category` (default `"unhandled"`). |

A sink entry's `categories` is a list of category prefixes: `categories: [["app", "orders"]]` passes records from
`app.orders` and everything below it.

**Logging methods** mirror `console`, so replacing `console.*` calls is mechanical:

| Method                                | Level                                              |
| ------------------------------------- | -------------------------------------------------- |
| `debug(template, properties?)`        | `debug`                                            |
| `info(template, properties?)`         | `info`                                             |
| `log(template, properties?)`          | `info`; the same as `info`, as in `console.log`    |
| `warn(template, properties?)`         | `warn`                                             |
| `error(template, properties?)`        | `error`                                            |
| `error(template, error, properties?)` | `error`, with the caught value as property `error` |

- The template is a constant string with `{Name}` placeholders, filled from the properties. Keep values out of
  the template itself (no string interpolation), so every record from one call site has the same template and the
  values stay searchable fields. A placeholder without a property is left as written.
- `error(template, caught)` takes whatever was thrown. A plain object as the second argument is read as
  properties, so to log a thrown plain object pass a third argument: `log.error("Failed", thrown, {})`.
- Logging never throws: a value that cannot be rendered becomes a marker, and a sink that throws is contained.
- `child(subcategory)` returns a logger for a subcategory that writes to the same sinks.

The root logger also has:

| Method                                 | Meaning                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------ |
| `flush(): Promise<void>`               | Flushes every sink that has a `flush`. Never rejects.                          |
| `dispose()`                            | Removes the error handlers, disposes the sinks and stops logging.              |
| `setLevelOverride(level \| undefined)` | Sets or clears the level override, and stores it under the `localStorage` key. |
| `getLevelOverride()`                   | The override in effect.                                                        |

To turn on verbose logging for one user, run this in their browser console and reload. Remove the key to turn it
off.

```js
localStorage.setItem("logkit:level", "debug");
```

A record, as sinks receive it:

```ts
interface LogRecord {
  timestamp: number; // milliseconds since the Unix epoch
  level: "debug" | "info" | "warn" | "error";
  category: readonly string[];
  template: string; // "Order {OrderId} is {MinutesLate} minutes late"
  message: string; // "Order 1042 is 17 minutes late"
  properties: Record<string, unknown>;
}
```

## Built-in sinks

| Sink                       | Import from                | What it does                                                                     |
| -------------------------- | -------------------------- | -------------------------------------------------------------------------------- |
| `getConsoleSink()`         | `@sebesjoberg/logkit`      | Writes to `console.debug`, `info`, `warn` or `error` by level.                   |
| `getHttpSink(options)`     | `@sebesjoberg/logkit`      | Posts batches as JSON to your own backend.                                       |
| `getOtlpHttpSink(options)` | `@sebesjoberg/logkit/otlp` | Posts batches as OTLP/HTTP JSON straight to a collector.                         |
| `getMemorySink(options?)`  | `@sebesjoberg/logkit`      | Keeps the latest records in `records`, for tests and for showing them in a page. |

### `getHttpSink(options)`

| Option             | Default  | Meaning                                                                      |
| ------------------ | -------- | ---------------------------------------------------------------------------- |
| `url`              | required | Where batches are posted.                                                    |
| `headers`          | none     | `() => Record<string, string>`, called for every request.                    |
| `context`          | none     | `() => Record<string, unknown>`, page-level fields sent once per batch.      |
| `maxBatchSize`     | 20       | Records per request. A full batch is sent at once.                           |
| `flushIntervalMs`  | 5000     | How long a record waits for more records.                                    |
| `maxQueueSize`     | 200      | Records held in memory. When full, the oldest is discarded and counted.      |
| `maxPayloadBytes`  | 60000    | Largest request body. Larger batches are split.                              |
| `maxAttempts`      | 3        | Tries per batch. After the last one the batch is discarded and counted.      |
| `retryBaseDelayMs` | 1000     | Wait before the second try. Doubles per try, with jitter.                    |
| `retryMaxDelayMs`  | 30000    | Longest wait between tries.                                                  |
| `limits`           | see text | `maxStringLength` 8000, `maxDepth` 6, `maxEntries` 50 for record properties. |
| `fetch`            | global   | Replaces `fetch`, for tests.                                                 |

Behaviour worth knowing:

- Requests are `POST` with `Content-Type: application/json` and `keepalive: true`.
- When the page is hidden or unloaded (`visibilitychange` to hidden, `pagehide`) the queue is sent with
  `navigator.sendBeacon` as `text/plain`. If the browser refuses the beacon, or `headers` is set (a beacon cannot
  carry custom headers), a keepalive `fetch` is used instead.
- A network error or a 408, 429 or 5xx answer is retried. Any other 4xx answer discards the batch at once.
- The sink never throws into your code and never logs. Give it the plain `fetch`, not a traced one, so a failing
  log endpoint does not produce more log records.

### `getOtlpHttpSink(options)`

Posts an OTLP/HTTP JSON `ExportLogsServiceRequest` to a collector's `/v1/logs`. Options are `url`, `resource`
(resource attributes such as `service.name`), `context` (scalar fields added to every record of a batch) and the
batching options of `getHttpSink`. Records the browser discarded are reported as one extra `warn` record. The
collector must allow the page's origin (CORS). Sending through your own backend is the safer default, see
[Backend endpoint](#backend-endpoint).

**`toOtlpLogs(records, resource, options?): OtlpLogsRequest`** is the pure mapping. One scope per category (named
by the category joined with dots), `timeUnixNano` as a string, `severityNumber` and `severityText`, the rendered
message as `body.stringValue`, properties as typed attributes, the template as `log.record.template`, and
`traceId` and `spanId` when present. `options.propertyPrefix` prefixes property attributes, and
`options.attributes` are set last on every record.

### `getMemorySink(options?)`

`maxRecords` (default 100) caps what is kept; the oldest record goes first. The sink has `records` (oldest first)
and `clear()`.

```ts
const sink = getMemorySink();
const logger = createLogger({ sinks: [sink], captureGlobalErrors: false });

saveOrder(logger, order);

expect(sink.records.map((record) => record.message)).toEqual(["Saved order 7"]);
```

## Writing your own sink

A sink is a function that takes a record. Pass one straight to `createLogger`:

```ts
import { createLogger, type Sink } from "@sebesjoberg/logkit";

const toastSink: Sink = (record) => showToast(record.message);

export const logger = createLogger({
  sinks: [{ sink: toastSink, minLevel: "error" }],
});
```

A sink may throw; the logger contains it and the other sinks still get the record. A record a sink logs while it
handles one is not handed back to that sink.

If the sink holds records or resources, give the function a `flush(): Promise<void>` and/or a `dispose()`. The
root logger's `flush()` and `dispose()` call them when they are there (type `FlushableSink`).

For a sink that sends records over the network, build on **`createBatchingSink`**, which the built-in HTTP and
OTLP sinks are made with. You supply how a record is mapped, how a batch becomes a body and how a body is sent.
It supplies the queue with its cap, batching by size and interval, retries with backoff, and sending what is
queued when the page is hidden.

```ts
import { createBatchingSink, toWireRecord, type WireRecord } from "@sebesjoberg/logkit";

export const vendorSink = createBatchingSink<WireRecord>({
  map: (record) => toWireRecord(record),
  serialize: (records, dropped) => JSON.stringify({ app: "shop-web", dropped, records }),
  send: async (body) => {
    const response = await fetch("https://logs.vendor.example/v1/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Api-Key": vendorKey },
      body,
      keepalive: true,
    });
    if (response.ok) return "ok";
    return response.status >= 500 ? "retry" : "drop";
  },
});
```

| Option           | Meaning                                                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| `map`            | `(record) => T`, the item that is queued. A record it throws on is skipped.                          |
| `serialize`      | `(items, dropped) => string`, one request body. `dropped` counts records discarded since the last.   |
| `send`           | `(body) => Promise<"ok" \| "retry" \| "drop">`. A rejection counts as `"retry"`.                     |
| `sendOnPageHide` | `(body) => void`, fire-and-forget delivery when the page is hidden or unloaded. Default: `send`.     |
| batching options | `maxBatchSize`, `flushIntervalMs`, `maxQueueSize`, `maxPayloadBytes`, `maxAttempts`, `retry*DelayMs` |

**`toWireRecord(record, limits?)`** converts a record to plain JSON data (see [Wire format](#wire-format)), and
**`toJsonSafe(value, limits?)`** does the same for a single value.

## Errors and trace context

**`installGlobalErrorHandlers(logger, options?): () => void`**
What `captureGlobalErrors` uses, for installing the handlers yourself. Listens to `error` and `unhandledrejection`
on `window` and logs to the given logger at `error` level with `message`, `source`, `line`, `column` and `error`.
Returns a function that removes the listeners.

| Option              | Default  | Meaning                                                                     |
| ------------------- | -------- | --------------------------------------------------------------------------- |
| `maxErrors`         | 10       | Records logged per window. The rest are counted.                            |
| `windowMs`          | 60000    | Window length. At its end one "Suppressed {count} errors" record is logged. |
| `ignoreScriptError` | `true`   | Skip the `"Script error."` reported for cross-origin scripts.               |
| `target`            | `window` | Where to listen.                                                            |

Identical consecutive errors are logged once per window and counted in the same summary.

**`createTracedFetch(options?): typeof fetch`**
A `fetch` wrapper. For matching requests it sets a `traceparent` header (or continues one the caller set). When a
request fails with a network error or a status of 500 or above, it logs a warning to `logger` with `traceId`,
`spanId`, `method`, `path`, `status` or `reason`, and `durationMs`, then returns the response or rethrows the error
unchanged. `path` never includes the query string. Aborted requests are not logged.

```ts
export const tracedFetch = createTracedFetch({ logger: logger.child("fetch") });
```

| Option        | Default          | Meaning                                                 |
| ------------- | ---------------- | ------------------------------------------------------- |
| `logger`      | none             | Where failures are logged. Left out: nothing is logged. |
| `propagateTo` | same-origin only | `(url: URL) => boolean`, which requests get the header. |
| `fetch`       | global           | Replaces `fetch`.                                       |

**`createTraceparent(): string`** returns a new `traceparent` value (version 00, sampled, random ids).
**`parseTraceparent(value): TraceContext | undefined`** returns `{ traceId, spanId, sampled }` or `undefined`.

## `@sebesjoberg/logkit/server` (Node or any runtime, no DOM)

**`parseLogBatch(body, limits?): { ok: true, batch } | { ok: false, error }`**
Validates a request body (text or parsed JSON) from a browser. Unknown fields are discarded, strings are cut,
nesting and entry counts are capped, and keys such as `__proto__` are removed. A body that does not have the wire
shape is rejected with `error.code` `invalid_json`, `invalid_batch`, `too_many_records` or `invalid_record` (with
`error.index`).

| Limit              | Default | Meaning                                        |
| ------------------ | ------- | ---------------------------------------------- |
| `maxRecords`       | 100     | More records than this rejects the batch.      |
| `maxStringLength`  | 8000    | Longer strings are cut.                        |
| `maxDepth`         | 6       | Deeper values become `"[Truncated]"`.          |
| `maxEntries`       | 50      | Keys per object and items per array.           |
| `maxCategoryDepth` | 10      | Category segments kept.                        |
| `allowedLevels`    | all     | A record with another level rejects the batch. |

**`batchToOtlpLogs(batch, { resource, attributes?, clientPrefix? }): OtlpLogsRequest`**
Maps a parsed batch for forwarding to a collector. Everything the browser sent (properties and batch context) goes
under `client.`, and `attributes` (what the server knows: user, tenant) are set last, so the browser cannot replace
them.

`toOtlpLogs` and the wire types are exported here too.

## Wire format

`getHttpSink` posts this JSON (`WireBatch`):

```json
{
  "context": { "release": "1.4.0", "page": "/orders" },
  "dropped": 0,
  "records": [
    {
      "timestamp": 1765872000000,
      "level": "warn",
      "category": ["app", "orders"],
      "template": "Order {OrderId} is {MinutesLate} minutes late",
      "message": "Order 1042 is 17 minutes late",
      "properties": { "OrderId": 1042, "MinutesLate": 17 },
      "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
      "spanId": "00f067aa0ba902b7"
    }
  ]
}
```

- `timestamp` is milliseconds since the Unix epoch, from the browser's clock.
- `level` is one of `debug`, `info`, `warn`, `error`.
- `template` is the message as written at the call site, so it is the same for every record from that line.
- `properties` is plain JSON. An `Error` becomes `{ name, message, stack, cause? }`. Cycles become `"[Circular]"`,
  values past the depth limit `"[Truncated]"`, and long strings are cut.
- `traceId` and `spanId` are moved out of `properties` when they are well-formed.
- `dropped` counts records the browser discarded since the previous batch.

## Backend endpoint

Everything in a batch comes from a browser you do not control. The endpoint that receives it must:

1. **Authenticate** the request the same way as the rest of your API, and apply the same CSRF protection. Leave the
   endpoint open only if you accept anonymous log traffic, and rate-limit it per client either way.
2. **Cap the body size** before reading it (the sink stays under 60 KB per request).
3. **Accept `text/plain` as well as `application/json`** and parse both as JSON: beacons sent on page unload are
   `text/plain`.
4. **Validate** with `parseLogBatch` and answer 400 on failure. The sink does not retry a 4xx answer.
5. **Stamp trusted attributes** (user, tenant, client IP, your own receive time) from the session, never from the
   body. Keep client fields apart from them, as `batchToOtlpLogs` does with the `client.` prefix.
6. **Never use client fields as metric labels or index keys.** A browser can send unlimited distinct values. The
   exception is `level`, which is validated against a fixed set.
7. Answer 204. Forward to your log store after answering, so a slow log store does not hold browser connections.

A Node endpoint, shortened from the relay in the
[demo](https://github.com/sebesjoberg/logkit-demo):

```ts
import { batchToOtlpLogs, parseLogBatch } from "@sebesjoberg/logkit/server";

async function handleLogs(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const session = await authenticate(request); // your own
  const body = await readBody(request, 256 * 1024); // undefined when larger
  if (body === undefined) return send(response, 413);

  const result = parseLogBatch(body, { maxRecords: 50 });
  if (!result.ok) return send(response, 400, result.error);
  send(response, 204);

  await fetch(`${collectorUrl}/v1/logs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      batchToOtlpLogs(result.batch, {
        resource: { "service.name": "shop-web" },
        attributes: { tenant: session.tenant, "user.id": session.userId },
      }),
    ),
  });
}
```

## Lint rules

`@sebesjoberg/logkit/lint` is a lint plugin for ESLint and oxlint that checks the message templates of logging calls.

| Rule                                  | Catches                                                              |
| ------------------------------------- | -------------------------------------------------------------------- |
| `logkit/constant-template`            | A template that is not a constant string.                            |
| `logkit/placeholders-have-properties` | A placeholder without a matching property, or used twice.            |
| `logkit/placeholder-casing`           | A placeholder name that is not PascalCase (or camelCase, by option). |

```ts
log.info(`Saved order ${order.id}`); // constant-template
log.info("Saved order {OrderId}", { OrderId: order.id });

log.warn("Order {OrderId} is late", { orderId: 7 }); // placeholders-have-properties
log.warn("Order {OrderId} is late", { OrderId: 7 });

log.info("Loaded {count} orders", { count: 3 }); // placeholder-casing, fixed by --fix
log.info("Loaded {Count} orders", { Count: 3 });
```

- `constant-template` accepts a string literal, a template literal without `${}`, a `+` of those, and a `const`
  in the same file that is initialised with one. For a template literal whose values are plain names it offers
  the rewrite to placeholders as an editor suggestion.
- `placeholders-have-properties` checks an object literal without spread; any other properties argument is not
  judged. Keys that are not in the template are fine. In `error(template, caught, properties)` the third argument
  is the properties and `{error}` is always available. A two-argument `error` call is judged only when the second
  argument is an object literal, because without types a variable there may be the caught value.
- `placeholder-casing` takes `"PascalCase"` (default) or `"camelCase"`. Its fix renames the placeholder and the
  matching key together.

No type information is used. A call is checked when its method is `log`, `debug`, `info`, `warn` or `error` and
the object (or the last member of it, as in `this.log`, or the logger a `child()` call starts from) is named `log`
or `logger` or ends in `Log` or `Logger`; `console` is never checked. Set `loggerNames` (a list of names, or the
source of a regular expression) to change that, and `placeholderCasing` for the casing, either as a rule option
or once for all rules under `settings["logkit"]`.

ESLint (flat config):

```js
// eslint.config.js
import logkit from "@sebesjoberg/logkit/lint";

export default [logkit.configs.recommended];
```

oxlint, which loads it as a JS plugin:

```json
{
  "jsPlugins": ["@sebesjoberg/logkit/lint"],
  "rules": {
    "logkit/constant-template": "error",
    "logkit/placeholders-have-properties": "error",
    "logkit/placeholder-casing": ["error", "PascalCase"]
  }
}
```

## Development

Requires Node 24 or later. The code is compiled and type-checked with TypeScript 7.

| Command             | What it does                       |
| ------------------- | ---------------------------------- |
| `npm run build`     | Compile to `dist`.                 |
| `npm test`          | Unit tests (Vitest, happy-dom).    |
| `npm run typecheck` | Type-check the sources and tests.  |
| `npm run lint`      | oxlint and the oxfmt format check. |
| `npm run lint:fix`  | Apply lint fixes and format.       |
| `npm run format`    | Format with oxfmt.                 |

## License

[MIT](LICENSE)
