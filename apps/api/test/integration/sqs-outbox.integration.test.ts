import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadConfig } from '../../src/config/app-config.js';
import { SqsQueue } from '../../src/kernel/queue/sqs-queue.js';
import { WorkerRuntime } from '../../src/platform/worker/worker-runtime.js';
import {
  startAwsDouble,
  sqsFifoDouble,
  TEST_CREDENTIALS,
  type AwsDouble,
} from '../support/aws-double.js';
import { call, provisionTenant, startHarness, type Harness } from '../support/http-harness.js';
import { uuidv7 } from '../../src/kernel/ids.js';

/**
 * Closure item F end to end: the real outbox relay, consumer runtime, inbox and database, with the
 * SQS adapter talking to a local SQS FIFO test double (not AWS). An erasure request travels
 * outbox -> SQS -> IAM consumer -> outbox -> SQS -> P7 consumer and completes.
 */
const urls = inject('hosDb');
let h: Harness;
let double: AwsDouble;
let worker: WorkerRuntime;
const sqs = sqsFifoDouble();
const saved = { id: process.env.AWS_ACCESS_KEY_ID, secret: process.env.AWS_SECRET_ACCESS_KEY };

beforeAll(async () => {
  double = await startAwsDouble();
  double.handle(sqs.handler);
  // The worker uses the SDK default credential chain; the environment provider comes first.
  process.env.AWS_ACCESS_KEY_ID = TEST_CREDENTIALS.accessKeyId;
  process.env.AWS_SECRET_ACCESS_KEY = TEST_CREDENTIALS.secretAccessKey;
  h = await startHarness(urls);
  worker = new WorkerRuntime(
    loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: urls.api,
      WORKER_DATABASE_URL: urls.worker,
      RELAY_DATABASE_URL: urls.relay,
      SECLOG_DATABASE_URL: urls.seclog,
      HOS_CELL_ID: 'test-cell',
      LOG_LEVEL: 'error',
      HOS_QUEUE_ADAPTER: 'sqs',
      AWS_REGION: 'eu-west-1',
      HOS_AWS_ENDPOINT_URL: double.endpoint,
      SQS_QUEUE_URL_PREFIX: `${double.endpoint}/123456789012/hos-it-`,
      SQS_WAIT_TIME_SECONDS: '0',
      AWS_MAX_ATTEMPTS: '2',
    }),
    undefined,
    { backoffBaseMs: 1, backoffCapMs: 5, visibilityMs: 2_000 },
  );
});
afterAll(async () => {
  await worker?.stop();
  await h?.close();
  await double?.close();
  if (saved.id === undefined) delete process.env.AWS_ACCESS_KEY_ID;
  else process.env.AWS_ACCESS_KEY_ID = saved.id;
  if (saved.secret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
  else process.env.AWS_SECRET_ACCESS_KEY = saved.secret;
});

describe('outbox relay and consumers over the SQS adapter (test double)', () => {
  it('delivers events through SQS FIFO queues; consumers process them once', async () => {
    expect(worker.queue).toBeInstanceOf(SqsQueue);
    const { organizationId, adminToken } = await provisionTenant(h, [uuidv7()], 'sqs-admin');
    const invited = await call<{ user: { id: string } }>(
      h,
      'POST',
      `/v1/organizations/${organizationId}/users`,
      {
        token: adminToken,
        body: { display_name: 'Erased Via SQS', realm: 'hotel_employee' },
      },
    );
    const request = await call<{ id: string; status: string }>(
      h,
      'POST',
      `/v1/organizations/${organizationId}/data-requests`,
      {
        token: adminToken,
        body: { request_type: 'erasure', subject_type: 'user', subject_id: invited.body.user.id },
      },
    );
    expect(request.status).toBe(201);
    for (let i = 0; i < 6; i += 1) await worker.tick();
    const done = await call<{ status: string; completed_modules: string[] }>(
      h,
      'GET',
      `/v1/organizations/${organizationId}/data-requests/${request.body.id}`,
      { token: adminToken },
    );
    expect(done.body).toMatchObject({ status: 'completed', completed_modules: ['iam'] });
    const sends = double.requests.filter((r) => r.target === 'AmazonSQS.SendMessage');
    expect(sends.length).toBeGreaterThan(0);
    expect(
      sends.some((r) =>
        r.json<{ QueueUrl: string }>().QueueUrl.endsWith('hos-it-iam-data_request_erasure.fifo'),
      ),
    ).toBe(true);
    expect(sqs.messages.filter((m) => m.queueUrl.includes('data_request'))).toHaveLength(0); // all acknowledged
  });

  it('a redelivered duplicate (beyond the SQS dedup window) is absorbed by the consumer inbox', async () => {
    const delivered = double.requests.find(
      (r) =>
        r.target === 'AmazonSQS.SendMessage' &&
        r.json<{ QueueUrl: string }>().QueueUrl.endsWith('iam-data_request_erasure.fifo'),
    );
    const original = delivered?.json<{
      QueueUrl: string;
      MessageBody: string;
      MessageGroupId: string;
    }>();
    expect(original).toBeDefined();
    sqs.messages.push({
      id: 'duplicate-1',
      queueUrl: original?.QueueUrl ?? '',
      body: original?.MessageBody ?? '',
      group: original?.MessageGroupId ?? '',
      dedup: 'outside-window',
      receipts: 0,
      receipt: '',
      visibleAt: 0,
    });
    const before = worker.services.metrics.render();
    await worker.tick();
    expect(sqs.messages.find((m) => m.id === 'duplicate-1')).toBeUndefined(); // received and acknowledged
    const after = worker.services.metrics.render();
    const duplicates = (text: string) =>
      Number(
        /hos_consumer_events_total\{[^}]*consumer="iam\.data_request_erasure"[^}]*outcome="duplicate"[^}]*\} (\d+)/.exec(
          text,
        )?.[1] ?? 0,
      );
    expect(duplicates(after)).toBe(duplicates(before) + 1);
  });
});
