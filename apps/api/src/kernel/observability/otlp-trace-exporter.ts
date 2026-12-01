import { redactValue } from './logger.js';

/**
 * OpenTelemetry-compatible trace export (closure item H; P6): OTLP over HTTP with the JSON
 * encoding (`POST <endpoint>`, normally `/v1/traces` of a collector such as the AWS Distro for
 * OpenTelemetry). No new dependency: spans are produced from the existing W3C trace context
 * (trace.ts) and serialized here.
 *
 * - Correlation: trace and span IDs are the ones propagated in `traceparent` and logged with each
 *   record, plus the server request ID as an attribute.
 * - Redaction: span names use route templates only (never path values or query strings);
 *   attribute values pass through the logger's redaction; no headers or bodies are recorded.
 * - Non-blocking and bounded: record() only appends to a queue of at most maxQueuedSpans; extra
 *   spans are dropped and counted.
 * - Batching, retry (429, 502, 503, 504 and network errors, with exponential backoff; other
 *   responses drop the batch), a timeout per request, and flush on shutdown.
 * The collector endpoint is configuration (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT); none is provisioned.
 */
export interface SpanRecord {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly kind: 'server' | 'internal' | 'client';
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly error: boolean;
}

export interface OtlpTraceExporterOptions {
  readonly endpoint: string;
  readonly serviceName: string;
  readonly resourceAttributes?: Readonly<Record<string, string>>;
  readonly maxQueuedSpans?: number;
  readonly maxBatchSpans?: number;
  readonly flushIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

const KIND = { internal: 1, server: 2, client: 3 } as const;
const RETRYABLE = new Set([429, 502, 503, 504]);

export class OtlpTraceExporter {
  private queue: SpanRecord[] = [];
  private timer: NodeJS.Timeout | undefined;
  private exporting: Promise<void> | undefined;
  private readonly counters = { exported: 0, dropped: 0, failedBatches: 0 };

  constructor(private readonly options: OtlpTraceExporterOptions) {}

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.flush(), this.options.flushIntervalMs ?? 2_000);
    this.timer.unref();
  }

  record(span: SpanRecord): void {
    if (!/^[0-9a-f]{32}$/.test(span.traceId) || !/^[0-9a-f]{16}$/.test(span.spanId)) return;
    if (this.queue.length >= (this.options.maxQueuedSpans ?? 2_048)) {
      this.counters.dropped += 1;
      return;
    }
    this.queue.push(span);
  }

  stats(): { queued: number; exported: number; dropped: number; failedBatches: number } {
    return { queued: this.queue.length, ...this.counters };
  }

  /** Exports what is queued, one batch after another. Never throws. */
  flush(): Promise<void> {
    this.exporting ??= (async () => {
      try {
        while (this.queue.length > 0) {
          const batch = this.queue.splice(0, this.options.maxBatchSpans ?? 512);
          if (await this.send(batch)) this.counters.exported += batch.length;
          else {
            this.counters.failedBatches += 1;
            this.counters.dropped += batch.length;
          }
        }
      } finally {
        this.exporting = undefined;
      }
    })();
    return this.exporting;
  }

  async shutdown(timeoutMs = 5_000): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await Promise.race([this.flush(), new Promise((r) => setTimeout(r, timeoutMs).unref())]);
  }

  /** The OTLP/HTTP JSON request body for a batch (exported for tests). */
  payload(batch: readonly SpanRecord[]): unknown {
    return {
      resourceSpans: [
        {
          resource: {
            attributes: attributes({
              'service.name': this.options.serviceName,
              ...(this.options.resourceAttributes ?? {}),
            }),
          },
          scopeSpans: [
            {
              scope: { name: 'hos.platform' },
              spans: batch.map((span) => ({
                traceId: span.traceId,
                spanId: span.spanId,
                ...(span.parentSpanId !== null ? { parentSpanId: span.parentSpanId } : {}),
                name: String(redactValue(span.name)).slice(0, 200),
                kind: KIND[span.kind],
                startTimeUnixNano: nanos(span.startTimeMs),
                endTimeUnixNano: nanos(span.endTimeMs),
                attributes: attributes(span.attributes),
                status: { code: span.error ? 2 : 1 },
              })),
            },
          ],
        },
      ],
    };
  }

  private async send(batch: readonly SpanRecord[]): Promise<boolean> {
    const body = JSON.stringify(this.payload(batch));
    const doFetch = this.options.fetch ?? fetch;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const maxRetries = this.options.maxRetries ?? 3;
    for (let attempt = 0; ; attempt += 1) {
      let status = 0;
      try {
        const response = await doFetch(this.options.endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 5_000),
        });
        status = response.status;
        await response.arrayBuffer().catch(() => undefined);
        if (response.ok) return true;
      } catch {
        status = 0; // network error or timeout: retryable
      }
      if (!(status === 0 || RETRYABLE.has(status)) || attempt >= maxRetries) return false;
      await sleep(Math.min(5_000, 200 * 2 ** attempt));
    }
  }
}

function nanos(ms: number): string {
  return (BigInt(Math.round(ms * 1_000)) * 1_000n).toString();
}

function attributes(values: Readonly<Record<string, string | number | boolean>>): unknown[] {
  return Object.entries(values).map(([key, raw]) => {
    const value = typeof raw === 'string' ? redactValue(raw) : raw;
    if (typeof value === 'boolean') return { key, value: { boolValue: value } };
    if (typeof value === 'number') {
      return Number.isInteger(value)
        ? { key, value: { intValue: String(value) } }
        : { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: String(value) } };
  });
}
