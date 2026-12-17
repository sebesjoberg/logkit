# Backend endpoint

`getHttpSink` posts this JSON:

```json
{
  "context": { "release": "1.4.0" },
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

`timestamp` is milliseconds since the Unix epoch on the sender's clock, `level` is `debug`, `info`, `warn` or
`error`, and `dropped` counts records the sender discarded since the previous batch.

## Rules for the endpoint

Everything in a batch comes from a browser you do not control.

1. Authenticate the request like the rest of your API, with the same CSRF protection, and rate-limit it.
2. Cap the body size before reading it. The sink stays under 60 KB per request.
3. Accept `text/plain` as well as `application/json` and parse both as JSON: beacons sent on page unload are
   `text/plain`.
4. Validate with `parseLogBatch` and answer 400 on failure. The sink retries 408 and 429 and no other 4xx
   answer. One invalid record does not fail the batch: it is left out and counted.
5. Take user, tenant and receive time from the session, never from the body, and keep client fields apart from
   them.
6. Do not use client fields as metric labels or index keys, except `level`.
7. Answer 204, then forward to your log store.

## The relay handler

`createRelayHandler` is an endpoint that follows these rules for you. It takes a web `Request` and returns a
`Response`, and it accepts both log batches and the span batches described under [Spans](#spans), at one URL. A
body may also hold both, `records` and `spans` side by side, as `getHttpSinks` posts them; see [Spans](#spans).

```ts
import { createRelayHandler } from "@sebesjoberg/logkit/server";

export const relay = createRelayHandler({
  otlpEndpoint: process.env.OTLP_ENDPOINT ?? "http://localhost:4318",
  resource: { "service.name": "shop-browser" },
  identify: async (request) => {
    const session = await readSession(request);
    return session && { "user.id": session.userId, tenant: session.tenant };
  },
  onError: (error) => console.error("Could not forward browser telemetry", error),
});
```

`readSession` is your own. `identify` must return a plain object of attributes to let a request in: anything else
that is not a `Response` refuses it with 401, which is what `session && { ... }` does for a caller without a
session. An open endpoint says so with `identify: () => ({})`. Mounting `relay` is one line; see the recipes for
[[Next.js|Recipe Next.js]], [[TanStack Start|Recipe TanStack Start]], [[Hono|Recipe Hono]],
[[Express|Recipe Express]] and [[Fastify|Recipe Fastify]].

| Request                                                | Answer                                           |
| ------------------------------------------------------ | ------------------------------------------------ |
| A valid batch, as `application/json` or `text/plain`   | 204                                              |
| Not `POST`                                             | 405                                              |
| Another content type, or none                          | 415                                              |
| `identify` returns nothing, `null` or `false`          | 401, before the body is read                     |
| `identify` returns a `Response`                        | that response, such as a 429 from a rate limiter |
| A body over `maxBodyBytes`, with or without its length | 413, while the upload is still arriving          |
| Not JSON, not a batch, or too many records             | 400 with `{ code, message }`                     |

| Option         | Default  | Meaning                                                                                 |
| -------------- | -------- | --------------------------------------------------------------------------------------- |
| `identify`     | required | `(request) =>` the attributes the server vouches for. Return `{}` for an open endpoint. |
| `otlpEndpoint` | none     | The collector's base URL. `/v1/logs` or `/v1/traces` is added.                          |
| `resource`     | required | With `otlpEndpoint`: resource attributes, such as `service.name`. Set on `logs` too.    |
| `headers`      | none     | `() =>` headers for the collector, such as its credentials. May be async.               |
| `timeoutMs`    | 10000    | How long the collector gets to answer.                                                  |
| `fetch`        | global   | Replaces `fetch` for the request to the collector.                                      |
| `onLogs`       | none     | `(batch, info) =>` receives a validated log batch instead of the collector.             |
| `onSpans`      | none     | `(batch, info) =>` receives a validated span batch instead of the collector.            |
| `logs`         | none     | A sink that gets the browser's records instead of the collector; spans still go there.  |
| `limits`       | defaults | `{ logs, spans }`: the limits of `parseLogBatch` and `parseSpanBatch`, below.           |
| `maxBodyBytes` | 65536    | Largest body. The sinks stay under 60000.                                               |
| `onError`      | none     | `(error, request) =>` called when a delivery fails or `identify` throws.                |
| `waitUntil`    | none     | `(promise) =>` keeps a serverless invocation alive until the delivery is done.          |

What it guarantees without configuration:

- Identity comes from `identify` alone. Its attributes are set on every record and span, and a field of the same
  name in the batch does not replace them: record properties arrive as `client.<name>`, and a span attribute
  with a stamped name is left out.
- The resource is yours. Nothing in a batch can set a resource attribute. With `logs`, the identity and the
  resource are set on each record after the browser's properties, so they win over a property of the same name.
- The browser's text is never used as a template.

**What is counted.** When the browser reports records it had to drop, or the relay leaves invalid ones out, the
counts are forwarded as one `warn` record in the category `logkit.relay`: "Browser dropped 3 logs and the relay
rejected 1", with `dropped`, `rejected` and `kind` as attributes.

**When the collector is slow or down.** The relay answers 204 as soon as the batch is valid and forwards
afterwards, so a page never waits for the collector. If the collector cannot be reached, answers with an error
or takes longer than `timeoutMs`, the batch is lost and `onError` is called; nothing is retried, because the
browser has already been told the batch arrived. Pass `onError`: without it a failing collector is silent.

**On a serverless platform** an invocation may be stopped once it has answered, which would cut the forward
short. `waitUntil` receives the promise of the delivery, which never rejects: pass `after` from `next/server`, or
`waitUntil` from `@vercel/functions`. On Cloudflare Workers the function lives on the execution context of each
request, so pass that as the handler's second argument instead: `relay(request, ctx)`. Where there is neither,
collect the promise and await it before returning:

```ts
export async function handle(request: Request): Promise<Response> {
  const deliveries: Promise<unknown>[] = [];
  const response = await relay(request, { waitUntil: (delivery: Promise<unknown>) => deliveries.push(delivery) });
  await Promise.all(deliveries);
  return response;
}
```

**Into your own logger or store instead.** Leave `otlpEndpoint` out and take the batches yourself. `info` holds
the `attributes` from `identify`, the number of `rejected` records and the `request`:

```ts
import { createLogger, getConsoleSink } from "@sebesjoberg/logkit";
import { createRelayHandler } from "@sebesjoberg/logkit/server";

