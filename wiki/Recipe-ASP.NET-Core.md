# Recipe: ASP.NET Core

Two minimal APIs, with no logkit on the server: the C# shown is all there is. Both were run on .NET 10 against
the real sinks.

- [Logs into `ILogger`, spans to the collector](#logs-into-ilogger-spans-to-the-collector): the browser's records
  join the application's own logging, and its spans go on to an OpenTelemetry collector.
- [Both through the collector](#both-through-the-collector): the browser posts logs and spans to one URL, in one
  body with `resourceLogs`, `resourceSpans` or both, and one route passes them on to the collector, for an
  application whose telemetry already goes there.

## Logs into `ILogger`, spans to the collector

```csharp
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddHttpClient();
var app = builder.Build();

var collector = app.Configuration["Otlp:Endpoint"] ?? "http://localhost:4318";
var bodyCap = new RequestSizeLimitAttribute(64 * 1024);
var levels = new Dictionary<string, LogLevel>
{
    ["debug"] = LogLevel.Debug, ["info"] = LogLevel.Information, ["warn"] = LogLevel.Warning, ["error"] = LogLevel.Error,
};

// Logs: what getHttpSink posts, checked and written to the application's own logger.
app.MapPost("/api/logs", async (HttpContext http, ILoggerFactory loggers) =>
{
    // Beacons sent when a page is left are text/plain, so the body is read as text whatever its type.
    using var reader = new StreamReader(http.Request.Body);
    BrowserBatch? batch;
    try
    {
        batch = JsonSerializer.Deserialize<BrowserBatch>(await reader.ReadToEndAsync(), JsonSerializerOptions.Web);
    }
    catch (JsonException)
    {
        return Results.BadRequest();
    }
    if (batch?.Records is not { Count: <= 100 } records)
        return Results.BadRequest();

    var logger = loggers.CreateLogger("Browser");
    var user = http.User.Identity?.Name ?? "anonymous";
    foreach (var record in records)
    {
        if (!levels.TryGetValue(record.Level ?? "", out var level) || record.Message is not { Length: <= 8000 } message)
            continue;
        // The browser's text is a value. The template is the server's own, so it stays constant.
        logger.Log(level, "Browser {ClientCategory}: {ClientMessage} {ClientProperties} {TraceId} {UserId}",
            string.Join('.', record.Category ?? []), message, record.Properties, record.TraceId, user);
    }
    return Results.NoContent();
}).WithMetadata(bodyCap);

// Spans: what getOtlpHttpSpanSink posts, passed on to the collector as it is.
app.MapPost("/otlp/v1/traces", async (HttpContext http, IHttpClientFactory clients) =>
{
    using var reader = new StreamReader(http.Request.Body);
    using var content = new StringContent(await reader.ReadToEndAsync(), Encoding.UTF8, "application/json");
    using var response = await clients.CreateClient().PostAsync($"{collector}/v1/traces", content, http.RequestAborted);
    return Results.StatusCode((int)response.StatusCode);
}).WithMetadata(bodyCap);

app.Run();

record BrowserBatch(List<BrowserRecord>? Records);

record BrowserRecord(string? Level, string[]? Category, string? Message, JsonElement? Properties, string? TraceId);
```

In the browser:

```ts
import { createTelemetry, getHttpSink } from "@sebesjoberg/logkit";
import { getOtlpHttpSpanSink } from "@sebesjoberg/logkit/otlp";

export const telemetry = createTelemetry({
  category: "app",
  sinks: [getHttpSink({ url: "/api/logs" })],
  spans: getOtlpHttpSpanSink({ url: "/otlp/v1/traces", resource: { "service.name": "shop-browser" } }),
});
export const { logger, fetch: tracedFetch } = telemetry;
```

A request made with `tracedFetch` that fails is then logged like this, here by the JSON console formatter, with
the trace id of the span that reached the collector:

```json
{
  "LogLevel": "Warning",
  "Category": "Browser",
  "Message": "Browser app.fetch: Request GET /api/orders returned 500 {\"method\":\"GET\",\"path\":\"/api/orders\",\"status\":500,\"durationMs\":47} 7d702a4a128d4f47a20a4a09dcb4b2a8 anonymous",
  "State": {
    "ClientCategory": "app.fetch",
    "ClientMessage": "Request GET /api/orders returned 500",
    "ClientProperties": "{\"method\":\"GET\",\"path\":\"/api/orders\",\"status\":500,\"durationMs\":47}",
    "TraceId": "7d702a4a128d4f47a20a4a09dcb4b2a8",
    "UserId": "anonymous",
    "{OriginalFormat}": "Browser {ClientCategory}: {ClientMessage} {ClientProperties} {TraceId} {UserId}"
  }
}
```

| Request                                    | Answer                                  |
| ------------------------------------------ | --------------------------------------- |
| A valid batch, as JSON or as `text/plain`  | 204                                     |
| Not JSON, not a batch, or over 100 records | 400                                     |
| A body over 64 KiB, on either route        | 413, while the upload is still arriving |

Kestrel answers the 413 itself and logs the exception it threw. A record with an unknown level, or a message over
8000 characters, is skipped.

### Why logs and spans go different ways

A log record is text and fields, which is what `ILogger` takes, so it joins whatever logging the application
already has. A span carries its own ids and its own start and end time, which `Activity` does not let you set
afterwards, so it is passed to the collector as the OTLP the browser already built.

## Both through the collector

When the application's own telemetry already goes to a collector, the browser can send its logs there too. The
browser builds OTLP for both kinds and posts them to one URL. The route sends `resourceLogs` to the collector's
`/v1/logs` and `resourceSpans` to its `/v1/traces`:

```csharp
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Mvc;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddHttpClient();
var app = builder.Build();

var collector = app.Configuration["Otlp:Endpoint"] ?? "http://localhost:4318";
var signals = new[] { (Key: "resourceLogs", Path: "v1/logs"), (Key: "resourceSpans", Path: "v1/traces") };

// Logs and spans at one URL: what getOtlpHttpSinks posts. A body may hold both; each part goes to its own path.
app.MapPost("/otlp", async (HttpContext http, IHttpClientFactory clients) =>
{
    // Beacons sent when a page is left are text/plain, so the body is read as text whatever its type.
    using var reader = new StreamReader(http.Request.Body);
    JsonObject? body;
    try
    {
        body = JsonNode.Parse(await reader.ReadToEndAsync()) as JsonObject;
    }
    catch (JsonException)
    {
        return Results.BadRequest();
    }

    var parts = new List<(string Path, JsonObject Payload)>();
    foreach (var (key, path) in signals)
    {
        if (body?[key] is JsonArray items) parts.Add((path, new JsonObject { [key] = items.DeepClone() }));
    }
    if (parts.Count == 0) return Results.BadRequest();

    var client = clients.CreateClient();
    foreach (var (path, payload) in parts)
    {
        using var content = new StringContent(payload.ToJsonString(), Encoding.UTF8, "application/json");
        using var response = await client.PostAsync($"{collector}/{path}", content, http.RequestAborted);
        if (!response.IsSuccessStatusCode) return Results.StatusCode((int)response.StatusCode);
    }
    return Results.NoContent();
}).WithMetadata(new RequestSizeLimitAttribute(64 * 1024));

app.Run();
```

In the browser:

```ts
import { createTelemetry } from "@sebesjoberg/logkit";
import { getOtlpHttpSinks } from "@sebesjoberg/logkit/otlp";

const resource = { "service.name": "shop-browser" };
const otlp = getOtlpHttpSinks({ url: "/otlp", resource });

export const telemetry = createTelemetry({ category: "app", sinks: [otlp.logs], spans: otlp.spans });
export const { logger, fetch: tracedFetch } = telemetry;
```

Records and spans leave in one batch, so a body may hold both `resourceLogs` and `resourceSpans`. The route
sends each part on to its own path.

| Request                                                  | Answer                                  |
| -------------------------------------------------------- | --------------------------------------- |
| `resourceLogs`, `resourceSpans` or both, as JSON or text | 204                                     |
| Not JSON, or neither of the two                          | 400                                     |
| A part the collector refuses                             | the collector's status                  |
| A body over 64 KiB                                       | 413, while the upload is still arriving |

The collector gets `application/json` whatever the browser sent, so a beacon's `text/plain` body arrives too.
Records and spans then reach the same backend, and a record that `tracedFetch` logs carries the trace id of its
request's span.

### What passing it on costs

The server vouches for nothing in what it passes on. The route splits the body but does not check what is in it,
so the service name and every attribute of a record or span are what the browser sent. If that matters, let the
collector's `resource` processor set `service.name` for those pipelines, or its `attributes` processor add what
the server knows. The spans route of the first example has the same price.

## What this deliberately leaves out

- Authentication and rate limiting. Add `.RequireAuthorization()` and `.RequireRateLimiting(...)` to every
  route once those are registered, and the CSRF protection the rest of your API has. `UserId` in the first
  example is then the signed-in user.
- In the first example, the careful validation that `parseLogBatch` does in TypeScript. Nested values are not
  cut and keys are not cleaned: `ClientProperties` is the browser's JSON as text, bounded only by the 64 KiB body
  cap. Do not index or build metric labels on it.
- In the first example, the batch's `context`, `dropped` and the span id. Add them to the two records and to the
  template if you want them. The wire format is in [[Backend Endpoint]].
