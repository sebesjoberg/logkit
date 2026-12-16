# Tracing

`createTracedFetch` wraps `fetch`. It does three things for the requests you choose:

- It sets a W3C `traceparent` header, so the backend continues the browser's trace.
- With `logger`, it logs a warning with the same trace id when a request fails.
- With `spans`, it writes a client span for the request. Without one, a trace backend shows the server's span
  with a parent it never received.

```ts
import { createTracedFetch, getHttpSpanSink } from "@sebesjoberg/logkit";
import { logger } from "./log";

export const spans = getHttpSpanSink({ url: "/api/spans" });

export const tracedFetch = createTracedFetch({ logger: logger.child("fetch"), spans });

const response = await tracedFetch("/api/orders/1042");
```

| Option        | Default                         | Meaning                                                            |
| ------------- | ------------------------------- | ------------------------------------------------------------------ |
| `logger`      | none                            | Where failures are logged. Left out: nothing is logged.            |
| `spans`       | none                            | A span sink. Left out: no spans are made.                          |
| `spanName`    | the HTTP method                 | `({ method, url }) => string \| undefined`, the name of the span.  |
| `propagateTo` | same-origin requests, in a page | `(url: URL) => boolean`, which requests get the header and a span. |
| `fetch`       | global                          | Replaces `fetch`.                                                  |

- The response is returned and the error rethrown unchanged. A span sink or a `spanName` that throws does not
  fail the request.
- On a server there is no page origin, so no request gets the header until `propagateTo` names the hosts:

```ts
import { createTracedFetch } from "@sebesjoberg/logkit";
import { logger } from "./log";

export const tracedFetch = createTracedFetch({
  logger: logger.child("fetch"),
  propagateTo: (url) => url.hostname === "orders.internal.example",
});
```

## The warning

- A request fails when the network fails or the status is 500 or above. Aborted requests are not logged.
- The warning has the properties `traceId` and `spanId` (when the request got the header), `method`, `path`,
  `durationMs`, and `status` for an answer or `reason` and `error` for a network failure. `path` never includes
  the query string, and includes the origin when the request goes to another origin.
- The HTTP sink moves a well-formed `traceId` and `spanId` out of the properties to the top of the wire record,
  and the OTLP mapping sets them on the log record. With `spans` set they are the ids of the request's span, so
  the trace backend can show the warning on that span.

## Spans

A request gets a span when it gets the header. A request to an origin that `propagateTo` does not match gets
neither: no server would continue that trace, and the span would send the addresses of third parties to your
backend.

The span's `spanId` is the one in the `traceparent` that was sent, so the server's span names it as its parent.
It starts when `tracedFetch` is called and ends when the response headers arrive or the request fails. Reading
the body is not part of it.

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
import { createTracedFetch } from "@sebesjoberg/logkit";
import { spans } from "./tracing";

const orderPath = /^\/api\/orders\/\d+$/;

export const tracedFetch = createTracedFetch({
  spans,
  spanName: ({ method, url }) => (orderPath.test(url.pathname) ? `${method} /api/orders/{id}` : undefined),
});
```

### A traceparent the caller set

Without `spans`, a `traceparent` header the caller set is sent on unchanged. With `spans`, the request gets a
span id of its own in the same trace, the header carries that id, and the span has the caller's span id as
`parentSpanId`. A caller's header that says the trace is not sampled (flags `00`) is sent on unchanged, and no
span is written.

### Span sinks

A span sink is a function that takes a span: `(span: SpanRecord) => void`.

| Sink                           | Import from                | What it does                                                            |
| ------------------------------ | -------------------------- | ----------------------------------------------------------------------- |
| `getHttpSpanSink(options)`     | `@sebesjoberg/logkit`      | Posts batches as JSON to your own backend; see [[Backend Endpoint]].    |
| `getHttpSinks(options).spans`  | `@sebesjoberg/logkit`      | The same, in one batch with the records of its log sink.                |
| `getOtlpHttpSpanSink(options)` | `@sebesjoberg/logkit/otlp` | Posts batches as OTLP/HTTP JSON to a collector's `/v1/traces`.          |
| `getFaroSinks(options).spans`  | `@sebesjoberg/logkit/faro` | Posts them in a Faro payload, with the records, to a Faro receiver.     |
| `getMemorySpanSink(options?)`  | `@sebesjoberg/logkit`      | Keeps the latest spans (`maxSpans`, default 100) in `spans`, for tests. |

The two network sinks are made with `createBatchingSink`, as the log sinks are, and take the same `url`,
`headers`, `fetch` and batching options with the same defaults; see [[Sinks]]. `getHttpSpanSink` also takes
`context`, fields sent once per batch. `getOtlpHttpSpanSink` takes `resource` (required) and a `context` of
strings, numbers and booleans, which become attributes of every span.

```ts
import { getOtlpHttpSpanSink } from "@sebesjoberg/logkit/otlp";

