export { toOtlpLogs, toOtlpTraces } from "./otlp/mapping.js";
export type {
    OtlpAnyValue,
    OtlpAttributeValue,
    OtlpKeyValue,
    OtlpLogRecord,
    OtlpLogsRequest,
    OtlpMappingOptions,
    OtlpScopeLogs,
    OtlpScopeSpans,
    OtlpSpan,
    OtlpTraceMappingOptions,
    OtlpTracesRequest,
} from "./otlp/mapping.js";
export type {
    JsonObject,
    JsonValue,
    LogLevel,
    SpanAttributeValue,
    SpanKind,
    SpanRecord,
    SpanStatus,
    WireBatch,
    WireRecord,
    WireSpanBatch,
} from "./core/types.js";
export { parseLogBatch } from "./server/parse-logs.js";
export type { ParseLimits, ParseResult } from "./server/parse-logs.js";
export type { ParseError, ParseErrorCode } from "./server/parse-shared.js";
export { parseSpanBatch } from "./server/parse-spans.js";
export type { SpanParseLimits, SpanParseResult } from "./server/parse-spans.js";
export { batchToOtlpLogs, batchToOtlpTraces } from "./server/to-otlp.js";
export type { RelayOtlpOptions } from "./server/to-otlp.js";
export { createRelayHandler } from "./server/relay-handler.js";
export type {
    RelayBatchInfo,
    RelayCallbackOptions,
    RelayCommonOptions,
    RelayForwardOptions,
    RelayHandlerOptions,
} from "./server/relay-handler.js";
export type { RelayHandler, RelayIdentity } from "./server/relay.js";