const browserLog = createLogger({ category: "browser", sinks: [getConsoleSink()] });

export const relayToLogger = createRelayHandler({
  identify: () => ({}),
  onLogs: (batch, info) => {
    for (const record of batch.records) {
      // The browser's text is a property. The template is the server's own, so it stays constant.
      browserLog[record.level]("Browser {ClientCategory}: {ClientMessage}", {
        ClientCategory: record.category.join("."),
        ClientMessage: record.message,
        ClientProperties: record.properties,
        TraceId: record.traceId,
        ...info.attributes,
      });
    }
  },
});
```

A span batch sent to this handler is answered 400, because it has no `onSpans` and no collector, and so is a
body that holds spans next to its records: nothing of it is delivered. With `otlpEndpoint` and one callback, the
callback takes its kind and the collector the other.

**To stdout, where a scraper collects them.** In an application whose logs are collected from stdout, give
`logs` a sink. The browser's records are written to it, and only the spans go to the collector:

```ts
import { getConsoleSink, jsonLines } from "@sebesjoberg/logkit";
import { createRelayHandler } from "@sebesjoberg/logkit/server";

export const relay = createRelayHandler({
  logs: getConsoleSink({ formatter: jsonLines() }),
  otlpEndpoint: "http://collector:4318", // the browser's spans
  resource: { "service.name": "shop-browser" },
  identify: async (request) => {
    const session = await readSession(request);
    return session && { "user.id": session.userId, tenant: session.tenant };
  },
});
```

Each record is written with the attributes from `identify` and the `resource` first, and then the batch context
and its own properties. Coming first, the server's attributes are never what `jsonLines()` cuts when a record has
more than 50 entries. A browser that sends `service.name: "shop-web"` or `tenant: "other"` as a property gets the
relay's values in the line; its own are not kept, under `client.` or otherwise, because a line is flat. The counts of dropped and rejected records and spans go to the sink as the same `logkit.relay` record. A
body with only spans writes nothing, and one with only records posts nothing.

Use `jsonLines()` here. The relay has already removed the control characters from the browser's text, but it
keeps the line feed, because a stack trace runs over lines: `jsonLines()` escapes it, so a record stays on its own
line, while the default layout and `pretty()` would let a message start a line that looks like another record.
`logs` takes any `Sink`, so a file or a Seq sink of your own fits too. When `onLogs` is given as well, `onLogs`
gets the records. Without `otlpEndpoint`, `resource` is optional and spans need `onSpans`. How to collect the
lines, and why not to push the same records as OTLP as well, is on [[Push or Scrape]].

**In Node's own `http`, Express and Fastify,** wrap the handler with `toNodeHandler` from
`@sebesjoberg/logkit/node`. It passes the body on as an unread stream, so mount it before any body parser: behind
one, a request whose body has already been read is answered 500 at once, with the reason in the answer and on the
console. It reads the body only as fast as the handler does. After a request it refused, it takes at most 64 KiB
more off the wire and closes the connection a second later if the upload is still going. It answers 400 or 405
to a request it cannot represent, and never leaves one unanswered.

## The building blocks

The handler is made of exported functions. Use them when you need a different flow.

```ts
import type { IncomingMessage, ServerResponse } from "node:http";
import { batchToOtlpLogs, parseLogBatch } from "@sebesjoberg/logkit/server";

