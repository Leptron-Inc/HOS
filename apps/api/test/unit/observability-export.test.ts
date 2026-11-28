import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { awsClientOptions } from '../../src/kernel/aws/client-options.js';
import { CloudWatchLogSink } from '../../src/kernel/observability/cloudwatch-log-sink.js';
import { Logger } from '../../src/kernel/observability/logger.js';
import { MetricsRegistry } from '../../src/kernel/observability/metrics.js';
import {
  OtlpTraceExporter,
  type SpanRecord,
} from '../../src/kernel/observability/otlp-trace-exporter.js';
import {
  awsJsonError,
  startAwsDouble,
  TEST_CREDENTIALS,
  type AwsDouble,
} from '../support/aws-double.js';

/**
 * Closure item H: CloudWatch Logs export (against a local test double, no CloudWatch call) and
 * OTLP/HTTP JSON trace export (against a local HTTP collector double).
 */
let double: AwsDouble;
let client: CloudWatchLogsClient;

beforeAll(async () => {
  double = await startAwsDouble();
  client = new CloudWatchLogsClient(
    awsClientOptions(
      {
        region: 'eu-west-1',
        endpoint: double.endpoint,
        maxAttempts: 1,
        connectTimeoutMs: 500,
        requestTimeoutMs: 1_000,
      },
      { credentials: TEST_CREDENTIALS },
    ),
  );
});
afterAll(async () => {
  await double.close();
});
beforeEach(() => {
  double.requests.length = 0;
  double.handle(() => ({ body: {} }));
});

const events = () =>
  double.requests
    .filter((r) => r.target === 'Logs_20140328.PutLogEvents')
    .flatMap((r) => r.json<{ logEvents: { message: string; timestamp: number }[] }>().logEvents);

