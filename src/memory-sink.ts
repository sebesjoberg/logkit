import type { LogRecord, Sink } from "./types.js";

export interface MemorySinkOptions {
    /** Records kept; the oldest is discarded when one more arrives. Default 100. */
    maxRecords?: number;
}

export type MemorySink = Sink & {
    /** The records kept, oldest first. */
    readonly records: readonly LogRecord[];
    clear(): void;
};

/** Keeps the latest records in memory, for tests and for showing them in the page. */
export function getMemorySink(options: MemorySinkOptions = {}): MemorySink {
    const maxRecords = Math.max(1, options.maxRecords ?? 100);
    const records: LogRecord[] = [];

    function write(record: LogRecord): void {
        if (records.length >= maxRecords) records.shift();
        records.push(record);
    }

    function clear(): void {
        records.length = 0;
    }

    return Object.assign(write, { records, clear });
}
