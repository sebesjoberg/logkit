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
export {
    batchToOtlpLogs,
    batchToOtlpTraces,
    createRelayHandler,
    parseLogBatch,
    parseSpanBatch,
} from "./server/parse-logs.js";
export type {
    ParseError,
    ParseErrorCode,
    ParseLimits,
    ParseResult,
    RelayBatchInfo,
    RelayCallbackOptions,
    RelayCommonOptions,
    RelayForwardOptions,
    RelayHandlerOptions,
    RelayOtlpOptions,
    SpanParseLimits,
    SpanParseResult,
} from "./server/parse-logs.js";
export type { RelayHandler, RelayIdentity } from "./server/relay.js";
