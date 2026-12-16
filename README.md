# web-logkit

A small browser logging kit built on [LogTape](https://logtape.org/).

Your app logs through LogTape. This package adds the parts a browser app needs to get those logs to a backend:

- a batching HTTP sink that posts structured records to your own endpoint,
- global capture of uncaught errors and unhandled promise rejections, rate-limited,
- W3C trace context (`traceparent`) on `fetch`, with a warning logged when a request fails,
- an OTLP/HTTP JSON logs sink without the OpenTelemetry SDK,
- helpers for the backend endpoint that receives the batches.

It has no runtime dependencies. `@logtape/logtape` (2.x) is a peer dependency, so the app and the kit share one
LogTape instance.

## Install

```sh
npm install web-logkit @logtape/logtape
```

## Quick start

```ts
import { getLogger } from "@logtape/logtape";
import { configureWebLogging, tracedFetch } from "web-logkit";

await configureWebLogging({
  console: { level: "debug" },
  http: {
    url: "/api/logs",
    level: "warning",
    headers: () => ({ "X-CSRF-Token": readCsrfToken() }),
    context: () => ({ release: "1.4.0", page: location.pathname }),
  },
});

const logger = getLogger(["shop", "orders"]);

logger.info("Loaded {count} orders", { count: 25 }); // console only
logger.warn("Order {orderId} is {minutesLate} minutes late", { orderId: 1042, minutesLate: 17 }); // console and backend

const response = await tracedFetch("/api/orders/1042"); // sends traceparent; logs a warning on 5xx or network error
```

Uncaught errors and unhandled rejections are logged at `error` level from then on.

## API

### `web-logkit` (browser)

**`configureWebLogging(options?): Promise<WebLogging>`**
A preset over LogTape's `configure`. It replaces any existing LogTape configuration.

| Option             | Default              | Meaning                                                                                   |
| ------------------ | -------------------- | ----------------------------------------------------------------------------------------- |
| `console`          | `{ level: "debug" }` | Console sink and its minimum level. `false` turns it off.                                 |
| `http`             | none                 | `getHttpSink` options plus `level` (default `"warning"`). Left out: nothing is sent.      |
| `levelOverrideKey` | `"web-logkit:level"` | `localStorage` key with a level that replaces every sink's minimum. `false` turns it off. |
| `globalErrors`     | `{}`                 | `installGlobalErrorHandlers` options. `false` leaves the handlers uninstalled.            |

The returned handle has `flush()`, `setLevelOverride(level | undefined)`, `getLevelOverride()` and `dispose()`.

To turn on verbose logging for one user, run this in their browser console and reload. Remove the key to turn it
off.

```js
localStorage.setItem("web-logkit:level", "debug");
```

**`getHttpSink(options): BatchingSink`**
A LogTape sink for use with your own `configure` call. It also has `flush()`, `drain()` and `dispose()`. LogTape
flushes it when the configuration is reset, unless you wrap it in `withFilter`, which hides that from LogTape; call
`flush()` yourself then.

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
- The sink never throws into your code and never logs. Give it the plain `fetch`, not `tracedFetch`, so a failing
  log endpoint does not produce more log records.

**`installGlobalErrorHandlers(options?): () => void`**
Listens to `error` and `unhandledrejection` on `window` and logs at `error` level with `message`, `source`, `line`,
`column` and `error`. Returns a function that removes the listeners.

| Option              | Default         | Meaning                                                                     |
| ------------------- | --------------- | --------------------------------------------------------------------------- |
| `category`          | `["unhandled"]` | Logger category.                                                            |
| `maxErrors`         | 10              | Records logged per window. The rest are counted.                            |
| `windowMs`          | 60000           | Window length. At its end one "Suppressed {count} errors" record is logged. |
| `ignoreScriptError` | `true`          | Skip the `"Script error."` reported for cross-origin scripts.               |
| `target`            | `window`        | Where to listen.                                                            |

Identical consecutive errors are logged once per window and counted in the same summary.

**`createTracedFetch(options?): typeof fetch`** and **`tracedFetch`**
A `fetch` wrapper. For matching requests it sets a `traceparent` header (or continues one the caller set). When a
request fails with a network error or a status of 500 or above, it logs a warning with `traceId`, `spanId`, `method`,
`path`, `status` or `reason`, and `durationMs`, then returns the response or rethrows the error unchanged. `path` never
includes the query string. Aborted requests are not logged.

| Option        | Default                | Meaning                                                 |
| ------------- | ---------------------- | ------------------------------------------------------- |
| `propagateTo` | same-origin only       | `(url: URL) => boolean`, which requests get the header. |
| `logger`      | `getLogger(["fetch"])` | Where failures are logged.                              |
| `fetch`       | global                 | Replaces `fetch`.                                       |

**`createTraceparent(): string`** returns a new `traceparent` value (version 00, sampled, random ids).
**`parseTraceparent(value): TraceContext | undefined`** returns `{ traceId, spanId, sampled }` or `undefined`.

**`toWireRecord(record, limits?)`** and **`toJsonSafe(value, limits?)`** are the conversions the sinks use, exported
for custom sinks.

### `web-logkit/otlp` (browser)

**`getOtlpHttpSink(options): BatchingSink`**
Posts batches as an OTLP/HTTP JSON `ExportLogsServiceRequest` straight to a collector's `/v1/logs`. Options are
`url`, `resource` (resource attributes such as `service.name`), `context` (scalar fields added to every record of a
batch) and the batching options of `getHttpSink`. Records the browser discarded are reported as one extra warning
record. The collector must allow the page's origin (CORS). Sending through your own backend is the safer default,
see below.

**`toOtlpLogs(records, resource, options?): OtlpLogsRequest`**
The pure mapping. One scope per category (named by the category joined with dots), `timeUnixNano` as a string,
`severityNumber` and `severityText`, the rendered message as `body.stringValue`, properties as typed attributes, the
template as `log.record.template`, and `traceId` and `spanId` when present. `options.propertyPrefix` prefixes property
attributes, and `options.attributes` are set last on every record.

### `web-logkit/server` (Node or any runtime, no DOM)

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
      "level": "warning",
      "category": ["shop", "orders"],
      "template": "Order {orderId} is {minutesLate} minutes late",
      "message": "Order 1042 is 17 minutes late",
      "properties": { "orderId": 1042, "minutesLate": 17 },
      "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
      "spanId": "00f067aa0ba902b7"
    }
  ]
}
```

- `timestamp` is milliseconds since the Unix epoch, from the browser's clock.
- `level` is one of `trace`, `debug`, `info`, `warning`, `error`, `fatal`.
- `template` is the message as written at the call site, so it is the same for every record from that line. Records
  logged with a tagged template literal get `{}` placeholders.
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

A Node endpoint, shortened from [`playground/relay/server.ts`](playground/relay/server.ts):

```ts
import { batchToOtlpLogs, parseLogBatch } from "web-logkit/server";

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