export async function handleLogs(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const session = await authenticate(request);
  const body = await readBody(request, 256 * 1024);
  if (body === undefined) return send(response, 413);

  const result = parseLogBatch(body, { maxRecords: 50 });
  if (!result.ok) return send(response, 400, result.error);
  send(response, 204);
  if (result.rejected > 0) countInvalidRecords(result.rejected);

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

`authenticate`, `readBody`, `send`, `countInvalidRecords` and `collectorUrl` are your own. A complete relay is in
[logkit-demo](https://github.com/sebesjoberg/logkit-demo/blob/main/relay/server.ts).

`parseLogBatch(body, limits?)` takes text or parsed JSON and returns `{ ok: true, batch, rejected }` or
`{ ok: false, error }` with `error.code` `invalid_json`, `invalid_batch`, `too_many_records` or `invalid_record`,
an `error.message` and, for `invalid_record`, the record's `error.index`. Unknown fields are discarded, strings
are cut, nesting is capped and the keys `__proto__`, `constructor` and `prototype` are removed.

Control characters are removed from every string, before it is cut: U+0000 to U+001F, U+007F and U+0080 to
U+009F. So a browser cannot send a terminal escape sequence or overwrite a line with a carriage return. Only the
characters go: the printable rest of an escape sequence, such as `[31m`, stays. Property keys and category
segments keep none of them, and a key or segment with nothing left is dropped. The message, the template and
string values keep tab and line feed, so a stack trace keeps its lines. A backend that writes one record per line
should therefore still encode the text, for example as JSON, or a line feed can start a forged line.

A record that is not valid (a wrong type, an unknown level, a level outside `allowedLevels`) is left out of
`batch.records` and counted in `rejected`; the rest of the batch is kept. `rejected` is separate from
`batch.dropped`, which the sender reports. With `invalidRecords: "reject"` the first invalid record fails the
whole batch with `invalid_record` instead. A body that is not a batch at all, or has too many records, always
fails.

| Limit              | Default  | Meaning                                                            |
| ------------------ | -------- | ------------------------------------------------------------------ |
| `maxRecords`       | 100      | More records than this rejects the batch.                          |
| `maxStringLength`  | 8000     | Longer strings are cut.                                            |
| `maxDepth`         | 6        | Deeper values become `"[Truncated]"`.                              |
| `maxEntries`       | 50       | Keys per object and items per array.                               |
| `maxCategoryDepth` | 10       | Category segments kept.                                            |
| `allowedLevels`    | all      | A record with another level is invalid.                            |
| `invalidRecords`   | `"drop"` | `"drop"` leaves an invalid record out; `"reject"` fails the batch. |

`batchToOtlpLogs(batch, { resource, attributes?, clientPrefix? })` puts the properties and the batch context
under `clientPrefix` (default `"client."`) and sets `attributes` last, so the browser cannot replace what the
server knows. `toOtlpLogs` is exported here as well; see [[Sinks]].

## Spans

`getHttpSpanSink` posts the spans of [[Tracing]] to a second URL, in a batch of the same form:

```json
{
  "context": { "release": "1.4.0" },
  "dropped": 0,
  "spans": [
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
  ]
}
```

`getHttpSinks` posts records and spans to one URL in one body, `{ context, dropped, records, spans }`, and leaves
out an array that is empty. Its `dropped` counts the records and spans it discarded, together.

A body may hold `records` and `spans` together, which `createRelayHandler` reads as a log batch and a span batch
sharing `context`. It answers 400, and delivers nothing, when either part is invalid or has nowhere to go. The
body's one `dropped` is counted with the records; the spans get 0. Each part is delivered even when the other
fails, and `onError` gets the first failure. A body with neither array is read as a log batch, as before. An
endpoint of your own that takes what `getHttpSinks` posts must read both arrays, and must not take a body without
`records` for a log batch.

The rules for the endpoint above apply unchanged. Validate with `parseSpanBatch` and forward with
`batchToOtlpTraces` to the collector's `/v1/traces`:

```ts
import type { IncomingMessage, ServerResponse } from "node:http";
import { batchToOtlpTraces, parseSpanBatch } from "@sebesjoberg/logkit/server";

export async function handleSpans(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const session = await authenticate(request);
  const body = await readBody(request, 256 * 1024);
  if (body === undefined) return send(response, 413);

  const result = parseSpanBatch(body, { maxRecords: 50 });
  if (!result.ok) return send(response, 400, result.error);
  send(response, 204);
  if (result.rejected > 0) countInvalidRecords(result.rejected);
  if (result.batch.spans.length === 0) return;

  await fetch(`${collectorUrl}/v1/traces`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      batchToOtlpTraces(result.batch, {
        resource: { "service.name": "shop-web" },
        attributes: { tenant: session.tenant, "user.id": session.userId },
      }),
    ),
  });
}
```

Use a `service.name` for the browser that differs from the backend's, so the trace shows two services. The
route that receives spans should not itself be traced by the page: `getHttpSpanSink` uses the plain `fetch`.

`parseSpanBatch(body, limits?)` returns `{ ok: true, batch, rejected }` or `{ ok: false, error }` with the error
codes of `parseLogBatch`; `too_many_records` and `invalid_record` count spans. A span is valid when:

- `traceId` is 32 and `spanId` 16 lowercase hex characters, and neither is all zeros;
- `parentSpanId` is absent, or a valid span id other than the span's own;
- `name` is a string with visible text in it, `kind` is `client` or `internal`, and `status` is `unset`, `ok`
  or `error`;
- `startTime` and `endTime` are finite numbers that are not negative, the end is not before the start, the
  span is no longer than `maxDurationMs`, and it lies within `maxAgeMs` of the server's clock;
- `attributes` is absent or an object.

An invalid span is left out and counted in `rejected`, or fails the batch with `invalidRecords: "reject"`.
In a valid span, unknown fields are discarded, strings are cut, and an attribute is kept only when its value is
a string, a finite number or a boolean and its key is not empty, `__proto__`, `constructor` or `prototype`.
Control characters are removed as in `parseLogBatch`: string attribute values keep tab and line feed, and the
name and attribute keys keep neither.

| Limit             | Default  | Meaning                                                                    |
| ----------------- | -------- | -------------------------------------------------------------------------- |
| `maxRecords`      | 100      | More spans than this rejects the batch.                                    |
| `maxStringLength` | 8000     | Longer names, attribute keys and string values are cut.                    |
| `maxAttributes`   | 50       | Attributes kept per span.                                                  |
| `maxDurationMs`   | 3600000  | A longer span is invalid.                                                  |
| `maxAgeMs`        | 86400000 | A span that started longer ago, or ends further in the future, is invalid. |
| `maxDepth`        | 6        | Deeper values in `context` become `"[Truncated]"`.                         |
| `maxEntries`      | 50       | Keys per object and items per array in `context`.                          |
| `invalidRecords`  | `"drop"` | `"drop"` leaves an invalid span out; `"reject"` fails the batch.           |

`batchToOtlpTraces(batch, { resource, attributes?, clientPrefix? })` builds the OTLP request:

- The resource is `resource` and nothing else. Nothing in the batch can set or replace a resource attribute.
- `attributes` are set on every span last, so they replace a span attribute of the same name.
- The strings, numbers and booleans of the batch context are added under `clientPrefix` (default `"client."`).
- Span attributes keep their names, because a trace backend reads `http.request.method` and the others by
  name. A span attribute or context field whose name is a key of `resource` or of `attributes` is left out, so
  nothing the server stamps appears anywhere with a value the browser chose. Every other span attribute comes
  from the browser: do not treat it as something the server vouches for.
- Ids and times are passed on as validated. The server does not correct the browser's clock.

`toOtlpTraces` is exported here as well.

## Types

`WireBatch`, `WireRecord`, `JsonValue`, `JsonObject` and `LogLevel` are exported from `@sebesjoberg/logkit` and
from `@sebesjoberg/logkit/server`. `ParseLimits`, `ParseResult`, `ParseError`, `ParseErrorCode`,
`RelayOtlpOptions`, `RelayHandlerOptions`, `RelayHandler`, `RelayIdentity`, `RelayBatchInfo` and the OTLP types are
exported from `@sebesjoberg/logkit/server`. For spans,
`WireSpanBatch`, `SpanRecord`, `SpanKind`, `SpanStatus` and `SpanAttributeValue` are exported from both entry
points, and `SpanParseLimits` and `SpanParseResult` from `@sebesjoberg/logkit/server`.
