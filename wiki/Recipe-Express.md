# Recipe: Express

An endpoint for [Express](https://expressjs.com/) 5 that receives the batches `getHttpSink` posts to
`/api/logs`, validates them with `parseLogBatch` and writes each record to the server's own logger. The rules it
follows are in [[Backend Endpoint]].

```sh
npm install express @sebesjoberg/logkit
npm install --save-dev @types/express
```

```ts
import express from "express";
import type { ErrorRequestHandler, Request, RequestHandler } from "express";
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

const requireSession: RequestHandler = (request, response, next) => {
  const session = readSession(request);
  if (session === undefined) {
    response.status(401).end();
    return;
  }
  response.locals.session = session;
  next();
};

const receiveLogs: RequestHandler<object, unknown, unknown, object, { session: Session }> = (request, response) => {
  const result = parseLogBatch(request.body, { maxRecords: 50 });
  if (!result.ok) {
    response.status(400).json(result.error);
    return;
  }
  response.status(204).end();

  const { session } = response.locals;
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
};

const bodyTooLarge: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (typeof error === "object" && error !== null && "status" in error && error.status === 413) {
    response.status(413).end();
    return;
  }
  next(error);
};

const app = express();

app.post(
  "/api/logs",
  // Authentication first, then your rate limiter, so that nothing is read for a caller you do not know.
  requireSession,
  // Beacons sent when a page is left are text/plain. Both types are read as text and parsed by parseLogBatch.
  express.text({ type: ["application/json", "text/plain"], limit: "256kb" }),
  receiveLogs,
  bodyTooLarge,
);

app.listen(Number(process.env.PORT ?? 3000));
```

| Request                           | Answer                       |
| --------------------------------- | ---------------------------- |
| A valid batch, as JSON or as text | 204                          |
| A body over 256 KB                | 413                          |
| Not JSON, or not a batch          | 400 with `{ code, message }` |
| No session                        | 401, before the body is read |

The sink keeps a request under 60 KB, so the cap leaves room and still stops a large upload. A record is logged
as:

```text
12:42:02.173 WARN  [server.browser] Browser app.orders: Order 1042 is 17 minutes late {
  ClientCategory: 'app.orders',
  ClientMessage: 'Order 1042 is 17 minutes late',
  ClientTemplate: 'Order {OrderId} is {MinutesLate} minutes late',
  ClientTimestamp: 1765872000000,
  ClientProperties: { OrderId: 1042, MinutesLate: 17 },
  ClientContext: { release: '1.4.0' },
  TraceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  Tenant: 'demo',
  UserId: 'demo-user'
}
```

## What this does not do

- Authenticate. `readSession` is a stand-in that accepts everyone: replace it with your own session lookup, and
  add the CSRF protection the rest of your API has.
- Rate-limit. Put your limiter between the session check and the body parser, and answer 429: the sink
  retries that.
- Forward to a log store. It writes to the server's logger; to send OTLP to a collector, see `batchToOtlpLogs` in
  [[Backend Endpoint]].
- Trust the browser. `Tenant` and `UserId` come from the session, and everything the browser sent stays under
  the `Client` names, where it cannot replace them. Do not index or build metric labels on those.
