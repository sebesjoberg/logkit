# Sinks

| Sink                        | Import from                | What it does                                                                     |
| --------------------------- | -------------------------- | -------------------------------------------------------------------------------- |
| `getConsoleSink()`          | `@sebesjoberg/logkit`      | Writes to `console.debug`, `info`, `warn` or `error`, or lines with a formatter. |
| `getHttpSink(options)`      | `@sebesjoberg/logkit`      | Posts batches as JSON to your own backend.                                       |
| `getHttpSinks(options)`     | `@sebesjoberg/logkit`      | A log sink and a span sink that post one batch together.                         |
| `getOtlpHttpSink(options)`  | `@sebesjoberg/logkit/otlp` | Posts batches as OTLP/HTTP JSON to a collector.                                  |
| `getOtlpHttpSinks(options)` | `@sebesjoberg/logkit/otlp` | Posts records and spans as OTLP in one batch to your own backend.                |
| `getFaroSinks(options)`     | `@sebesjoberg/logkit/faro` | Posts records and spans in one Faro payload to a collector.                      |
| `getMemorySink(options?)`   | `@sebesjoberg/logkit`      | Keeps the latest records, for tests and for an in-page view.                     |
| `sampled(sink, options)`    | `@sebesjoberg/logkit`      | Wraps a sink and passes on a share of its records.                               |

To write your own, see [[Writing a Sink]].

## When a sink throws

The other sinks still get the record and the caller never sees the error. The first failure of each sink is
written with `console.error`, with the record's category and the error; later failures of that sink are silent.
To handle every failure yourself, pass `onSinkError`:

```ts
import { createLogger, getConsoleSink } from "@sebesjoberg/logkit";
import { auditSink } from "./audit-sink";

let sinkFailures = 0;

export const logger = createLogger({
  sinks: [getConsoleSink(), auditSink],
  onSinkError: (error, record) => {
    sinkFailures++;
    console.error("Sink failed", record.category.join("."), error);
  },
});
```

`onSinkError` is called for every record a sink throws on. It may throw or log without harm: what it logs goes
to the other sinks, not back to the one that failed. The network sinks do not throw when a request fails; they
retry, then discard and count the records.

## Console

`getConsoleSink(options?)` writes one line per record with the console method of its level:
`12:30:01.123 WARN  [app.orders] Order 1042 is late { OrderId: 1042 }`. Properties are passed as an object; a
caught error is passed on its own, so its stack is printed.

| Option       | Default                                  |                                                                                                                                                                                                    |
| ------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timestamps` | `true` outside a browser, `false` in one | `true`: local time as `HH:MM:SS.mmm`. `"utc"`: UTC as `HH:MM:SS.mmmZ`; the `Z` marks it as UTC, because a time without a date or an offset reads as local. `false`: no time.                       |
| `colors`     | `"auto"`                                 | `true`, `false` or `"auto"`. Auto uses `%c` styles in a browser and ANSI colours when the stream is a terminal. `NO_COLOR` turns them off; `FORCE_COLOR` turns them on, or off with `0`, and wins. |
| `formatter`  |                                          | A [formatter](#formatters): one string of text per record, written with `console.log` at every level. `timestamps` and `colors` are then the formatter's.                                          |

With a `formatter`, every level is written with `console.log`. In Node that keeps all lines in stdout, where
`console.warn` and `console.error` would write to stderr, so a collector that reads stdout only loses none of
them. Without one, the sink uses the method of the level.

## Formatters

A sink decides where a record goes, and a formatter decides what it looks like. A formatter is a function from a
record to its text, the type `TextFormatter`, and any sink that writes text takes one as its `formatter`.
Today that is the console sink. A sink that speaks a protocol, such as the HTTP, OTLP and Faro sinks, keeps its
own format, because the receiver expects that one.

```ts
import { getConsoleSink, jsonLines, pretty } from "@sebesjoberg/logkit";

