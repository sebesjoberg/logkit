# Tracing

`createTelemetry` creates a logger, a traced `fetch` and spans that share their sinks and their lifecycle. Its
`fetch` does three things for the requests you choose:

- It sets a W3C `traceparent` header, so the backend continues the browser's trace.
- It logs a warning with the same trace id when a request fails.
- With `spans`, it writes a client span for the request. Without one, a trace backend shows the server's span
  with a parent it never received.

```ts
import { createTelemetry, getConsoleSink, getHttpSinks } from "@sebesjoberg/logkit";

const sinks = getHttpSinks({ url: "/api/logkit" });

export const telemetry = createTelemetry({
  category: "app",
  sinks: [getConsoleSink(), sinks.logs],
  spans: sinks.spans,
});
export const { logger, fetch: tracedFetch } = telemetry;

const response = await tracedFetch("/api/orders/1042");
```

`createTelemetry` takes the options of `createLogger` (see [[Getting Started]]), all of them optional, and these:

| Option        | Default                         | Meaning                                                                 |
| ------------- | ------------------------------- | ----------------------------------------------------------------------- |
| `spans`       | none                            | A span sink. Left out: no spans are written, and the rest works as is.  |
| `spanName`    | the HTTP method                 | `({ method, url }) => string \| undefined`, the name of a request span. |
| `propagateTo` | same-origin requests, in a page | `(url: URL) => boolean`, which requests get the header and a span.      |
| `fetch`       | global                          | The `fetch` that the traced `fetch` calls.                              |

It returns `{ logger, fetch, startSpan, withSpan, flush, dispose }`:

- `flush()` sends what the sinks and the span sink hold. `dispose()` stops logging and spans, flushes, then
  disposes both. Neither rejects. The object has `Symbol.asyncDispose`, so `await using` disposes it.
- Each part works with what it is given. Without `sinks` nothing is logged, without `spans` no span is written,
  and `fetch` still sets the header.
- Logging only? Use `createLogger`. An application that never imports `createTelemetry` does not bundle the
  tracing code.

On a server there is no page origin, so no request gets the header until `propagateTo` names the hosts:

```ts
import { createTelemetry, getConsoleSink } from "@sebesjoberg/logkit";

export const telemetry = createTelemetry({
  category: "service",
  sinks: [getConsoleSink()],
  propagateTo: (url) => url.hostname === "orders.internal.example",
});
```

The response is returned and the error rethrown unchanged. A span sink or a `spanName` that throws does not
fail the request; the first failure of a span sink is logged as a warning.

## The warning

- A request fails when the network fails or the status is 500 or above. Aborted requests are not logged.
- The warning is written in the category `fetch` under the telemetry's category, such as `app.fetch`, so
  `levels` can quiet it.
- The warning has the properties `traceId` and `spanId` (when the request got the header), `method`, `path`,
  `durationMs`, and `status` for an answer or `reason` and `error` for a network failure. `path` never includes
  the query string, and includes the origin when the request goes to another origin.
- The HTTP sink moves a well-formed `traceId` and `spanId` out of the properties to the top of the wire record,
  and the OTLP mapping sets them on the log record. With `spans` set they are the ids of the request's span, so
  the trace backend can show the warning on that span.

## Request spans

A request gets a span when it gets the header. A request to an origin that `propagateTo` does not match gets
neither: no server would continue that trace, and the span would send the addresses of third parties to your
backend.

The span's `spanId` is the one in the `traceparent` that was sent, so the server's span names it as its parent.
It starts when `fetch` is called and ends when the response headers arrive or the request fails. Reading the
body is not part of it.

```json
{
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "spanId": "00f067aa0ba902b7",
  "name": "GET",
  "kind": "client",
  "startTime": 1765872000000,
  "endTime": 1765872000184.3,
  "status": "unset",
  "attributes": {
    "http.request.method": "GET",
    "server.address": "shop.example",
    "server.port": 443,
    "url.full": "https://shop.example/api/orders/1042",
    "http.response.status_code": 200
  }
}
```

The names, the status and the attributes follow the OpenTelemetry conventions for HTTP client spans:

| Field                           | Value                                                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                          | The method, or what `spanName` returns. `HTTP` for a method the conventions do not know.                                                      |
| `startTime`, `endTime`          | Milliseconds since the Unix epoch, on the browser's clock. They can have a fraction.                                                          |
| `status`                        | `error` when the network fails and for a 4xx or 5xx answer, otherwise `unset`. An aborted request is `unset`.                                 |
| `parentSpanId`                  | Present only when the caller set a `traceparent` header; see below.                                                                           |
| `http.request.method`           | The method in upper case, or `_OTHER`. `http.request.method_original` is added when what the caller wrote differs.                            |
| `server.address`, `server.port` | The host and port of the URL.                                                                                                                 |
| `url.full`                      | Scheme, host and path. The query string, the fragment and credentials are always left out.                                                    |
| `http.response.status_code`     | The status, when an answer arrived. Left out for an opaque response (`mode: "no-cors"`), whose status cannot be read; its span stays `unset`. |
| `error.type`                    | The status as text for a 4xx or 5xx answer, the error's `name` for a network failure. Absent otherwise.                                       |

The warning and the span differ on 4xx on purpose: for a client span the conventions count 4xx as an error, and
a 404 is rarely worth a warning.

### Naming a span

The name must be one of a small set of values, so never put a path with ids in it. Return a route template for
the routes you know and `undefined` for the rest. An empty name, or a `spanName` that throws, also gives the
method:

```ts
import { createTelemetry } from "@sebesjoberg/logkit";
import { sinks } from "./sinks";

const orderPath = /^\/api\/orders\/\d+$/;

export const telemetry = createTelemetry({
  category: "app",
  sinks: [sinks.logs],
  spans: sinks.spans,
  spanName: ({ method, url }) => (orderPath.test(url.pathname) ? `${method} /api/orders/{id}` : undefined),
});
```

### A traceparent the caller set

Without `spans`, a `traceparent` header the caller set is sent on unchanged. With `spans`, the request gets a
span id of its own in the same trace, the header carries that id, and the span has the caller's span id as
`parentSpanId`. A caller's header that says the trace is not sampled (flags `00`) is sent on unchanged, and no
span is written.

## Spans of your own

`startSpan` starts an `internal` span for work that is not a request, and writes it when it ends. With `using`
it ends when the block is left, however it is left:

```ts
import { telemetry } from "./log";

export function priceCart(cart: Cart): number {
  using span = telemetry.startSpan("price cart", { attributes: { "cart.items": cart.items.length } });
  const total = sumPrices(cart);
  if (cart.coupon !== undefined) span.set("cart.coupon", true);
  return total;
}
```

`using` needs TypeScript 5.2 or later and `Symbol.dispose` at run time. Without it, end the span yourself, in a
`finally`.

`withSpan` runs a callback in a span and ends it when the callback settles. When the callback throws or rejects,
the span is marked as failed and the error is passed on unchanged:

```ts
import { telemetry } from "./log";

export function checkOut(cartId: number): Promise<Response> {
  return telemetry.withSpan("check out", { attributes: { "cart.id": cartId } }, (span) =>
    telemetry.fetch(`/api/carts/${cartId}/order`, { method: "POST", headers: { traceparent: span.traceparent } }),
  );
}
```

| Option       | Meaning                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------- |
| `parent`     | A span, or a `traceparent` value; the new span becomes its child. Left out: a new trace. |
| `attributes` | Strings, numbers and booleans, set when the span starts.                                 |

A span has:

| Member        | What it is                                                                                |
| ------------- | ----------------------------------------------------------------------------------------- |
| `traceId`     | 32 lowercase hex characters.                                                              |
| `spanId`      | 16 lowercase hex characters.                                                              |
| `traceparent` | The span as a `traceparent` value: the header of a request that belongs under it.         |
| `logger`      | The telemetry's logger, with the span's `traceId` and `spanId` on every record.           |
| `set(k, v)`   | Sets an attribute. A value that is not a string, a finite number or a boolean is ignored. |
| `fail(error)` | Marks the span as failed: the status `error`, and `error.type` with the error's `name`.   |
| `end()`       | Ends the span and writes it. Later calls, and `set` and `fail` after it, do nothing.      |

The name must be one of a small set of values, as for requests. A span under a parent that is not sampled is
not written. Without `spans` a span is never written, but it still has ids, so its requests and records share
its trace.

## Span sinks

A span sink is a function that takes a span: `(span: SpanRecord) => void`.

| Sink                              | Import from                | What it does                                                             |
| --------------------------------- | -------------------------- | ------------------------------------------------------------------------ |
| `getHttpSpanSink(options)`        | `@sebesjoberg/logkit`      | Posts batches as JSON to your own backend; see [[Backend Endpoint]].     |
| `getHttpSinks(options).spans`     | `@sebesjoberg/logkit`      | The same, in one batch with the records of its log sink.                 |
| `getOtlpHttpSpanSink(options)`    | `@sebesjoberg/logkit/otlp` | Posts batches as OTLP/HTTP JSON to a collector's `/v1/traces`.           |
| `getOtlpHttpSinks(options).spans` | `@sebesjoberg/logkit/otlp` | OTLP in one batch with the records of its log sink, to your own backend. |
| `getFaroSinks(options).spans`     | `@sebesjoberg/logkit/faro` | Posts them in a Faro payload, with the records, to a Faro receiver.      |
| `getMemorySpanSink(options?)`     | `@sebesjoberg/logkit`      | Keeps the latest spans (`maxSpans`, default 100) in `spans`, for tests.  |