## Playground

A demo page and a relay, for trying the kit and for the end-to-end tests.

```sh
npm install
npm run dev
```

This builds the library and starts the relay on `http://127.0.0.1:8787` and the page on `http://127.0.0.1:5173`.
The page has buttons to log at each level, log structured fields, throw an uncaught error, reject a promise, raise
a burst of errors (10 are logged, then a summary after 10 seconds), call `GET /api/work` through `tracedFetch`
(every third call answers 500), flush, and toggle verbose logging. A panel shows what the relay has received.

The relay prints one JSON line per record, keeps the last 200 for `GET /api/received` (`DELETE` resets), and
stamps a fixed `tenant` and `user` to show where trusted attributes come from.

### Grafana

To see the logs and the trace in Grafana, start the stack and run the relay with an OTLP endpoint:

```sh
docker compose up -d
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 npm run dev
```

In PowerShell: `$env:OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318"; npm run dev`.

Open `http://127.0.0.1:3000` (no login needed).

- **Logs:** Explore, data source Loki, query `{service_name="playground-web"}`. Each line has `tenant` and
  `user_id` from the relay and the browser's fields as `client_*`.
- **Trace:** click "Call /api/work" until it answers 500. Copy the warning's `trace_id` from Loki and paste
  it into Explore with the Tempo data source. The trace holds the relay's `GET /api/work` span, whose parent is
  the span id the browser sent.

Stop the stack with `docker compose down`.

## Development

Requires Node 24 or later.

| Command             | What it does                                                           |
| ------------------- | ---------------------------------------------------------------------- |
| `npm run dev`       | Build the library, then run the relay and the playground.              |
| `npm run build`     | Compile the library to `packages/web-logkit/dist`.                     |
| `npm test`          | Unit tests (Vitest, happy-dom).                                        |
| `npm run test:e2e`  | Build, then run the Playwright tests against the playground and relay. |
| `npm run typecheck` | Build, then type-check the library, playground and tests.              |
| `npm run lint`      | oxlint and the oxfmt format check.                                     |
| `npm run lint:fix`  | Apply lint fixes and format.                                           |
| `npm run format`    | Format with oxfmt.                                                     |

The end-to-end tests need Chromium once: `npx playwright install chromium`.

The repository is an npm workspace: the library is in `packages/web-logkit`, the demo in `playground`, and the
Playwright tests in `e2e`.
