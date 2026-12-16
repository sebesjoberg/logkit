# Recipe: ASP.NET Core

A minimal API endpoint that receives the batches `getHttpSink` posts to `/api/logs` and writes each record to
`ILogger`. There is no logkit on the server: the wire format is two records, and the checks mirror the defaults
of `parseLogBatch`. The format and the rules are in [[Backend Endpoint]]. Verified with .NET 10.

```csharp
using System.Text.Json;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Mvc;

var builder = WebApplication.CreateBuilder(args);

// Register your authentication and authorization here.
builder.Services.AddRateLimiter(options =>
{
    // The sink retries a batch that is answered 429.
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.AddPolicy("logs", http => RateLimitPartition.GetFixedWindowLimiter(
        http.User.Identity?.Name ?? http.Connection.RemoteIpAddress?.ToString() ?? "unknown",
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 60, Window = TimeSpan.FromMinutes(1) }));
});

var app = builder.Build();

// app.UseAuthentication() and app.UseAuthorization() go here, before the rate limiter.
app.UseRateLimiter();

// Add .RequireAuthorization() once authentication is registered.
app.MapPost("/api/logs", BrowserLogs.ReceiveAsync)
    .WithMetadata(new RequestSizeLimitAttribute(BrowserLogs.MaxBodyBytes))
    .RequireRateLimiting("logs");

app.Run();

public record LogBatch(Dictionary<string, JsonElement>? Context, long Dropped, List<LogEntry>? Records);

public record LogEntry(
    double? Timestamp,
    string? Level,
    List<string>? Category,
    string? Template,
    string? Message,
    Dictionary<string, JsonElement>? Properties,
    string? TraceId);

public static class BrowserLogs
{
    public const int MaxBodyBytes = 256 * 1024;
    private const int MaxRecords = 100;
    private const int MaxStringLength = 8000;
    private const int MaxEntries = 50;
    private const int MaxCategoryDepth = 10;

    // Deeper JSON than the sink ever sends is rejected, not cut.
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { MaxDepth = 16 };

    private static readonly Dictionary<string, LogLevel> Levels = new()
    {
        ["debug"] = LogLevel.Debug,
        ["info"] = LogLevel.Information,
        ["warn"] = LogLevel.Warning,
        ["error"] = LogLevel.Error,
    };

    public static async Task<IResult> ReceiveAsync(HttpContext http, ILoggerFactory loggers)
    {
        LogBatch? batch;
        try
        {
            // Read without looking at the content type: beacons sent when a page is left are text/plain.
            batch = await JsonSerializer.DeserializeAsync<LogBatch>(http.Request.Body, Json, http.RequestAborted);
        }
        catch (BadHttpRequestException tooLarge)
        {
            return Results.StatusCode(tooLarge.StatusCode);
        }
        catch (JsonException)
        {
            return Results.BadRequest(new { code = "invalid_json" });
        }

        var records = batch?.Records;
        if (batch is null || records is null)
            return Results.BadRequest(new { code = "invalid_batch" });
        if (records.Count > MaxRecords)
            return Results.BadRequest(new { code = "too_many_records" });
        var invalid = records.FindIndex(entry => !IsValid(entry));
        if (invalid >= 0)
            return Results.BadRequest(new { code = "invalid_record", index = invalid });

        // Who sent it comes from the server's own session, never from the body.
        var tenant = http.User.FindFirst("tenant")?.Value ?? "unknown";
        var userId = http.User.Identity?.Name ?? "anonymous";
        var logger = loggers.CreateLogger("BrowserLogs");

        foreach (var entry in records)
        {
            var fields = new Dictionary<string, object?>
            {
                ["Tenant"] = tenant,
                ["UserId"] = userId,
                ["client.template"] = Clip(entry.Template ?? entry.Message),
                ["client.category"] = string.Join('.', entry.Category!.Take(MaxCategoryDepth).Select(Clip)),
                ["client.timestamp"] = entry.Timestamp,
            };
            if (IsHex(entry.TraceId, 32))
                fields["client.traceId"] = entry.TraceId;
            AddClientFields(fields, batch.Context);
            AddClientFields(fields, entry.Properties);

            // The browser's text is a value. The template is the server's own, because client text must never
            // be a format string.
            using (logger.BeginScope(fields))
                logger.Log(Levels[entry.Level!], "Browser log: {ClientMessage}", Clip(entry.Message));
        }

        if (batch.Dropped > 0)
            logger.LogWarning("Browser discarded {Dropped} records for {UserId}", batch.Dropped, userId);
        return Results.NoContent();
    }

    private static bool IsValid(LogEntry? entry) =>
        entry is { Timestamp: >= 0, Level: not null, Category: not null, Message: not null }
        && double.IsFinite(entry.Timestamp.Value)
        && Levels.ContainsKey(entry.Level)
        && entry.Category.TrueForAll(segment => segment is not null);

    private static void AddClientFields(Dictionary<string, object?> fields, Dictionary<string, JsonElement>? values)
    {
        foreach (var (key, value) in (values ?? []).Take(MaxEntries))
        {
            // The prefix keeps a client field from replacing one the server set.
            fields["client." + Clip(key)] = value.ValueKind switch
            {
                JsonValueKind.String => Clip(value.GetString()),
                JsonValueKind.Number => value.GetDouble(),
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                JsonValueKind.Null => null,
                _ => Clip(value.GetRawText()),
            };
        }
    }

    private static string? Clip(string? text) =>
        text is { Length: > MaxStringLength } ? text[..MaxStringLength] : text;

    private static bool IsHex(string? value, int length) =>
        value is not null && value.Length == length && value.All(char.IsAsciiHexDigitLower);
}
```

| Request                                           | Answer                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------- |
| A valid batch, as JSON or as text                 | 204                                                                       |
| A body over 256 KB                                | 413                                                                       |
| Not JSON, or a field of the wrong type            | 400 with `{ "code": "invalid_json" }`                                     |
| No `records`, more than 100, or an invalid record | 400 with the code `invalid_batch`, `too_many_records` or `invalid_record` |
| More than 60 requests a minute from one caller    | 429                                                                       |

The browser's message is the value of `{ClientMessage}` in the server's own template. Its template, category,
timestamp, properties and batch context are fields of a logging scope, all under `client.`, next to `Tenant` and
`UserId` from `HttpContext.User`. A provider that records scopes stores them with the record; for the console,
turn on `IncludeScopes`.

## What this does not do

- Authenticate. Register your authentication, add `.RequireAuthorization()` to the endpoint, and protect it
  against CSRF like the rest of your API. Until then every caller is `anonymous` and the tenant is `unknown`.
- Cut nested values the way `parseLogBatch` does. An object or array property is kept as JSON text of at most
  8000 characters, and JSON nested deeper than 16 levels is rejected.
- Keep the span id, or forward to a log store: it writes to the logging providers you have configured.
- Trust the browser. Do not index or build metric labels on the `client.` fields.
