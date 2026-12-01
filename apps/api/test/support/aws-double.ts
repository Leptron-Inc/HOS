import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A local HTTP test double for AWS service APIs (closure items E-H). The real AWS SDK v3 clients
 * are pointed at it through `endpoint`, so request serialization, signing, retries, timeouts and
 * error parsing are exercised for real; no request ever reaches AWS. This is NOT validation
 * against AWS: behaviour of the real services (IAM, KMS, Object Lock, FIFO semantics) is untested.
 */
export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: Buffer;
  /** AWS JSON protocols: the operation from x-amz-target, e.g. 'secretsmanager.GetSecretValue'. */
  readonly target: string | null;
  json<T = Record<string, unknown>>(): T;
}

export interface DoubleResponse {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: string | Buffer | Record<string, unknown>;
  /** Never answer (to test client timeouts). */
  readonly hang?: boolean;
}

export interface AwsDouble {
  readonly endpoint: string;
  readonly port: number;
  readonly requests: RecordedRequest[];
  handle(handler: (request: RecordedRequest) => DoubleResponse | Promise<DoubleResponse>): void;
  close(): Promise<void>;
}

export const TEST_CREDENTIALS = {
  accessKeyId: 'AKIDTESTDOUBLE000000',
  secretAccessKey: 'test-double-secret-key',
};

export async function startAwsDouble(): Promise<AwsDouble> {
  const requests: RecordedRequest[] = [];
  let handler: (request: RecordedRequest) => DoubleResponse | Promise<DoubleResponse> = () => ({
    status: 500,
  });
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const recorded: RecordedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
        target:
          typeof req.headers['x-amz-target'] === 'string' ? req.headers['x-amz-target'] : null,
        json: <T>() => JSON.parse(body.toString('utf8') || '{}') as T,
      };
      requests.push(recorded);
      void Promise.resolve(handler(recorded)).then((response) => {
        if (response.hang === true) return;
        const payload =
          response.body === undefined
            ? ''
            : Buffer.isBuffer(response.body) || typeof response.body === 'string'
              ? response.body
              : JSON.stringify(response.body);
        res.writeHead(response.status ?? 200, {
          'x-amzn-requestid': 'test-request',
          ...(response.headers ?? {}),
        });
        res.end(payload);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    port,
    requests,
    handle: (h) => {
      handler = h;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** An AWS JSON-protocol error response. */
export function awsJsonError(type: string, status = 400): DoubleResponse {
  return {
    status,
    headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amzn-errortype': type },
    body: { __type: type, message: 'test double error' },
  };
}

/** An S3 REST-XML error response. */
export function s3Error(code: string, status: number): DoubleResponse {
  return {
    status,
    headers: { 'content-type': 'application/xml' },
    body: `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>test double</Message></Error>`,
  };
}

/**
 * An in-memory SQS FIFO double (AWS JSON protocol, with the MD5 checks the SDK verifies): per-queue
 * messages, deduplication by MessageDeduplicationId, only the head of each message group
 * receivable, visibility timeouts and receive counts. Approximates SQS; it is not SQS.
 */
export interface SqsDoubleMessage {
  id: string;
  queueUrl: string;
  body: string;
  group: string;
  dedup: string;
  receipts: number;
  receipt: string;
  visibleAt: number;
}

export function sqsFifoDouble(): {
  readonly messages: SqsDoubleMessage[];
  readonly handler: (req: RecordedRequest) => DoubleResponse;
} {
  const messages: SqsDoubleMessage[] = [];
  const md5 = (text: string) => createHash('md5').update(text).digest('hex');
  const handler = (req: RecordedRequest): DoubleResponse => {
    const input = req.json<Record<string, unknown>>();
    const queueUrl = typeof input.QueueUrl === 'string' ? input.QueueUrl : '';
    switch (req.target ?? '') {
      case 'AmazonSQS.SendMessage': {
        const dedup = String(input.MessageDeduplicationId);
        let message = messages.find((m) => m.queueUrl === queueUrl && m.dedup === dedup);
        if (message === undefined) {
          message = {
            id: randomUUID(),
            queueUrl,
            body: String(input.MessageBody),
            group: String(input.MessageGroupId),
            dedup,
            receipts: 0,
            receipt: '',
            visibleAt: 0,
          };
          messages.push(message);
        }
        return {
          body: { MessageId: message.id, MD5OfMessageBody: md5(String(input.MessageBody)) },
        };
      }
      case 'AmazonSQS.ReceiveMessage': {
        const now = Date.now();
        const inQueue = messages.filter((m) => m.queueUrl === queueUrl);
        const heads = new Map<string, SqsDoubleMessage>();
        for (const m of inQueue) if (!heads.has(m.group)) heads.set(m.group, m);
        const visible = [...heads.values()]
          .filter((m) => m.visibleAt <= now)
          .slice(0, Number(input.MaxNumberOfMessages ?? 1));
        for (const m of visible) {
          m.receipts += 1;
          m.receipt = randomUUID();
          m.visibleAt = now + Number(input.VisibilityTimeout ?? 30) * 1000;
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
                SentTimestamp: String(now),
                MessageGroupId: m.group,
              },
            })),
          },
        };
      }
      case 'AmazonSQS.DeleteMessage': {
        const index = messages.findIndex(
          (m) => m.queueUrl === queueUrl && m.receipt === input.ReceiptHandle,
        );
        if (index < 0) return awsJsonError('ReceiptHandleIsInvalid');
        messages.splice(index, 1);
        return { body: {} };
      }
      case 'AmazonSQS.ChangeMessageVisibility': {
        const m = messages.find(
          (x) => x.queueUrl === queueUrl && x.receipt === input.ReceiptHandle,
        );
        if (m !== undefined) m.visibleAt = Date.now() + Number(input.VisibilityTimeout) * 1000;
        return { body: {} };
      }
      case 'AmazonSQS.GetQueueAttributes': {
        const n = messages.filter((m) => m.queueUrl === queueUrl).length;
        return {
          body: {
            Attributes: {
              ApproximateNumberOfMessages: String(n),
              ApproximateNumberOfMessagesNotVisible: '0',
            },
          },
        };
      }
      default:
        return awsJsonError('InvalidAction');
    }
  };
  return { messages, handler };
}
