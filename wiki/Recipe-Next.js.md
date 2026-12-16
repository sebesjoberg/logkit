# Recipe: Next.js

A [Next.js](https://nextjs.org/) App Router route handler that receives the batches `getHttpSink` posts to
`/api/logs`, validates them with `parseLogBatch` and writes each record to the server's own logger. The rules it
follows are in [[Backend Endpoint]]. It was run on Next.js 16.5.2 with `next build` and `next start`, and logkit
0.2.0.

```sh
npm install @sebesjoberg/logkit
```

A route handler has no body size limit: `request.text()` and `request.json()` read whatever is sent. The handler
below reads the stream itself and stops at the cap.

`app/api/logs/route.ts`:

```ts
import { createLogger, getConsoleSink } from "@sebesjoberg/logkit";
import { parseLogBatch } from "@sebesjoberg/logkit/server";

interface Session {
  tenant: string;
  userId: string;
}

// Replace with your own session lookup: cookies() from next/headers, or your auth library.
// Returning undefined answers 401.
async function readSession(_request: Request): Promise<Session | undefined> {
  return { tenant: "demo", userId: "demo-user" };
}

const maxBodyBytes = 256 * 1024;

// Reads the body as text and stops at the cap. Returns undefined for a larger body.
async function readText(request: Request, maxBytes: number): Promise<string | undefined> {
  if (Number(request.headers.get("content-length")) > maxBytes) return undefined;
  if (request.body === null) return "";

  // A chunked body has no Content-Length, so the bytes are counted as they arrive.
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      // Not awaited: on the edge runtime it does not settle while the client is still sending.
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

const logger = createLogger({ category: "server", sinks: [getConsoleSink()] });
const browserLog = logger.child("browser");

export async function POST(request: Request): Promise<Response> {
  // Authentication first, then your rate limiter, so that nothing is read for a caller you do not know.
  const session = await readSession(request);
  if (session === undefined) return new Response(null, { status: 401 });

  // Beacons sent when a page is left are text/plain, so the content type is not checked.
  const body = await readText(request, maxBodyBytes);
  if (body === undefined) return new Response(null, { status: 413 });

  const result = parseLogBatch(body, { maxRecords: 50 });
  if (!result.ok) return Response.json(result.error, { status: 400 });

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
  return new Response(null, { status: 204 });
}
```

| Request                                              | Answer                       |
| ---------------------------------------------------- | ---------------------------- |
| A valid batch, with any content type or none         | 204                          |
| A body over 256 KB, with or without `Content-Length` | 413                          |
| Not JSON, or not a batch                             | 400 with `{ code, message }` |
| No session                                           | 401, before the body is read |

The sink keeps a request under 60 KB, so the cap leaves room and still stops a large upload. Each record is
written as `Browser app.orders: Order 1042 is 17 minutes late` with the fields above as properties.

The route checks no CSRF token. Add the protection the rest of your API has. If that is a token in a header,
pass it with the sink's `headers` option: the sink then leaves a page with a keepalive `fetch` instead of a
beacon, so the header is sent then too.

## The cap, measured

A client that sent a chunked body of 64 KB every 10 ms without stopping got these answers:

| Route                                          | Answer                        |
| ---------------------------------------------- | ----------------------------- |
| The handler above                              | 413 after 320 KB were sent    |
| A handler that only calls `request.text()`     | 200 after all 64 MB were sent |
| The handler above, with `proxy.ts` matching it | 413 after all 64 MB were sent |
| The handler above, with `runtime = "edge"`     | 413 after all 64 MB were sent |

When `proxy.ts` runs for a request, Next.js buffers the body before the handler sees it, up to
`proxyClientMaxBodySize` (10 MB by default), so the handler's cap no longer stops the upload. Leave `/api/logs`
out of the proxy's `matcher`, or cap the body in the reverse proxy in front of Next.js.

## On the edge runtime

Next.js 16.5.2 marks `export const runtime = "edge"` as deprecated and warns at build time. With it added, the
handler above built and gave the same status codes, and `@sebesjoberg/logkit` and `@sebesjoberg/logkit/server`
needed no change. Two things differ:

- The body is buffered as it is behind `proxy.ts`: the handler stops reading at the cap, but the 413 reaches
  the client only after the upload ends. The limit that stops a large upload has to be in front of Next.js.
- `await reader.cancel()` did not return while the client was still sending, and the request hung. That is why
  the handler does not await it.

This was measured on `next start`. A hosting platform's edge runtime was not tested.

## Try it

After `next build` and `next start`, on port 3000:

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

The first request is logged with `Tenant: 'demo'` from the session, and the `Tenant` the browser sent inside
`ClientProperties: { OrderId: 1042, MinutesLate: 17, Tenant: 'other' }`.

## What this does not do

- Authenticate. `readSession` is a stand-in that accepts everyone: replace it with your own session lookup. A
  lookup with `(await cookies()).get("session")` answered 401 without the cookie, also for a body over the cap.
- Rate-limit. Put your limiter between the session check and `readText`, and answer 429: the sink retries that.
- Forward to a log store. It writes to the server's logger; to send OTLP to a collector, see `batchToOtlpLogs` in
  [[Backend Endpoint]].
- Trust the browser. `Tenant` and `UserId` come from the session, and everything the browser sent stays under
  the `Client` names, where it cannot replace them. Do not index or build metric labels on those.
