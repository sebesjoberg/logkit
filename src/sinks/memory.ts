import type { LogRecord, Sink, SpanRecord, SpanSink } from "../core/types.js";

export interface MemorySinkOptions {
    /** Records kept; the oldest is discarded when one more arrives. Default 100. */
    maxRecords?: number;
}

export type MemorySink = Sink & {
    /** The records kept, oldest first. */
    readonly records: readonly LogRecord[];
    clear(): void;
};

export interface MemorySpanSinkOptions {
    /** Spans kept; the oldest is discarded when one more arrives. Default 100. */
    maxSpans?: number;
}

export type MemorySpanSink = SpanSink & {
    /** The spans kept, oldest first. */
    readonly spans: readonly SpanRecord[];
    clear(): void;
};

function keepLatest<R>(limit: number | undefined): { items: R[]; write(item: R): void; clear(): void } {
    const max = Math.max(1, limit ?? 100);
    const items: R[] = [];
    return {
        items,
        write: (item) => {
            if (items.length >= max) items.shift();
            items.push(item);
        },
        clear: () => {
            items.length = 0;
        },
    };
}

/** Keeps the latest records in memory, for tests and for showing them in the page. */
export function getMemorySink(options: MemorySinkOptions = {}): MemorySink {
    const { items, write, clear } = keepLatest<LogRecord>(options.maxRecords);
    return Object.assign(write, { records: items, clear });
}

/** Keeps the latest spans in memory, for tests and for showing them in the page. */
export function getMemorySpanSink(options: MemorySpanSinkOptions = {}): MemorySpanSink {
    const { items, write, clear } = keepLatest<SpanRecord>(options.maxSpans);
    return Object.assign(write, { spans: items, clear });
}