getConsoleSink(); // the default layout, with expandable properties
getConsoleSink({ formatter: jsonLines() }); // one JSON object per line, for a scraper
getConsoleSink({ formatter: pretty({ timestamps: "utc" }) }); // the default layout as text, for a terminal
getConsoleSink({ formatter: (record) => `${record.level} ${record.message}` }); // your own line
```

Without a formatter the console sink passes the properties and the error as arguments of their own, which
developer tools keep expandable and Node inspects. A formatter returns a string, and a string cannot be expanded,
so in a browser leave the formatter out. A formatter is for lines: a terminal, or a log scraper that reads
stdout. Only `jsonLines()` promises one line per record; `pretty()` is for people and may span several. A browser's records reach a machine format on the server, through the HTTP sink and the relay; see
[[Backend Endpoint]].

| Formatter             | What a line looks like                                                                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pretty(options?)`    | The console layout as one string: `12:30:01.123 WARN  [app.orders] Order 1042 is late { OrderId: 1042 }`. It takes `timestamps` and `colors` as the console sink does. |
| `jsonLines(options?)` | One JSON object per line, with the field names of the OTLP mapping, for Alloy, Promtail or any scraper that reads JSON lines.                                          |

### pretty

In Node, the properties and a caught error read exactly as the console sink prints them without a formatter,
because `pretty` formats them with the same function `console.log` uses. Where there is no Node, the properties
are written as JSON and the error as its stack. `colors: "auto"` colours when stdout is a terminal, where the
console sink writes a formatter's lines; `NO_COLOR` and `FORCE_COLOR` work as on the console sink. In a browser,
`"auto"` does not colour, since the styles of developer tools cannot be put in a string.

`pretty` is for a person reading a terminal, and a record is not always one line: Node breaks a large properties
object over several, and an error's stack has a line per frame. A tool that reads one record per line should get
`jsonLines()`.

### jsonLines

Each record is one line:

```text
{"timestamp":"2026-12-16T10:15:02.123Z","severity_text":"WARN","severity_number":13,"body":"Order 1042 is 17 minutes late","log.record.template":"Order {OrderId} is {MinutesLate} minutes late","scope.name":"app.orders","trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7","OrderId":1042,"MinutesLate":17}
```

| Field                 | Value                                                              |
| --------------------- | ------------------------------------------------------------------ |
| `timestamp`           | The record's time, ISO 8601 in UTC with milliseconds.              |
| `severity_text`       | `DEBUG`, `INFO`, `WARN` or `ERROR`, as in OTLP.                    |
| `severity_number`     | 5, 9, 13 or 17, as in OTLP. Loki and Alloy can map levels from it. |
| `body`                | The rendered message.                                              |
| `log.record.template` | The template, with its placeholders.                               |
| `scope.name`          | The category joined with dots.                                     |
| `trace_id`, `span_id` | When the record has them.                                          |

The names are those of the OTLP mapping, so a query in Grafana works whether the records were pushed with the
OTLP sink or scraped from stdout. The properties follow at the top level, as in Serilog's CLEF, so
`| json | OrderId = 1042` works in Loki.

- A fixed field always wins: a property named `body`, `trace_id` or `severity_text` is left out, even when the
  record has no trace. The `placeholder-casing` rule keeps properties in one casing and the fixed fields are
  snake_case, so a clash is rare.
- Values go through the same conversion as `toWireRecord`: an `Error` becomes `{ name, message, stack }`, a cycle
  becomes `"[Circular]"`, a `BigInt` a string. Line breaks and control characters are escaped, so a record is
  always one line that `JSON.parse` reads back, and the formatter never throws.

| Option       | Default     | Meaning                                                                                                    |
| ------------ | ----------- | ---------------------------------------------------------------------------------------------------------- |
| `attributes` | none        | Fields on every line, such as `{ "service.name": "shop-api" }`. They win over a property of the same name. |
| `limits`     | 8000, 6, 50 | `{ maxStringLength, maxDepth, maxEntries }`, applied to property values as on the HTTP sink.               |

The line shape is stable: fields are only added. See [[Stability]].

To write a formatter of your own, or a sink that takes one, see [[Writing a Sink]].

## HTTP

```ts
import { getHttpSink } from "@sebesjoberg/logkit";

const sink = getHttpSink({
  url: "/api/logs",
  headers: () => ({ "X-CSRF-Token": readCsrfToken() }),
  context: () => ({ release: "1.4.0" }),
});
```

