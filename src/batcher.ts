export interface BatchOptions {
    /** Records per request. Default 20. */
    maxBatchSize?: number;
    /** How long a record waits for more records before it is sent. Default 5000. */
    flushIntervalMs?: number;
    /** Records held in memory; when full the oldest is discarded and counted. Default 200. */
    maxQueueSize?: number;
    /** Largest request body in bytes; larger batches are split. Default 60000. */
    maxPayloadBytes?: number;
    /** Tries per batch before it is discarded. Default 3. */
    maxAttempts?: number;
    /** Wait before the second try; doubles for each further try. Default 1000. */
    retryBaseDelayMs?: number;
    /** Longest wait between tries. Default 30000. */
    retryMaxDelayMs?: number;
}

export type SendOutcome = "ok" | "retry" | "drop";

export interface Transport {
    /** Must not reject. */
    send(body: string): Promise<SendOutcome>;
    /** Fire-and-forget delivery that survives the page being unloaded. */
    sendOnPageHide(body: string): void;
}

export interface BatcherConfig<T> extends BatchOptions {
    serialize: (items: readonly T[], dropped: number) => string;
    transport: Transport;
}

export interface Batcher<T> {
    add(item: T): void;
    /** Resolves when everything added before the call has been delivered or discarded. */
    flush(): Promise<void>;
    flushOnPageHide(): void;
    dispose(): void;
}

interface Chunk {
    size: number;
    body: string;
    reportedDrops: number;
}

interface RetryWait {
    chunk: Chunk;
    handedOff: boolean;
    timer: ReturnType<typeof setTimeout>;
    wake: () => void;
}

// A keepalive request or beacon is refused once the browser has 64 KiB of such bodies in flight.
const defaultMaxPayloadBytes = 60_000;

// On a server a wait must not keep the process alive unless a caller awaits the flush. Browser timers are numbers.
function keepsProcessAlive(timer: unknown, keepAlive: boolean): void {
    if (typeof timer !== "object" || timer === null) return;
    const method: unknown = Reflect.get(timer, keepAlive ? "ref" : "unref");
    if (typeof method === "function") method.call(timer);
}

export function createBatcher<T>(config: BatcherConfig<T>): Batcher<T> {
    const maxBatchSize = Math.max(1, config.maxBatchSize ?? 20);
    const flushIntervalMs = config.flushIntervalMs ?? 5000;
    const maxQueueSize = Math.max(1, config.maxQueueSize ?? 200);
    const maxPayloadBytes = config.maxPayloadBytes ?? defaultMaxPayloadBytes;
    const maxAttempts = Math.max(1, config.maxAttempts ?? 3);
    const retryBaseDelayMs = config.retryBaseDelayMs ?? 1000;
    const retryMaxDelayMs = config.retryMaxDelayMs ?? 30_000;
    const encoder = new TextEncoder();

    const queue: T[] = [];
    let added = 0;
    let flushUpTo = 0;
    let dropped = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pump: Promise<void> | undefined;
    let retryWait: RetryWait | undefined;
    let flushAwaited = false;
    let disposed = false;

    function clearTimer(): void {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
    }

    function schedule(): void {
        if (timer !== undefined || disposed || queue.length === 0) return;
        timer = setTimeout(() => {
            timer = undefined;
            void flushQueued();
        }, flushIntervalMs);
        keepsProcessAlive(timer, false);
    }

    function serialize(size: number, reportedDrops: number): string | undefined {
        try {
            return config.serialize(queue.slice(0, size), reportedDrops);
        } catch {
            return undefined;
        }
    }

    function discard(size: number): void {
        queue.splice(0, size);
        dropped += size;
    }

    function takeChunk(): Chunk | undefined {
        while (queue.length > 0) {
            let size = Math.min(queue.length, maxBatchSize);
            const reportedDrops = dropped;
            let body = serialize(size, reportedDrops);
            while (body !== undefined && size > 1 && encoder.encode(body).length > maxPayloadBytes) {
                size = Math.ceil(size / 2);
                body = serialize(size, reportedDrops);
            }
            if (body === undefined || encoder.encode(body).length > maxPayloadBytes) {
                discard(size);
                continue;
            }
            queue.splice(0, size);
            dropped = 0;
            return { size, body, reportedDrops };
        }
        return undefined;
    }

    function waitBeforeRetry(chunk: Chunk, attempt: number): Promise<boolean> {
        const ceiling = Math.min(retryMaxDelayMs, retryBaseDelayMs * 2 ** (attempt - 1));
        // Jitter keeps many pages from retrying against a recovering backend at the same instant.
        const delay = ceiling * (0.5 + Math.random() / 2);
        return new Promise((resolve) => {
            const wait: RetryWait = {
                chunk,
                handedOff: false,
                timer: setTimeout(() => wait.wake(), delay),
                wake: () => {
                    clearTimeout(wait.timer);
                    retryWait = undefined;
                    resolve(wait.handedOff);
                },
            };
            keepsProcessAlive(wait.timer, flushAwaited);
            retryWait = wait;
        });
    }

    async function deliver(chunk: Chunk): Promise<boolean> {
        for (let attempt = 1; ; attempt++) {
            let outcome: SendOutcome;
            try {
                outcome = await config.transport.send(chunk.body);
            } catch {
                outcome = "retry";
            }
            if (outcome === "ok") return true;
            if (outcome === "drop" || attempt >= maxAttempts || disposed) return false;
            const handedOff = await waitBeforeRetry(chunk, attempt);
            if (handedOff) return true;
            if (disposed) return false;
        }
    }

    function hasWork(): boolean {
        if (queue.length === 0) return false;
        const oldestQueued = added - queue.length;
        return queue.length >= maxBatchSize || oldestQueued < flushUpTo;
    }

    async function run(): Promise<void> {
        // Yields once so the caller has stored the promise before the loop can finish.
        await Promise.resolve();
        try {
            while (hasWork()) {
                const chunk = takeChunk();
                if (chunk === undefined) break;
                const delivered = await deliver(chunk);
                if (!delivered) dropped += chunk.reportedDrops + chunk.size;
            }
        } finally {
            pump = undefined;
            flushAwaited = false;
            schedule();
        }
    }

    function start(): Promise<void> {
        pump ??= run();
        return pump;
    }

    function flushQueued(): Promise<void> {
        clearTimer();
        flushUpTo = added;
        return start();
    }

    function flush(): Promise<void> {
        flushAwaited = true;
        if (retryWait !== undefined) keepsProcessAlive(retryWait.timer, true);
        return flushQueued();
    }

    function add(item: T): void {
        if (disposed) return;
        if (queue.length >= maxQueueSize) {
            queue.shift();
            dropped++;
        }
        queue.push(item);
        added++;
        if (queue.length >= maxBatchSize) void start();
        else if (pump === undefined) schedule();
    }

    function flushOnPageHide(): void {
        clearTimer();
        if (retryWait !== undefined) {
            config.transport.sendOnPageHide(retryWait.chunk.body);
            retryWait.handedOff = true;
            retryWait.wake();
        }
        for (let chunk = takeChunk(); chunk !== undefined; chunk = takeChunk()) {
            config.transport.sendOnPageHide(chunk.body);
        }
    }

    function dispose(): void {
        disposed = true;
        clearTimer();
        queue.length = 0;
        retryWait?.wake();
    }

    return { add, flush, flushOnPageHide, dispose };
}
