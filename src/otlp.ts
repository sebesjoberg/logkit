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
export { getAppSinks, getOtlpHttpSink, getOtlpHttpSinks, getOtlpHttpSpanSink } from "./sinks/otlp.js";
export type {
    AppSinks,
    AppSinksOptions,
    OtlpCombinedRequest,
    OtlpHttpSinkOptions,
    OtlpHttpSpanSinkOptions,
} from "./sinks/otlp.js";