| Option             | Default     | Meaning                                                                                                     |
| ------------------ | ----------- | ----------------------------------------------------------------------------------------------------------- |
| `url`              | required    | Where batches are posted.                                                                                   |
| `headers`          | none        | `() => Record<string, string>`, called for every request.                                                   |
| `context`          | none        | `() => Record<string, unknown>`, fields sent once per batch.                                                |
| `maxBatchSize`     | 20          | Records per request. A full batch is sent at once.                                                          |
| `flushIntervalMs`  | 5000        | How long a record waits for more records.                                                                   |
| `maxQueueSize`     | 200         | Records held in memory. When full, the oldest is discarded and counted.                                     |
| `maxPayloadBytes`  | 60000       | Largest request body in bytes. Larger batches are split; a record too large alone is discarded and counted. |
| `maxAttempts`      | 3           | Tries per batch. After the last one the batch is discarded and counted.                                     |
| `retryBaseDelayMs` | 1000        | Wait before the second try. Doubles per try, with jitter.                                                   |
| `retryMaxDelayMs`  | 30000       | Longest wait between tries.                                                                                 |
| `limits`           | 8000, 6, 50 | `{ maxStringLength, maxDepth, maxEntries }`, applied to record properties.                                  |
| `fetch`            | global      | Replaces `fetch`, for tests.                                                                                |

- Requests are `POST` with `Content-Type: application/json` and `keepalive: true`.
- A network error or a 408, 429 or 5xx answer is retried. Any other answer that is not 2xx discards the batch at
  once.
- When a page is hidden or unloaded the queue is sent with `navigator.sendBeacon` as `text/plain`. If the browser
  refuses the beacon, or `headers` is set, a keepalive `fetch` is used.
- The sink never throws into your code and never logs. Give it the plain `fetch`, not a traced one.
- `sink.flush()` sends what is queued, retries as configured and never rejects. The root logger's `flush()` calls
  it, and its `dispose()` awaits it before it disposes the sink, so disposing the logger waits for delivery.
- `sink.dispose()` is synchronous. It stops the timers and page listeners and sends what is still queued the way
  it is sent when a page is hidden: one request per batch, not awaited and not retried, so a request that fails
  loses its records. A batch that was waiting to be retried is sent once more in the same way. Records written
  to the sink afterwards are discarded. To wait for delivery, `await sink.flush()` first or dispose the logger.

The body is described in [[Backend Endpoint]].

### Records and spans in one batch

`getHttpSinks(options)` returns a log sink and a span sink that share one batch. Records and spans wait in one
queue, leave on one timer, and go in one request to one URL. When the page is hidden, one beacon carries both.

```ts
import { createTelemetry, getHttpSinks } from "@sebesjoberg/logkit";

const sinks = getHttpSinks({ url: "/api/logkit" });

export const telemetry = createTelemetry({ category: "app", sinks: [sinks.logs], spans: sinks.spans });
export const { logger, fetch: tracedFetch } = telemetry;
```

- It takes the options of `getHttpSink`. `maxBatchSize` and `maxQueueSize` count records and spans together, so
  a batch never holds more of either kind than `maxBatchSize`.
- The body is `{ context, dropped, records, spans }`. An empty array is left out. `dropped` counts the records
  and spans discarded since the previous batch, together.
- `createRelayHandler` reads this body. An endpoint of your own must read both arrays; see [[Backend Endpoint]].
- It returns `{ logs, spans, flush, dispose }`. `flush()` on the pair or on either sink sends the shared batch.
- Disposing one sink stops what is written to it, and the other keeps working. The batch is sent and its timer
  and page listeners released when both are disposed, or with the pair's `dispose()`. So disposing the logger
  does not lose the spans that come after it. `await telemetry.dispose()` flushes and disposes both sinks, which
  releases the pair; call it before the application stops.

## OTLP

```ts
import { getOtlpHttpSink } from "@sebesjoberg/logkit/otlp";

const sink = getOtlpHttpSink({
  url: "https://collector.example/v1/logs",
  resource: { "service.name": "shop-web" },
  context: () => ({ release: "1.4.0" }),
});
```

Takes the options of the HTTP sink, with two differences: `resource` (resource attributes, required), and
`context` returns strings, numbers and booleans, which are added to every record of a batch as attributes.

- Each category becomes a scope, the message the body, the properties typed attributes and the template the
  attribute `log.record.template`.
- Records the sink discarded are reported as one extra `warn` record in the category `logkit`.
- The beacon sent when a page is hidden is `application/json`.
- From a browser the collector must allow the page's origin. Sending through your own backend avoids that; see
  [[Backend Endpoint]]. Both ways are compared in [[Server and Client Apps]], with `getAppSinks`, which sends
  through your backend from the browser and straight to the collector from the server, or, with
  `logs: "stdout"`, writes the server's records as JSON lines for a scraper; see [[Push or Scrape]].

`toOtlpLogs(records, resource, options?)`, from the same entry point, maps wire records to the OTLP request body
without sending it. Its options are `propertyPrefix` (a prefix for the attributes that come from properties) and
`attributes` (set on every record, after its properties).

