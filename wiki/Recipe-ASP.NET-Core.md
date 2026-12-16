# Recipe: ASP.NET Core

A minimal API that takes the browser's log records into `ILogger`, and passes the browser's spans on to an
OpenTelemetry collector. There is no logkit on the server; this is all the C# there is. It was run on .NET 10
against the real sinks.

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
import { createLogger, createTracedFetch, getHttpSink } from "@sebesjoberg/logkit";
import { getOtlpHttpSpanSink } from "@sebesjoberg/logkit/otlp";

const spans = getOtlpHttpSpanSink({ url: "/otlp/v1/traces", resource: { "service.name": "shop-browser" } });

export const logger = createLogger({ category: "app", sinks: [getHttpSink({ url: "/api/logs" })] });
export const tracedFetch = createTracedFetch({ logger, spans });
```

A request made with `tracedFetch` that fails is then logged like this, here by the JSON console formatter, with
the trace id of the span that reached the collector:

```json
{
  "LogLevel": "Warning",
  "Category": "Browser",
  "Message": "Browser app: Request GET /api/orders returned 500 {\"method\":\"GET\",\"path\":\"/api/orders\",\"status\":500,\"durationMs\":47} 7d702a4a128d4f47a20a4a09dcb4b2a8 anonymous",
  "State": {
    "ClientCategory": "app",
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

## Why logs and spans go different ways

A log record is text and fields, which is what `ILogger` takes, so it joins whatever logging the application
already has. A span carries its own ids and its own start and end time, which `Activity` does not let you set
afterwards, so it is passed to the collector as the OTLP the browser already built.

The price of passing it on unchanged is that the server vouches for nothing in it: the service name and every
attribute of a span are what the browser sent. If that matters, let the collector's `resource` processor set
`service.name` for that pipeline. The same few lines at `/otlp/v1/logs`, with `getOtlpHttpSink` in the browser,
would pass logs on as well, with the same price.

## What this deliberately leaves out

- Authentication and rate limiting. Add `.RequireAuthorization()` and `.RequireRateLimiting(...)` to both
  routes once those are registered, and the CSRF protection the rest of your API has. `UserId` is then the
  signed-in user.
- The careful validation that `parseLogBatch` does in TypeScript. Nested values are not cut and keys are not
  cleaned: `ClientProperties` is the browser's JSON as text, bounded only by the 64 KiB body cap. Do not index or
  build metric labels on it.
- The batch's `context`, `dropped` and the span id. Add them to the two records and to the template if you want
  them. The wire format is in [[Backend Endpoint]].
