# Recipe: Hono

An endpoint for [Hono](https://hono.dev/) 4 that receives the batches `getHttpSink` posts to `/api/logs`,
validates them with `parseLogBatch` and writes each record to the server's own logger. The rules it follows are
in [[Backend Endpoint]].

```sh
npm install hono @hono/node-server @sebesjoberg/logkit
```

```ts
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createLogger, getConsoleSink } from "@sebesjoberg/logkit";
import { parseLogBatch } from "@sebesjoberg/logkit/server";

interface Session {
  tenant: string;
  userId: string;
}

// Replace with your own session lookup (cookie, bearer token). Returning undefined answers 401.
function readSession(_request: Request): Session | undefined {
  return { tenant: "demo", userId: "demo-user" };
}

const logger = createLogger({ category: "server", sinks: [getConsoleSink()] });
const browserLog = logger.child("browser");

const app = new Hono<{ Variables: { session: Session } }>();

// Authentication first, then your rate limiter, so that nothing is read for a caller you do not know.
app.use("/api/logs", async (c, next) => {
  const session = readSession(c.req.raw);
  if (session === undefined) return c.body(null, 401);
  c.set("session", session);
  await next();
});

app.post("/api/logs", bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.body(null, 413) }), async (c) => {
  // text() ignores the content type: beacons sent when a page is left are text/plain.
  const result = parseLogBatch(await c.req.text(), { maxRecords: 50 });
  if (!result.ok) return c.json(result.error, 400);

  const session = c.get("session");
  const { context, dropped, records } = result.batch;
  for (const record of records) {
    // The browser's text is a property. The template is the server's own, so it stays constant.
    browserLog[record.level]("Browser {ClientCategory}: {ClientMessage}", {
      ClientCategory: record.category.join("."),
      ClientMessage: record.message,
      ClientTemplate: record.template,
      ClientTimestamp: record.timestamp,
      ClientProperties: record.properties,
      ClientContext: context,
      TraceId: record.traceId,
      Tenant: session.tenant,
      UserId: session.userId,
    });
  }
  if (dropped > 0) browserLog.warn("Browser discarded {Dropped} records", { Dropped: dropped, UserId: session.userId });
  return c.body(null, 204);
});

serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) });
```

`serve` is the Node adapter. On Bun, Deno or a worker, export `app` the way that runtime expects and leave the
rest as it is.

| Request                           | Answer                       |
| --------------------------------- | ---------------------------- |
| A valid batch, as JSON or as text | 204                          |
| A body over 256 KB                | 413                          |
| Not JSON, or not a batch          | 400 with `{ code, message }` |
| No session                        | 401, before the body is read |

The sink keeps a request under 60 KB, so the cap leaves room and still stops a large upload. Each record is
written as `Browser app.orders: Order 1042 is 17 minutes late` with the fields above as properties.

## What this does not do

- Authenticate. `readSession` is a stand-in that accepts everyone: replace it with your own session lookup, and
  add the CSRF protection the rest of your API has.
- Rate-limit. Put your limiter between the session check and the body limit, and answer 429: the sink
  retries that.
- Forward to a log store. It writes to the server's logger; to send OTLP to a collector, see `batchToOtlpLogs` in
  [[Backend Endpoint]].
- Trust the browser. `Tenant` and `UserId` come from the session, and everything the browser sent stays under
  the `Client` names, where it cannot replace them. Do not index or build metric labels on those.
