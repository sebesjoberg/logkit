import type { FlushableSink, LogLevel, LogRecord } from "../core/types.js";

export interface SampledOptions {
    /**
     * The share of the sampled records that is forwarded, above 0 and at most 1: `0.1` forwards about one record
     * in ten. Any other value makes `sampled` throw a `RangeError`.
     */
    rate: number;
    /** The levels that are sampled. Records of every other level are always forwarded. Default `["debug", "info"]`. */
    levels?: readonly LogLevel[];
    /** Replaces `Math.random`, for tests: a record is forwarded when this returns less than `rate`. */
    random?: () => number;
}

/**
 * Wraps a sink so that it gets only a share of the records of the sampled levels, by default `debug` and `info`;
 * `warn` and `error` records always pass. Each record is drawn on its own, so the share is `rate` on average and
 * not exactly, and a regular pattern of records cannot line up with it. `flush()` and `dispose()` go to the
 * wrapped sink.
 */
export function sampled(sink: FlushableSink, options: SampledOptions): FlushableSink {
    const { rate, levels = ["debug", "info"], random = Math.random } = options;
    if (!(rate > 0 && rate <= 1)) throw new RangeError(`logkit: sample rate ${rate} is not above 0 and at most 1`);

    function write(record: LogRecord): void {
        // Returned so that the logger sees the promise of an async sink and can report its rejection.
        if (!levels.includes(record.level) || random() < rate) return sink(record);
    }

    async function flush(): Promise<void> {
        await sink.flush?.();
    }

    function dispose(): void {
        sink.dispose?.();
    }

    return Object.assign(write, { flush, dispose });
}