export const spans = getOtlpHttpSpanSink({
  url: "https://collector.example/v1/traces",
  resource: { "service.name": "shop-web" },
});
```

- Queued spans are sent when the page is hidden, as queued records are.
- No logger owns a span sink, so nothing flushes it for you. Before the application stops, call
  `await spans.flush()` and then `spans.dispose()`.
- The span sink of `getHttpSinks` shares one batch with its log sink, so records and spans leave in the same
  requests. Flushing the logger sends the spans too. Disposing the logger does not stop the span sink: the batch
  is released when both sinks are disposed. Call `await sinks.flush()` and `sinks.dispose()` on the pair; see
  [[Sinks]].
- Give a span sink the plain `fetch`, which is the default, not a traced one: its own requests would make spans.
- The span sink of `getFaroSinks` works the same way, and sends the spans to a collector's Faro receiver as OTLP
  JSON, with the resource made from `app`; see [[Sinks]].
- `getHttpSpanSink` reports the spans it had to discard in `dropped`, and `getHttpSinks` counts them there with
  the records. `getFaroSinks` counts them with the records in one `warn` log. `getOtlpHttpSpanSink` does not
  report them.
- `toOtlpTraces(spans, resource, options?)`, from `@sebesjoberg/logkit/otlp`, maps spans to the OTLP request
  body without sending it. Its `attributes` option is set on every span after the span's own attributes.
- To send spans somewhere else, write a function, or build a batched one with
  `createBatchingSink<Item, SpanRecord>`; see [[Writing a Sink]].

In a test:

```ts
import { createTracedFetch, getMemorySpanSink } from "@sebesjoberg/logkit";

const spans = getMemorySpanSink();
const tracedFetch = createTracedFetch({ spans, propagateTo: () => true });

await tracedFetch("https://api.example/v1/orders");

const names = spans.spans.map((span) => span.name); // ["GET"]
spans.clear();
```

### A span of your own

`withSpan` times a callback and writes one `internal` span when it settles. The callback gets the `traceparent`
of the new span. Pass it as a header to a traced fetch to make the request a child of the span:

```ts
import { withSpan } from "@sebesjoberg/logkit";
import { spans, tracedFetch } from "./tracing";

export async function checkOut(cartId: number): Promise<Response> {
  return withSpan({ name: "check out", spans, attributes: { "cart.id": cartId } }, (traceparent) =>
    tracedFetch(`/api/carts/${cartId}/order`, { method: "POST", headers: { traceparent } }),
  );
}
```

| Option       | Meaning                                                                             |
| ------------ | ----------------------------------------------------------------------------------- |
| `name`       | The span's name. Keep it to a small set of values.                                  |
| `spans`      | The span sink.                                                                      |
| `parent`     | A `traceparent` value; the span becomes a child of its span. Left out: a new trace. |
| `attributes` | Strings, numbers and booleans.                                                      |

When the callback throws or rejects, the span has the status `error` and the attribute `error.type` with the
error's `name`, and the error is passed on unchanged.

### What it does not do

- There is no current span. A span becomes a child only where you pass a `traceparent`: nothing follows `await`
  or callbacks by itself.
- Only `tracedFetch` makes spans by itself. Page loads, clicks, `XMLHttpRequest` and resource timings are not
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

`TracedFetchOptions`, `TracedRequest`, `TraceContext`, `SpanOptions`, `SpanRecord`, `SpanSink`,
`FlushableSpanSink`, `SpanKind`, `SpanStatus`, `SpanAttributeValue`, `HttpSpanSinkOptions`, `MemorySpanSink`,
`MemorySpanSinkOptions` and `WireSpanBatch` are exported from `@sebesjoberg/logkit`. `OtlpHttpSpanSinkOptions`,
`OtlpTraceMappingOptions` and the request types (`OtlpTracesRequest`, `OtlpScopeSpans`, `OtlpSpan`) are exported
from `@sebesjoberg/logkit/otlp`.
