import {
  CreateLogStreamCommand,
  PutLogEventsCommand,
  type CloudWatchLogsClient,
} from '@aws-sdk/client-cloudwatch-logs';
import type { LogSink } from './logger.js';

/**
 * Structured-log export to Amazon CloudWatch Logs (closure item H; P6). The lines it receives are
 * already redacted by the Logger (correlation fields included); the sink adds nothing.
 *
 * - Non-blocking: write() only appends to an in-memory buffer; sending happens on a timer.
 * - Bounded: at most maxBufferedEvents lines wait; beyond that new lines are dropped and counted
 *   (the fallback sink, normally stdout, still receives every line).
 * - Batching within the PutLogEvents limits (10,000 events, 1,048,576 bytes incl. 26 per event,
 *   one event at most 256 KiB, chronological order).
 * - Retry: the SDK's bounded retries per call; a failed batch is put back at the front while there
 *   is room, and the next attempt waits with exponential backoff (capped).
 * - The log group is provisioned separately (D-025); the stream is created on first use if missing.
 * - Shutdown: close() stops the timer and flushes until empty or the deadline passes.
 * Errors from CloudWatch are never logged through the Logger (no recursion); they are counted.
 */
export interface CloudWatchLogSinkOptions {
  readonly logGroup: string;
  readonly logStream: string;
  readonly maxBufferedEvents?: number;
  readonly flushIntervalMs?: number;
  readonly maxBatchEvents?: number;
  readonly maxBatchBytes?: number;
  readonly maxBackoffMs?: number;
  /** Also receives every line (stdout in production: container logs stay available). */
  readonly fallback?: LogSink;
  readonly now?: () => number;
}

interface BufferedEvent {
  readonly timestamp: number;
  readonly message: string;
  readonly bytes: number;
}

const EVENT_OVERHEAD = 26;
const MAX_EVENT_BYTES = 262_144 - EVENT_OVERHEAD;

export class CloudWatchLogSink implements LogSink {
  private buffer: BufferedEvent[] = [];
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | undefined;
  private consecutiveFailures = 0;
  private nextAttemptAt = 0;
  private streamReady = false;
  private readonly counters = { sent: 0, dropped: 0, failedBatches: 0 };

  constructor(
    private readonly client: CloudWatchLogsClient,
    private readonly options: CloudWatchLogSinkOptions,
  ) {}

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.flush(), this.options.flushIntervalMs ?? 1_000);
    this.timer.unref();
  }

  write(line: string): void {
    this.options.fallback?.write(line);
    if (this.buffer.length >= (this.options.maxBufferedEvents ?? 10_000)) {
      this.counters.dropped += 1;
      return;
    }
    let message = line;
    let bytes = Buffer.byteLength(message, 'utf8');
    if (bytes > MAX_EVENT_BYTES) {
      message =
        Buffer.from(message, 'utf8')
          .subarray(0, MAX_EVENT_BYTES - 16)
          .toString('utf8') + '…[TRUNCATED]';
      bytes = Buffer.byteLength(message, 'utf8');
    }
    this.buffer.push({ timestamp: this.now(), message, bytes });
  }

  stats(): { buffered: number; sent: number; dropped: number; failedBatches: number } {
    return { buffered: this.buffer.length, ...this.counters };
  }

  /** Sends one batch if due; concurrent calls share the same attempt. Never throws. */
  flush(): Promise<void> {
    this.flushing ??= this.sendBatch().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  async close(timeoutMs = 5_000): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const deadline = this.now() + timeoutMs;
    while (this.buffer.length > 0 && this.now() < deadline) {
      this.nextAttemptAt = 0; // shutdown: no backoff wait between batches
      const before = this.buffer.length;
      await this.flush();
      if (this.buffer.length >= before && this.consecutiveFailures > 0) {
        await new Promise((r) => setTimeout(r, Math.min(200, Math.max(0, deadline - this.now()))));
      }
    }
  }

  private async sendBatch(): Promise<void> {
    if (this.buffer.length === 0 || this.now() < this.nextAttemptAt) return;
    const maxEvents = this.options.maxBatchEvents ?? 1_000;
    const maxBytes = this.options.maxBatchBytes ?? 1_000_000;
    const batch: BufferedEvent[] = [];
    let size = 0;
    for (const event of this.buffer) {
      if (batch.length >= maxEvents || size + event.bytes + EVENT_OVERHEAD > maxBytes) break;
      batch.push(event);
      size += event.bytes + EVENT_OVERHEAD;
    }
    this.buffer = this.buffer.slice(batch.length);
    try {
      await this.put(batch);
      this.counters.sent += batch.length;
      this.consecutiveFailures = 0;
      this.nextAttemptAt = 0;
    } catch (error) {
      this.counters.failedBatches += 1;
      this.consecutiveFailures += 1;
      if (error instanceof Error && error.name === 'ResourceNotFoundException')
        this.streamReady = false;
      const room = (this.options.maxBufferedEvents ?? 10_000) - this.buffer.length;
      const kept = batch.slice(0, Math.max(0, room));
      this.counters.dropped += batch.length - kept.length;
      this.buffer = [...kept, ...this.buffer];
      const backoff = Math.min(
        this.options.maxBackoffMs ?? 30_000,
        500 * 2 ** (this.consecutiveFailures - 1),
      );
      this.nextAttemptAt = this.now() + backoff;
    }
  }

  private async put(batch: readonly BufferedEvent[]): Promise<void> {
    if (!this.streamReady) {
      try {
        await this.client.send(
          new CreateLogStreamCommand({
            logGroupName: this.options.logGroup,
            logStreamName: this.options.logStream,
          }),
        );
      } catch (error) {
        if (!(error instanceof Error && error.name === 'ResourceAlreadyExistsException'))
          throw error;
      }
      this.streamReady = true;
    }
    await this.client.send(
      new PutLogEventsCommand({
        logGroupName: this.options.logGroup,
        logStreamName: this.options.logStream,
        // Chronological order is required within a batch.
        logEvents: [...batch]
          .sort((a, b) => a.timestamp - b.timestamp)
          .map((e) => ({ timestamp: e.timestamp, message: e.message })),
      }),
    );
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

/** Writes each line to several sinks (stdout and CloudWatch). */
export class TeeLogSink implements LogSink {
  constructor(private readonly sinks: readonly LogSink[]) {}
  write(line: string): void {
    for (const sink of this.sinks) {
      try {
        sink.write(line);
      } catch {
        // one failing sink never affects another, or the request
      }
    }
  }
}
