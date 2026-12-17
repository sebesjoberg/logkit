# Writing a sink

A sink is a function that takes a record. Pass one straight to `createLogger`:

```ts
import { createLogger, type Sink } from "@sebesjoberg/logkit";

const toastSink: Sink = (record) => showToast(record.message);

export const logger = createLogger({
  sinks: [{ sink: toastSink, minLevel: "error" }],
});
```

A sink may throw: the logger contains it and the other sinks still get the record. A record a sink logs while
it handles one is not handed back to that sink.

## A sink that writes text

A sink that writes lines of text, to a stream, a file or a socket, decides where they go and leaves what they look
like to a formatter. Take a `TextFormatter` as an option and default to one of the built-in ones, so the same
formatter works in your sink and in the console sink:

```ts
import { jsonLines, type Sink, type TextFormatter } from "@sebesjoberg/logkit";

export function getStderrSink(options: { formatter?: TextFormatter } = {}): Sink {
  const formatter = options.formatter ?? jsonLines();
  return (record) => process.stderr.write(`${formatter(record)}\n`);
}
```

The formatter returns the text of one record without a line break at its end; the sink adds it. `jsonLines()`
always returns one line; `pretty()` is for people and may return several, for a large properties object or an
error's stack, so a sink whose reader splits on line breaks should default to `jsonLines()`. Both are described in
[[Sinks]]. A formatter of your own is a function from a record to a string:

```ts
import type { TextFormatter } from "@sebesjoberg/logkit";

export const logfmtLike: TextFormatter = (record) =>
  `level=${record.level} category=${record.category.join(".")} msg=${JSON.stringify(record.message)}`;
```

A sink that speaks a protocol, such as OTLP or the HTTP sink's wire format, does not take a formatter: its format
is a contract with the receiver. Use `createBatchingSink` below for one.

## Lifecycle

If the sink holds records or resources, give the function a `flush` and a `dispose`. The root logger's `flush()`
and `dispose()` call the ones that are there. `flush` returns a promise and the logger awaits it; `dispose` is
synchronous, and the logger's `dispose()` awaits `flush` before it calls it. What `dispose` does with records
that are still held when it is called without a flush is the sink's choice: the one below discards them, and a
sink made with `createBatchingSink` sends them once without waiting.

```ts
import type { FlushableSink, LogRecord } from "@sebesjoberg/logkit";

const pending: LogRecord[] = [];

export const storeSink: FlushableSink = Object.assign((record: LogRecord) => void pending.push(record), {
  flush: async () => {
    await saveRecords(pending.splice(0));
  },
  dispose: () => {
    pending.length = 0;
  },
});
```

## A batched sink

`createBatchingSink` is what the HTTP and OTLP sinks are made with. You say how a record is mapped, how a batch
becomes a body and how a body is sent. It supplies the capped queue, batching by size and interval, retries with
backoff, and sending what is queued when a page is hidden.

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
| `serialize`      | `(items, dropped) => string`, one body. `dropped` counts records discarded since the previous one.   |
| `send`           | `(body) => Promise<"ok" \| "retry" \| "drop">`. A rejection counts as `"retry"`.                     |
| `sendOnPageHide` | `(body) => void`, fire-and-forget delivery when a page is hidden. Default: `send`.                   |
| batching options | `maxBatchSize`, `flushIntervalMs`, `maxQueueSize`, `maxPayloadBytes`, `maxAttempts`, `retry*DelayMs` |

`toWireRecord(record)` converts a record to plain JSON data, and `toJsonSafe(value)` does the same for one value:
an `Error` becomes `{ name, message, stack?, cause? }`, cycles become `"[Circular]"` and long strings are cut.
Both take the `limits` of the HTTP sink as a second argument; see [[Sinks]].

The sink that `createBatchingSink` returns has `flush()` and `dispose()`, as the built-in network sinks do.
`flush()` resolves when everything queued is delivered or, after the last try, discarded. `dispose()` does not
discard the queue: it hands each queued batch, and a batch waiting to be retried, to `sendOnPageHide` (or to
`send` when there is none) once, without waiting for the answer and without a retry, then stops the timers and
page listeners. Records written afterwards are discarded.

## Types

`Sink`, `FlushableSink`, `LogRecord`, `TextFormatter`, `BatchingSink`, `BatchingSinkConfig`, `BatchOptions`,
`SendOutcome`, `SerializeLimits`, `WireRecord`, `JsonValue` and `JsonObject` are exported from
`@sebesjoberg/logkit`.

## A sink for logkit itself

The built-in sinks are in [`src/sinks/`](https://github.com/sebesjoberg/logkit/tree/main/src/sinks) in the
repository, one file per sink or family of sinks, and they are a good place to start reading. A new built-in sink
goes there too, with its tests in `tests/sinks/`, and is exported from the entry point it belongs to. See _Where
things live_ in [CONTRIBUTING.md](https://github.com/sebesjoberg/logkit/blob/main/CONTRIBUTING.md#where-things-live)
for the rules, and open an issue before you write one. The built-in formatters are in
[`src/formatters/`](https://github.com/sebesjoberg/logkit/tree/main/src/formatters), with their tests in
`tests/formatters/`.