### Records and spans in one OTLP batch

`getOtlpHttpSinks(options)` is `getHttpSinks` with an OTLP body. Records and spans wait in one queue, leave on
one timer, and go in one request to one URL.

```ts
import { createTelemetry } from "@sebesjoberg/logkit";
import { getOtlpHttpSinks } from "@sebesjoberg/logkit/otlp";

const otlp = getOtlpHttpSinks({ url: "/otlp", resource: { "service.name": "shop-browser" } });

export const telemetry = createTelemetry({ category: "app", sinks: [otlp.logs], spans: otlp.spans });
export const { logger, fetch: tracedFetch } = telemetry;
```

- It takes the options of `getOtlpHttpSink`, and returns `{ logs, spans, flush, dispose }` as `getHttpSinks`
  does.
- The body holds `resourceLogs` and `resourceSpans` in one object. An empty part is left out.
- A collector takes logs at `/v1/logs` and traces at `/v1/traces`, so it cannot take this body. `url` is a route
  of your own backend that passes each part on to its path; [[ASP.NET Core|Recipe ASP.NET Core]] has one.
- Records and spans the sinks discarded are reported together as one `warn` record in the category `logkit`,
  "Dropped {count} log records and spans". `getOtlpHttpSpanSink` does not report the spans it discards, because
  OTLP traces have no place for the count.
- `await telemetry.dispose()` flushes and disposes both sinks, which releases the pair.

## Faro

