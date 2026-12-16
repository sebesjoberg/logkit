import { getLogger, isLogLevel } from "@logtape/logtape";
import type { LogLevel } from "@logtape/logtape";
import { configureWebLogging, tracedFetch } from "web-logkit";
import type { WireRecord } from "web-logkit";

interface Received {
    records: (WireRecord & { server: { tenant: string; user: string } })[];
    dropped: number;
}

const logging = await configureWebLogging({
    console: { level: "debug" },
    http: {
        url: "/api/logs",
        level: "warning",
        // Short, so the panel below updates while you watch. The default is 5000.
        flushIntervalMs: 1000,
        context: () => ({ release: "playground-dev", page: location.pathname }),
    },
    // Short for the same reason: the "suppressed" summary arrives after 10 seconds, not a minute.
    globalErrors: { maxErrors: 10, windowMs: 10_000 },
});

const logger = getLogger(["playground"]);

function element(id: string): HTMLElement {
    const found = document.getElementById(id);
    if (found === null) throw new Error(`Missing element #${id}`);
    return found;
}

function onClick(id: string, handler: () => void | Promise<void>): void {
    element(id).addEventListener("click", () => void handler());
}

function setStatus(text: string): void {
    element("status").textContent = text;
}

const logAtLevel: Record<LogLevel, (message: string, properties: Record<string, unknown>) => void> = {
    trace: (message, properties) => logger.trace(message, properties),
    debug: (message, properties) => logger.debug(message, properties),
    info: (message, properties) => logger.info(message, properties),
    warning: (message, properties) => logger.warn(message, properties),
    error: (message, properties) => logger.error(message, properties),
    fatal: (message, properties) => logger.fatal(message, properties),
};

let clicks = 0;

for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-level]")) {
    button.addEventListener("click", () => {
        const level = button.dataset.level ?? "";
        if (!isLogLevel(level)) return;
        logAtLevel[level]("Button {button} clicked, click number {clicks}", { button: level, clicks: ++clicks });
    });
}

onClick("log-fields", () => {
    logger.warn("Order {orderId} is {minutesLate} minutes late", {
        orderId: 1042,
        minutesLate: 17,
        customer: { id: "c-7", tier: "gold" },
        tags: ["late", "priority"],
    });
});

onClick("throw-error", () => {
    throw new Error("Playground uncaught error");
});

onClick("reject-promise", () => {
    void Promise.reject(new Error("Playground unhandled rejection"));
});

onClick("error-burst", () => {
    for (let index = 1; index <= 25; index++) {
        setTimeout(() => {
            throw new Error(`Burst error ${index}`);
        }, 0);
    }
});

onClick("call-work", async () => {
    const response = await tracedFetch("/api/work?job=42&token=not-for-the-logs");
    setStatus(`/api/work answered ${response.status}`);
});

onClick("flush", async () => {
    await logging.flush();
    setStatus("Flushed");
});

function showVerbose(): void {
    const verbose = logging.getLevelOverride() !== undefined;
    element("toggle-verbose").setAttribute("aria-pressed", String(verbose));
}

onClick("toggle-verbose", () => {
    logging.setLevelOverride(logging.getLevelOverride() === undefined ? "trace" : undefined);
    showVerbose();
});

function isReceived(value: unknown): value is Received {
    return typeof value === "object" && value !== null && "records" in value && Array.isArray(value.records);
}

function renderRecord(record: Received["records"][number]): HTMLLIElement {
    const item = document.createElement("li");
    const level = document.createElement("span");
    level.className = "level";
    level.textContent = record.level;
    const trace = record.traceId === undefined ? "" : ` trace=${record.traceId}`;
    const text = `${record.category.join(".")}: ${record.message} [tenant=${record.server.tenant}${trace}]`;
    item.append(level, text);
    return item;
}

async function refreshReceived(): Promise<void> {
    try {
        const response = await fetch("/api/received");
        const body: unknown = await response.json();
        if (!isReceived(body)) return;
        element("received-summary").textContent =
            `${body.records.length} records, ${body.dropped} dropped by the browser`;
        element("received").replaceChildren(...body.records.toReversed().map(renderRecord));
    } catch {
        element("received-summary").textContent = "The relay is not answering. Start it with: npm run dev";
    }
}

showVerbose();
setInterval(() => void refreshReceived(), 1000);
void refreshReceived();
