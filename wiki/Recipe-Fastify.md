# Recipe: Fastify

An endpoint for [Fastify](https://fastify.dev/) 5 that receives the batches `getHttpSink` posts to `/api/logs`,
validates them with `parseLogBatch` and writes each record to the server's own logger. The rules it follows are
in [[Backend Endpoint]]. It was run on Fastify 5.12.10 with logkit 0.2.0.

```sh
npm install fastify @sebesjoberg/logkit
```

```ts
import Fastify from "fastify";
import type { FastifyRequest } from "fastify";
import { createLogger, getConsoleSink } from "@sebesjoberg/logkit";
import { parseLogBatch } from "@sebesjoberg/logkit/server";

interface Session {
  tenant: string;
  userId: string;
}

declare module "fastify" {
  interface FastifyRequest {
    session: Session | undefined;
  }
}

// Replace with your own session lookup (cookie, bearer token). Returning undefined answers 401.
function readSession(_request: FastifyRequest): Session | undefined {
  return { tenant: "demo", userId: "demo-user" };
}

const logger = createLogger({ category: "server", sinks: [getConsoleSink()] });
const browserLog = logger.child("browser");

const app = Fastify();
app.decorateRequest("session", undefined);

// A plugin of its own, so that the body parser below applies to this route and to no other.
app.register(async (scope) => {
  // The body arrives as text and parseLogBatch parses it, so that bad JSON is answered like a bad batch.
  // Beacons sent when a page is left are text/plain, which Fastify already reads as text.
  scope.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    done(null, body);
  });

  // onRequest runs before the body is read. Authentication first, then your rate limiter.
  scope.addHook("onRequest", async (request, reply) => {
    request.session = readSession(request);
    if (request.session === undefined) return reply.code(401).send();
  });

  scope.post("/api/logs", { bodyLimit: 256 * 1024 }, async (request, reply) => {
    const { session } = request;
    if (session === undefined) return reply.code(401).send();

    const result = parseLogBatch(request.body, { maxRecords: 50 });
    if (!result.ok) return reply.code(400).send(result.error);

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
    if (dropped > 0)
      browserLog.warn("Browser discarded {Dropped} records", { Dropped: dropped, UserId: session.userId });
    return reply.code(204).send();
  });
});

await app.listen({ port: Number(process.env.PORT ?? 3000) });
```

| Request                                              | Answer                       |
| ---------------------------------------------------- | ---------------------------- |
| A valid batch, as `application/json` or `text/plain` | 204                          |
| A body over 256 KB, with or without `Content-Length` | 413 with Fastify's own error |
| Not JSON, or not a batch                             | 400 with `{ code, message }` |
| Another content type, or none                        | 415 with Fastify's own error |
| No session                                           | 401, before the body is read |

Fastify's default limit is 1 MiB; `bodyLimit` on the route lowers it for this route only. The sink keeps a
request under 60 KB, so the cap leaves room and still stops a large upload. Outside the plugin, other routes keep
Fastify's JSON parser.

The route checks no CSRF token. Add the protection the rest of your API has. If that is a token in a header,
pass it with the sink's `headers` option: the sink then leaves a page with a keepalive `fetch` instead of a
beacon, so the header is sent then too.

## Try it

With the server on port 3000:

```sh
# 204
curl -i -X POST http://localhost:3000/api/logs -H "Content-Type: application/json" \
  -d '{"context":{"release":"1.4.0"},"dropped":0,"records":[{"timestamp":1765872000000,"level":"warn","category":["app","orders"],"template":"Order {OrderId} is {MinutesLate} minutes late","message":"Order 1042 is 17 minutes late","properties":{"OrderId":1042,"MinutesLate":17,"Tenant":"other"}}]}'

# 204, as a beacon sends it
curl -i -X POST http://localhost:3000/api/logs -H "Content-Type: text/plain;charset=UTF-8" -d '{"records":[]}'

# 400 {"code":"invalid_json","message":"body is not valid JSON"}
curl -i -X POST http://localhost:3000/api/logs -H "Content-Type: application/json" -d '{"records":'

# 400 {"code":"invalid_batch","message":"records is not an array"}
curl -i -X POST http://localhost:3000/api/logs -H "Content-Type: application/json" -d '{"records":"none"}'

# 413, with Content-Length and then chunked
node -e "process.stdout.write('x'.repeat(300000))" > big.txt
curl -i -X POST http://localhost:3000/api/logs -H "Content-Type: application/json" --data-binary @big.txt
curl -i -X POST http://localhost:3000/api/logs -H "Content-Type: application/json" \
  -H "Transfer-Encoding: chunked" --data-binary @big.txt
```

The first request is logged as below. The `Tenant` the browser sent stays inside `ClientProperties`:

```text
13:31:59.595 WARN  [server.browser] Browser app.orders: Order 1042 is 17 minutes late {
  ClientCategory: 'app.orders',
  ClientMessage: 'Order 1042 is 17 minutes late',
  ClientTemplate: 'Order {OrderId} is {MinutesLate} minutes late',
  ClientTimestamp: 1765872000000,
  ClientProperties: { OrderId: 1042, MinutesLate: 17, Tenant: 'other' },
  ClientContext: { release: '1.4.0' },
  TraceId: undefined,
  Tenant: 'demo',
  UserId: 'demo-user'
}
```

## What this does not do

- Authenticate. `readSession` is a stand-in that accepts everyone: replace it with your own session lookup.
- Rate-limit. Add your limiter as an `onRequest` hook after the session check, and answer 429: the sink
  retries that.
- Forward to a log store. It writes to the server's logger; to send OTLP to a collector, see `batchToOtlpLogs` in
  [[Backend Endpoint]].
- Trust the browser. `Tenant` and `UserId` come from the session, and everything the browser sent stays under
  the `Client` names, where it cannot replace them. Do not index or build metric labels on those.
