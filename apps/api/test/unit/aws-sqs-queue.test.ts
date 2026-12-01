import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { SQSClient } from '@aws-sdk/client-sqs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { awsClientOptions } from '../../src/kernel/aws/client-options.js';
import { SqsQueue } from '../../src/kernel/queue/sqs-queue.js';
import {
  awsJsonError,
  startAwsDouble,
  TEST_CREDENTIALS,
  type AwsDouble,
} from '../support/aws-double.js';

/**
 * Closure item F: the SQS FIFO adapter against a local SQS test double (AWS JSON protocol, with
 * the SDK's MD5 body checks). FIFO, deduplication and redrive behaviour of real SQS is NOT tested.
 */
const md5 = (text: string) => createHash('md5').update(text).digest('hex');
let double: AwsDouble;
let queue: SqsQueue;
const NO_CLIENT = {} as pg.ClientBase; // SQS sends are not transactional: the client is unused
interface Stored {
  id: string;
  body: string;
  group: string;
  dedup: string;
  receipts: number;
  receipt: string;
  visibleAt: number;
}
let stored: Stored[] = [];

beforeAll(async () => {
  double = await startAwsDouble();
  const client = new SQSClient(
    awsClientOptions(
      {
        region: 'eu-west-1',
        endpoint: double.endpoint,
        maxAttempts: 2,
        connectTimeoutMs: 500,
        requestTimeoutMs: 1_000,
      },
      { credentials: TEST_CREDENTIALS },
    ),
  );
  queue = new SqsQueue(client, {
    queueUrlPrefix: `${double.endpoint}/123456789012/hos-test-`,
    waitTimeSeconds: 0,
  });
});
afterAll(async () => {
  await double.close();
});
beforeEach(() => {
  double.requests.length = 0;
  stored = [];
  double.handle((req) => {
    const input = req.json<Record<string, unknown>>();
    switch (req.target ?? '') {
      case 'AmazonSQS.SendMessage': {
        const dedup = String(input.MessageDeduplicationId);
        const existing = stored.find((m) => m.dedup === dedup);
        const message = existing ?? {
          id: randomUUID(),
          body: String(input.MessageBody),
          group: String(input.MessageGroupId),
          dedup,
          receipts: 0,
          receipt: '',
          visibleAt: 0,
        };
        if (existing === undefined) stored.push(message);
        return {
          body: { MessageId: message.id, MD5OfMessageBody: md5(String(input.MessageBody)) },
        };
      }
      case 'AmazonSQS.ReceiveMessage': {
        const visible = stored
          .filter((m) => m.visibleAt <= Date.now())
          .slice(0, Number(input.MaxNumberOfMessages));
        for (const m of visible) {
          m.receipts += 1;
          m.receipt = randomUUID();
          m.visibleAt = Date.now() + Number(input.VisibilityTimeout) * 1000;
        }
        return {
          body: {
            Messages: visible.map((m) => ({
              MessageId: m.id,
              ReceiptHandle: m.receipt,
              Body: m.body,
              MD5OfBody: md5(m.body),
              Attributes: {
                ApproximateReceiveCount: String(m.receipts),
                SentTimestamp: String(Date.now()),
                MessageGroupId: m.group,
              },
            })),
          },
        };
      }
      case 'AmazonSQS.DeleteMessage': {
        const index = stored.findIndex((m) => m.receipt === input.ReceiptHandle);
        if (index < 0) return awsJsonError('ReceiptHandleIsInvalid');
        stored.splice(index, 1);
        return { body: {} };
      }
      case 'AmazonSQS.ChangeMessageVisibility': {
        const m = stored.find((x) => x.receipt === input.ReceiptHandle);
        if (m !== undefined) m.visibleAt = Date.now() + Number(input.VisibilityTimeout) * 1000;
        return { body: {} };
      }
      case 'AmazonSQS.GetQueueAttributes':
        return {
          body: {
            Attributes: {
              ApproximateNumberOfMessages: String(stored.length),
              ApproximateNumberOfMessagesNotVisible: '0',
            },
          },
        };
      default:
        return awsJsonError('InvalidAction');
    }
  });
});