The network sinks are made with `createBatchingSink`, as the log sinks are, and take the same `url`, `headers`,
`fetch` and batching options with the same defaults; see [[Sinks]]. `getHttpSpanSink` also takes `context`,
fields sent once per batch. `getOtlpHttpSpanSink` takes `resource` (required) and a `context` of strings,
numbers and booleans, which become attributes of every span.

```ts
import { createTelemetry } from "@sebesjoberg/logkit";
import { getOtlpHttpSpanSink } from "@sebesjoberg/logkit/otlp";

export const telemetry = createTelemetry({
  category: "app",
  spans: getOtlpHttpSpanSink({ url: "https://collector.example/v1/traces", resource: { "service.name": "shop-web" } }),
});
```

- Queued spans are sent when the page is hidden, as queued records are.
- The telemetry flushes and disposes its span sink with its log sinks. Before the application stops, call
  `await telemetry.dispose()`.
- Give a span sink the plain `fetch`, which is the default, not the traced one: its own requests would make
  spans.
- The span sink of `getFaroSinks` shares one batch with its log sink, and sends the spans to a collector's Faro
  receiver as OTLP JSON, with the resource made from `app`; see [[Sinks]].
- `getHttpSpanSink` reports the spans it had to discard in `dropped`, and `getHttpSinks` counts them there with
  the records. `getOtlpHttpSinks` and `getFaroSinks` count them with the records in one `warn` record.
  `getOtlpHttpSpanSink` does not report them: OTLP traces have no place for the count.
- `toOtlpTraces(spans, resource, options?)`, from `@sebesjoberg/logkit/otlp`, maps spans to the OTLP request
  body without sending it. Its `attributes` option is set on every span after the span's own attributes.
- To send spans somewhere else, write a function, or build a batched one with
  `createBatchingSink<Item, SpanRecord>`; see [[Writing a Sink]].

In a test:

```ts
import { createTelemetry, getMemorySpanSink } from "@sebesjoberg/logkit";

const spans = getMemorySpanSink();
const telemetry = createTelemetry({ spans, propagateTo: () => true });

await telemetry.fetch("https://api.example/v1/orders");

const names = spans.spans.map((span) => span.name); // ["GET"]
spans.clear();
```

## What it does not do

Tracing in logkit is kept small on purpose: request spans, spans you start yourself, and the ids on your
records. For more, use the [OpenTelemetry JavaScript SDK](https://opentelemetry.io/docs/languages/js/) in the
browser, which can send to the same collector.

- There is no current span. A span becomes a child only where you pass it, or its `traceparent`: nothing
  follows `await` or callbacks by itself. Browsers have no way yet to carry it across `await`.
- Only `fetch` makes spans by itself. Page loads, clicks, `XMLHttpRequest` and resource timings are not
  instrumented.
- There are no span events or links, and no `tracestate`.
- There is no sampling of new traces: every request that gets the header gets a span. Sample in the collector,
  or wrap the span sink in a function that passes on a share of the traces.
- Times come from the browser's clock. A browser whose clock is off shows its span shifted against the
  server's.

## The header itself

```ts
import { createTraceparent, parseTraceparent } from "@sebesjoberg/logkit";

const header = createTraceparent(); // "00-<32 hex>-<16 hex>-01"
const context = parseTraceparent(header); // { traceId, spanId, sampled } or undefined
```

## Types

`Telemetry`, `TelemetryOptions`, `Span`, `SpanOptions`, `Disposal`, `TracedRequest`, `TraceContext`,
`SpanRecord`, `SpanSink`, `FlushableSpanSink`, `SpanKind`, `SpanStatus`, `SpanAttributeValue`,
`HttpSpanSinkOptions`, `MemorySpanSink`, `MemorySpanSinkOptions` and `WireSpanBatch` are exported from
`@sebesjoberg/logkit`. `OtlpHttpSpanSinkOptions`, `OtlpTraceMappingOptions`, `OtlpCombinedRequest` and the
request types (`OtlpTracesRequest`, `OtlpScopeSpans`, `OtlpSpan`) are exported from `@sebesjoberg/logkit/otlp`.