`getFaroSinks(options)` returns a log sink and a span sink that post [Grafana Faro](https://grafana.com/oss/faro/)'s
payload format. Records and spans share one batch and go in one request, as with `getHttpSinks`, straight to a
collector's Faro receiver: `faroreceiver` in the OpenTelemetry Collector (contrib) or `otelcol.receiver.faro` in
Alloy. No backend route is needed. The setup is in [[Faro Receiver|Recipe Faro Receiver]].

```ts
import { createTelemetry } from "@sebesjoberg/logkit";
import { getFaroSinks } from "@sebesjoberg/logkit/faro";

const sinks = getFaroSinks({
  url: "https://faro.example.com/",
  app: { name: "shop-web", version: "1.4.0", environment: "production" },
  context: () => ({ "page.path": location.pathname }),
});

export const telemetry = createTelemetry({ category: "app", sinks: [sinks.logs], spans: sinks.spans });
export const { logger, fetch: tracedFetch } = telemetry;
```

Takes the options of the HTTP sink, with two differences: `app` (required), and `context` returns strings,
numbers and booleans.

| Option | Meaning                                                                                                    |
| ------ | ---------------------------------------------------------------------------------------------------------- |
| `app`  | `{ name, version?, environment?, namespace? }`, sent as `meta.app`. The receiver makes the resource of it. |

What the receiver makes of a batch:

| logkit              | Faro payload                                           | After the receiver                                             |
| ------------------- | ------------------------------------------------------ | -------------------------------------------------------------- |
| `app.name`          | `meta.app.name`                                        | Resource `service.name` of logs and spans.                     |
| `app.version`       | `meta.app.version`                                     | Resource `service.version`.                                    |
| `app.environment`   | `meta.app.environment`                                 | Resource `deployment.environment.name`.                        |
| `app.namespace`     | `meta.app.namespace`                                   | Resource `service.namespace`.                                  |
| The message         | `logs[].message`                                       | `message=` in the log body.                                    |
| The level           | `logs[].level`, the same name                          | `level=` in the log body. The severity fields are not set.     |
| The time            | `logs[].timestamp`, RFC 3339                           | `timestamp=` in the log body. The log's time field is not set. |
| A property          | `logs[].context`, as text                              | `context_<name>=` in the log body.                             |
| An `error` object   | `context` `error.name`, `error.message`, `error.stack` | `context_error.name=` and so on in the log body.               |
| The category        | `context` `logkit.category`                            | `context_logkit.category=` in the log body.                    |
| The template        | `context` `log.record.template`                        | `context_log.record.template=` in the log body.                |
| `traceId`, `spanId` | `logs[].trace`                                         | The log's trace id and span id.                                |
| `context`           | Every log's `context`, as text                         | `context_<name>=` in the log body.                             |
| A span              | `traces`, OTLP JSON                                    | The span as it is, with the resource above.                    |
| `context`           | Every span's attributes                                | Span attributes.                                               |
| `dropped`           | One extra `warn` log, category `logkit`                | A log like the others.                                         |

- The receiver turns each log into one [logfmt](https://brandur.org/logfmt) line: the body. Its only attribute
  is `kind=log`. Strings go in as they are and other values as JSON text, because Faro's `context` holds strings.
  To lift the level, the time and the context into fields, see [[Faro Receiver|Recipe Faro Receiver]].
- An empty `logs` or `traces` is left out. Faro's `exceptions`, `events` and `measurements` are not used.
- The beacon sent when a page is hidden is `application/json`. The receivers answer `415` to any other content
  type, `text/plain` and `application/json; charset=utf-8` included.
- `headers` is sent with every request, for a receiver behind a proxy that checks an API key. As with the other
  sinks, a sink with `headers` sends no beacon and uses a keepalive `fetch`.
- It returns `{ logs, spans, flush, dispose }` and has the lifecycle of `getHttpSinks`.
- Nothing vouches for what the browser sends: anyone who can reach the receiver can post any `app.name` and any
  log. The same holds for the OTLP sinks posting to a collector directly. Sending through your own backend avoids
  it; see [[Server and Client Apps]].
- Both receivers are young: `faroreceiver` is alpha and `otelcol.receiver.faro` is public preview. What they make
  of a payload may change.

## Memory

```ts
import { createLogger, getMemorySink } from "@sebesjoberg/logkit";

const sink = getMemorySink({ maxRecords: 50 });
const logger = createLogger({ sinks: [sink] });

logger.info("Saved order {OrderId}", { OrderId: 7 });

const messages = sink.records.map((record) => record.message); // ["Saved order 7"]
sink.clear();
```

`maxRecords` defaults to 100. When one more record arrives, the oldest is discarded. `records` lists them oldest
first.

## Sampling

`sampled(sink, options)` wraps a sink so that it gets only a share of the `debug` and `info` records. `warn` and
`error` records always pass. Give the wrapped sink to `createLogger` with `categories` to sample one busy
category and leave the others whole:

```ts
import { createLogger, getConsoleSink, getHttpSink, sampled } from "@sebesjoberg/logkit";

const http = getHttpSink({ url: "/api/logs" });

export const logger = createLogger({
  category: "app",
  sinks: [
    getConsoleSink(),
    { sink: sampled(http, { rate: 0.05 }), categories: [["app", "poll"]] },
    {
      sink: http,
      categories: [
        ["app", "orders"],
        ["app", "auth"],
      ],
    },
  ],
});
```

| Option   | Default             | Meaning                                                                            |
| -------- | ------------------- | ---------------------------------------------------------------------------------- |
| `rate`   | required            | The share that is passed on, above 0 and at most 1. `0.05` is about one in twenty. |
| `levels` | `["debug", "info"]` | The levels that are sampled. Records of every other level always pass.             |
| `random` | `Math.random`       | `() => number`, for tests. A record passes when it returns less than `rate`.       |

- Each record is drawn on its own. Over many records the share is close to `rate`, not exactly it, and records
  that come in a regular pattern cannot line up with the sampling so that one call site is always left out.
- A `rate` of 0, a negative one, one above 1 or `NaN` makes `sampled` throw a `RangeError` when it is called. To
  stop a level entirely, use `minLevel`.
- Sampling happens in the sink, after the logger's level and category filters, the context and the redaction.
  The record is not marked as sampled.
- `flush()` and `dispose()` go to the wrapped sink. A sink that is listed twice, as `http` is above, is flushed
  and disposed twice, which the built-in sinks allow.
- `categories` only lists what a sink accepts, so the second entry has to name the categories that are not
  sampled.

## Types

`ConsoleSinkOptions`, `SampledOptions`, `HttpSinkOptions`, `CombinedSinks`, `MemorySink`, `MemorySinkOptions`, `BatchingSink`, `BatchOptions`, `TransportOptions` and
`SerializeLimits` are exported from `@sebesjoberg/logkit`. `OtlpHttpSinkOptions`, `OtlpMappingOptions`,
`OtlpAttributeValue` and the request types (`OtlpLogsRequest`, `OtlpCombinedRequest`, `OtlpScopeLogs`,
`OtlpLogRecord`, `OtlpKeyValue`, `OtlpAnyValue`) are exported from `@sebesjoberg/logkit/otlp`. `FaroSinksOptions`, `FaroApp`, `FaroLog` and
`FaroPayload` are exported from `@sebesjoberg/logkit/faro`.