describe('CloudWatchLogSink (test double)', () => {
  it('exports redacted, correlated log lines in batches without blocking the writer', async () => {
    const stdout: string[] = [];
    const sink = new CloudWatchLogSink(client, {
      logGroup: '/hos/test',
      logStream: 'api-1',
      maxBatchEvents: 2,
      fallback: { write: (l) => stdout.push(l) },
    });
    const logger = new Logger('hos-api', 'info', sink);
    logger.info('http_request', {
      route: '/v1/x',
      authorization: 'Bearer abc.def.ghi',
      trace_id: 'a'.repeat(32),
    });
    logger.info('second', {});
    logger.info('third', {});
    expect(double.requests).toHaveLength(0); // write() never waits for the network
    await sink.close();
    expect(double.requests[0]?.target).toBe('Logs_20140328.CreateLogStream');
    const sent = events();
    expect(sent).toHaveLength(3);
    expect(double.requests.filter((r) => r.target === 'Logs_20140328.PutLogEvents')).toHaveLength(
      2,
    ); // batch bound
    const first = JSON.parse(sent[0]?.message ?? '{}') as Record<string, unknown>;
    expect(first).toMatchObject({
      event: 'http_request',
      authorization: '[REDACTED]',
      trace_id: 'a'.repeat(32),
    });
    expect(stdout).toHaveLength(3); // container logs keep every line
  });

  it('is bounded: beyond the buffer, lines are dropped and counted', async () => {
    const sink = new CloudWatchLogSink(client, {
      logGroup: '/hos/test',
      logStream: 's',
      maxBufferedEvents: 2,
    });
    for (let i = 0; i < 5; i += 1) sink.write(`{"n":${i}}`);
    expect(sink.stats()).toMatchObject({ buffered: 2, dropped: 3 });
    await sink.close();
    expect(events()).toHaveLength(2);
  });

  it('retries a failed batch (in order) and delivers it once CloudWatch recovers', async () => {
    let failures = 0;
    const delivered: string[] = [];
    double.handle((req) => {
      if (req.target === 'Logs_20140328.PutLogEvents') {
        if (failures < 2) {
          failures += 1;
          return awsJsonError('ServiceUnavailableException', 503);
        }
        delivered.push(
          ...req.json<{ logEvents: { message: string }[] }>().logEvents.map((e) => e.message),
        );
      }
      return { body: {} };
    });
    let clock = 0;
    const sink = new CloudWatchLogSink(client, {
      logGroup: '/hos/test',
      logStream: 's',
      maxBackoffMs: 10,
      now: () => clock,
    });
    sink.write('{"n":1}');
    sink.write('{"n":2}');
    await sink.flush();
    expect(sink.stats()).toMatchObject({ buffered: 2, failedBatches: 1 });
    clock += 1_000;
    await sink.flush();
    clock += 1_000;
    await sink.flush();
    expect(sink.stats()).toMatchObject({ buffered: 0, sent: 2, failedBatches: 2 });
    expect(delivered).toEqual(['{"n":1}', '{"n":2}']); // once, in order
  });

  it('shutdown flushes within its deadline even while CloudWatch is down', async () => {
    double.handle(() => awsJsonError('ServiceUnavailableException', 503));
    const sink = new CloudWatchLogSink(client, { logGroup: '/hos/test', logStream: 's' });
    sink.write('{"n":1}');
    const started = Date.now();
    await sink.close(500);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe('OtlpTraceExporter (collector double)', () => {
  const span = (over: Partial<SpanRecord> = {}): SpanRecord => ({
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    parentSpanId: 'c'.repeat(16),
    name: 'GET /v1/organizations/:organizationId/users',
    kind: 'server',
    startTimeMs: 1_700_000_000_000,
    endTimeMs: 1_700_000_000_250,
    attributes: {
      'http.route': '/v1/organizations/:organizationId/users',
      'http.response.status_code': 200,
      'hos.request_id': 'r1',
      note: 'Bearer secret.token.value',
    },
    error: false,
    ...over,
  });

  it('posts OTLP/HTTP JSON with correlation IDs, route templates and redacted attributes', async () => {
    const exporter = new OtlpTraceExporter({
      endpoint: `${double.endpoint}/v1/traces`,
      serviceName: 'hos-api',
      resourceAttributes: { 'hos.cell_id': 'cell-1' },
    });
    exporter.record(span());
    await exporter.shutdown();
    const request = double.requests[0];
    expect(request?.url).toBe('/v1/traces');
    expect(request?.headers['content-type']).toBe('application/json');
    const body = request?.json<{
      resourceSpans: {
        resource: { attributes: { key: string; value: { stringValue?: string } }[] };
        scopeSpans: { spans: Record<string, unknown>[] }[];
      }[];
    }>();
    const sent = body?.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(sent).toMatchObject({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      parentSpanId: 'c'.repeat(16),
      kind: 2,
      startTimeUnixNano: '1700000000000000000',
      endTimeUnixNano: '1700000000250000000',
      status: { code: 1 },
    });
    expect(JSON.stringify(sent)).not.toContain('secret.token.value');
    expect(body?.resourceSpans[0]?.resource.attributes).toContainEqual({
      key: 'service.name',
      value: { stringValue: 'hos-api' },
    });
  });

  it('retries 503 with backoff, drops a batch on a non-retryable answer, and stays bounded', async () => {
    let calls = 0;
    double.handle(() => {
      calls += 1;
      return { status: calls === 1 ? 503 : 200 };
    });
    const exporter = new OtlpTraceExporter({
      endpoint: `${double.endpoint}/v1/traces`,
      serviceName: 'hos-api',
      sleep: () => Promise.resolve(),
      maxQueuedSpans: 2,
    });
    exporter.record(span());
    exporter.record(span({ spanId: 'd'.repeat(16) }));
    exporter.record(span({ spanId: 'e'.repeat(16) })); // beyond the queue bound
    await exporter.flush();
    expect(calls).toBe(2);
    expect(exporter.stats()).toMatchObject({ exported: 2, dropped: 1 });
    double.handle(() => ({ status: 400 }));
    exporter.record(span());
    await exporter.flush();
    expect(exporter.stats()).toMatchObject({ failedBatches: 1, dropped: 2 });
  });

  it('a hanging collector never blocks shutdown beyond its deadline', async () => {
    double.handle(() => ({ hang: true }));
    const exporter = new OtlpTraceExporter({
      endpoint: `${double.endpoint}/v1/traces`,
      serviceName: 'hos-api',
      timeoutMs: 200,
      maxRetries: 0,
    });
    exporter.record(span());
    const started = Date.now();
    await exporter.shutdown(1_000);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('Export loss is exposed as metrics', () => {
  it('collectors run on each scrape, so dropped lines are visible; a failing collector is counted', async () => {
    const metrics = new MetricsRegistry();
    const sink = new CloudWatchLogSink(client, {
      logGroup: '/hos/test',
      logStream: 'metrics',
      maxBufferedEvents: 2,
    });
    metrics.addCollector(() => {
      const stats = sink.stats();
      metrics.set('hos_log_export_lines', { state: 'dropped' }, stats.dropped);
    });
    metrics.addCollector(() => {
      throw new Error('collector failed');
    });
    for (let i = 0; i < 5; i += 1) sink.write(JSON.stringify({ msg: `line ${i}` }));
    const rendered = metrics.render();
    expect(rendered).toContain('hos_log_export_lines{state="dropped"} 3');
    expect(rendered).toContain('hos_metrics_collector_failures_total 1');
    await sink.close();
  });
});