const envelope = (eventId = randomUUID()) => ({
  event_id: eventId,
  type: 't.e',
  ordering_key: 'group-1',
  payload: { x: 1 },
});

describe('SqsQueue (test double)', () => {
  it('sends to the FIFO queue of the subscriber with the ordering key as group and a deterministic dedup ID', async () => {
    const event = envelope();
    await queue.send(NO_CLIENT, 'iam.data_request_erasure', 'group-1', event);
    const sent = double.requests[0]?.json<Record<string, string>>();
    expect(sent?.QueueUrl).toBe(
      `${double.endpoint}/123456789012/hos-test-iam-data_request_erasure.fifo`,
    );
    expect(sent?.MessageGroupId).toBe('group-1');
    expect(sent?.MessageDeduplicationId).toBe(
      createHash('sha256').update(`iam.data_request_erasure\n${event.event_id}`).digest('hex'),
    );
    // A relay crash before marking the outbox row published re-sends: the same dedup ID.
    await queue.send(NO_CLIENT, 'iam.data_request_erasure', 'group-1', event);
    expect(stored).toHaveLength(1);
    // A dead-letter replay is a new delivery with its own dedup ID.
    await queue.send(NO_CLIENT, 'iam.data_request_erasure', 'group-1', event, {
      deduplicationId: 'replay-1',
    });
    expect(stored).toHaveLength(2);
  });

  it('receives with a visibility timeout and the receive count; release delays, delete acknowledges', async () => {
    await queue.send(NO_CLIENT, 'consumer.a', 'g', envelope());
    const [first] = await queue.receive('consumer.a', 5, 30_000);
    expect(first).toMatchObject({ queue: 'consumer.a', group: 'g', receiveCount: 1 });
    const receive = double.requests
      .find((r) => r.target === 'AmazonSQS.ReceiveMessage')
      ?.json<Record<string, unknown>>();
    expect(receive).toMatchObject({
      VisibilityTimeout: 30,
      MaxNumberOfMessages: 5,
      WaitTimeSeconds: 0,
    });
    expect(await queue.receive('consumer.a', 5, 30_000)).toHaveLength(0); // in flight
    await queue.release(first!, 0); // retry now
    const [second] = await queue.receive('consumer.a', 5, 30_000);
    expect(second?.receiveCount).toBe(2); // drives the application's dead-letter threshold
    await queue.delete(second!);
    expect(await queue.depth('consumer.a')).toBe(0);
  });

  it('a delete after the visibility timeout expired is not an error (the inbox deduplicates the redelivery)', async () => {
    await queue.send(NO_CLIENT, 'consumer.a', 'g', envelope());
    const [message] = await queue.receive('consumer.a', 1, 0);
    await queue.receive('consumer.a', 1, 30_000); // redelivered: a new receipt
    await expect(queue.delete(message!)).resolves.toBeUndefined();
  });

  it('an invalid body is delivered as null (the consumer dead-letters it); oversize messages are refused', async () => {
    stored.push({
      id: 'm1',
      body: 'not json',
      group: 'g',
      dedup: 'd',
      receipts: 0,
      receipt: '',
      visibleAt: 0,
    });
    const [message] = await queue.receive('consumer.a', 1, 1_000);
    expect(message?.body).toBeNull();
    await expect(
      queue.send(NO_CLIENT, 'consumer.a', 'g', { event_id: 'x', big: 'x'.repeat(262_144) }),
    ).rejects.toThrow('size limit');
    expect(() => queue.queueUrl('Not A Valid Queue')).toThrow();
  });

  it('throttling is retried within the bound; a persistent outage surfaces to the caller', async () => {
    let calls = 0;
    double.handle(() => {
      calls += 1;
      return awsJsonError('ThrottlingException');
    });
    await expect(queue.send(NO_CLIENT, 'consumer.a', 'g', envelope())).rejects.toThrow();
    expect(calls).toBe(2);
  });
});
