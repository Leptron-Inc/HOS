import { createHash } from 'node:crypto';
import type pg from 'pg';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { QueueAdapter, QueueMessage, SendOptions } from './queue.js';

/**
 * P3 queues on Amazon SQS FIFO (closure item F; D-018). Creates no queues: each subscriber's queue
 * (and its dead-letter queue) is provisioned separately (D-025) and found by naming convention:
 * `<SQS_QUEUE_URL_PREFIX><subscriber name, '.' -> '-'>.fifo`.
 *
 * Delivery semantics (same contract as the PostgreSQL adapter):
 * - The outbox relay sends inside its transaction, BEFORE marking events published, with the rows
 *   locked (FOR UPDATE SKIP LOCKED): a crash re-sends, never loses (at least once), and two relays
 *   never send the same row concurrently.
 * - Deduplication: MessageDeduplicationId = SHA-256(queue, event ID), so a re-send within SQS's
 *   five-minute window is dropped by SQS. Later duplicates are absorbed by the consumer inbox
 *   (claimInbox, in the consumer's transaction). Dead-letter replays use a distinct ID.
 * - Ordering: MessageGroupId = the event's ordering key (strict order per group, as locally).
 * - Visibility timeout per receive; `release` changes it (retry with backoff); the receive count
 *   is SQS's ApproximateReceiveCount, which drives the application's dead-letter path
 *   (eventing.dead_letter, replayable and audited). The queue's SQS redrive policy is a backstop
 *   and must allow more receives than the application's maximum.
 * Message bodies are never logged.
 */
export interface SqsQueueOptions {
  /** `https://sqs.<region>.amazonaws.com/<account>/<name prefix>` */
  readonly queueUrlPrefix: string;
  /** Long polling wait per receive (0-20 seconds). */
  readonly waitTimeSeconds: number;
}

/** SQS's message size limit (256 KiB). */
export const SQS_MAX_BODY_BYTES = 262_144;
const MAX_VISIBILITY_SECONDS = 43_200;

export class SqsQueue implements QueueAdapter {
  constructor(
    private readonly client: SQSClient,
    private readonly options: SqsQueueOptions,
  ) {}

  queueUrl(queue: string): string {
    const name = `${queue.replace(/[^A-Za-z0-9_-]/g, '-')}.fifo`;
    const prefixName = this.options.queueUrlPrefix.slice(
      this.options.queueUrlPrefix.lastIndexOf('/') + 1,
    );
    if (!/^[a-z][a-z0-9_.]{0,79}$/.test(queue) || prefixName.length + name.length > 80) {
      throw new Error('queue name not valid for SQS');
    }
    return `${this.options.queueUrlPrefix}${name}`;
  }

  async send(
    _client: pg.ClientBase,
    queue: string,
    group: string,
    body: unknown,
    options: SendOptions = {},
  ): Promise<string> {
    const text = JSON.stringify(body);
    if (Buffer.byteLength(text, 'utf8') > SQS_MAX_BODY_BYTES)
      throw new Error('message exceeds the SQS size limit');
    if (!/^[\x21-\x7e]{1,128}$/.test(group)) throw new Error('message group not valid for SQS');
    const eventId = (body as { event_id?: unknown } | null)?.event_id;
    const deduplicationId =
      options.deduplicationId ??
      createHash('sha256')
        .update(`${queue}\n${typeof eventId === 'string' ? eventId : text}`)
        .digest('hex');
    const result = await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl(queue),
        MessageBody: text,
        MessageGroupId: group,
        MessageDeduplicationId: deduplicationId.slice(0, 128),
      }),
    );
    if (result.MessageId === undefined) throw new Error('SQS returned no message ID');
    return result.MessageId;
  }

  async receive(queue: string, max: number, visibilityMs: number): Promise<QueueMessage[]> {
    const result = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: this.queueUrl(queue),
        MaxNumberOfMessages: Math.min(Math.max(Math.trunc(max), 1), 10),
        VisibilityTimeout: visibilitySeconds(visibilityMs),
        WaitTimeSeconds: this.options.waitTimeSeconds,
        MessageSystemAttributeNames: ['ApproximateReceiveCount', 'SentTimestamp', 'MessageGroupId'],
      }),
    );
    return (result.Messages ?? []).flatMap((message) => {
      if (message.MessageId === undefined || message.ReceiptHandle === undefined) return [];
      let body: unknown = null;
      try {
        body = JSON.parse(message.Body ?? 'null');
      } catch {
        body = null; // the consumer dead-letters an invalid envelope
      }
      const attributes = message.Attributes ?? {};
      return [
        {
          id: message.MessageId,
          queue,
          group: attributes.MessageGroupId ?? '',
          body,
          receiveCount: Number(attributes.ApproximateReceiveCount ?? '1'),
          receipt: message.ReceiptHandle,
          enqueuedAt: new Date(Number(attributes.SentTimestamp ?? Date.now())),
        },
      ];
    });
  }

  async delete(message: QueueMessage): Promise<void> {
    try {
      await this.client.send(
        new DeleteMessageCommand({
          QueueUrl: this.queueUrl(message.queue),
          ReceiptHandle: message.receipt,
        }),
      );
    } catch (error) {
      // The visibility timeout expired and another receive holds the message: that delivery is
      // deduplicated by the consumer inbox, so this is not a failure of the processing.
      if (error instanceof Error && error.name === 'ReceiptHandleIsInvalid') return;
      throw error;
    }
  }

  async release(message: QueueMessage, delayMs: number): Promise<void> {
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.queueUrl(message.queue),
        ReceiptHandle: message.receipt,
        VisibilityTimeout: visibilitySeconds(delayMs),
      }),
    );
  }

  /** Approximate: visible plus in-flight messages (SQS attributes). */
  async depth(queue: string): Promise<number> {
    const result = await this.client.send(
      new GetQueueAttributesCommand({
        QueueUrl: this.queueUrl(queue),
        AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
      }),
    );
    const a = result.Attributes ?? {};
    return (
      Number(a.ApproximateNumberOfMessages ?? 0) +
      Number(a.ApproximateNumberOfMessagesNotVisible ?? 0)
    );
  }
}

function visibilitySeconds(ms: number): number {
  return Math.min(Math.max(Math.ceil(Math.max(0, ms) / 1000), 0), MAX_VISIBILITY_SECONDS);
}
