import { S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { awsClientOptions } from '../../src/kernel/aws/client-options.js';
import {
  DocumentObjectNotFoundError,
  S3DocumentStorage,
} from '../../src/modules/documents/s3-document-storage.js';
import {
  s3Error,
  startAwsDouble,
  TEST_CREDENTIALS,
  type AwsDouble,
} from '../support/aws-double.js';

/** Closure item E: the S3 + KMS adapter against a local S3 test double (not AWS). */
const ORG_A = '0a100000-0000-7000-8000-00000000000a';
const ORG_B = '0a100000-0000-7000-8000-00000000000b';
const PROP = '0a100000-0000-7000-8000-0000000000aa';
let double: AwsDouble;
let storage: S3DocumentStorage;
const objects = new Map<string, Buffer>();

beforeAll(async () => {
  double = await startAwsDouble();
  const client = new S3Client({
    ...awsClientOptions(
      {
        region: 'eu-west-1',
        endpoint: double.endpoint,
        maxAttempts: 2,
        connectTimeoutMs: 500,
        requestTimeoutMs: 1_000,
      },
      { credentials: TEST_CREDENTIALS },
    ),
    forcePathStyle: true,
  });
  storage = new S3DocumentStorage(client, {
    bucket: 'hos-test-documents',
    prefix: 'cell-1/',
    kmsKeyId: 'alias/hos-test',
  });
});
afterAll(async () => {
  await double.close();
});
beforeEach(() => {
  double.requests.length = 0;
  objects.clear();
  double.handle((req) => {
    const url = new URL(req.url, 'http://x');
    const key = decodeURIComponent(url.pathname.replace(/^\/hos-test-documents\//, ''));
    if (req.method === 'PUT') {
      objects.set(key, req.body);
      return { status: 200, headers: { etag: '"e"', 'x-amz-server-side-encryption': 'aws:kms' } };
    }
    if (req.method === 'GET' && url.searchParams.has('versions')) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const found = [...objects.keys()].filter((k) => k.startsWith(prefix));
      return {
        headers: { 'content-type': 'application/xml' },
        body: `<?xml version="1.0"?><ListVersionsResult><IsTruncated>false</IsTruncated>${found
          .map(
            (k) =>
              `<Version><Key>${k}</Key><VersionId>v1</VersionId></Version><DeleteMarker><Key>${k}</Key><VersionId>dm1</VersionId></DeleteMarker>`,
          )
          .join('')}</ListVersionsResult>`,
      };
    }
    if (req.method === 'POST' && url.searchParams.has('delete')) {
      for (const m of req.body.toString('utf8').matchAll(/<Key>([^<]+)<\/Key>/g))
        objects.delete(m[1] ?? '');
      return {
        headers: { 'content-type': 'application/xml' },
        body: '<?xml version="1.0"?><DeleteResult></DeleteResult>',
      };
    }
    if (req.method === 'GET') {
      const content = objects.get(key);
      if (content === undefined) return s3Error('NoSuchKey', 404);
      return {
        headers: {
          'x-amz-server-side-encryption': 'aws:kms',
          'content-length': String(content.length),
        },
        body: content,
      };
    }
    return { status: 400 };
  });
});

describe('S3DocumentStorage (test double)', () => {
  it('writes with SSE-KMS, an encryption context, a checksum and no overwrite; keys are tenant-prefixed and opaque', async () => {
    const key = await storage.put(
      { organizationId: ORG_A, propertyId: PROP },
      Buffer.from('content-a'),
    );
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const put = double.requests.find((r) => r.method === 'PUT');
    expect(put?.url.split('?')[0]).toBe(`/hos-test-documents/cell-1/${ORG_A}/${PROP}/${key}`);
    expect(put?.headers['x-amz-server-side-encryption']).toBe('aws:kms');
    expect(put?.headers['x-amz-server-side-encryption-aws-kms-key-id']).toBe('alias/hos-test');
    expect(put?.headers['x-amz-server-side-encryption-bucket-key-enabled']).toBe('true');
    expect(put?.headers['if-none-match']).toBe('*');
    expect(put?.headers['x-amz-checksum-sha256']).toBeDefined();
    const context = JSON.parse(
      Buffer.from(String(put?.headers['x-amz-server-side-encryption-context']), 'base64').toString(
        'utf8',
      ),
    ) as unknown;
    expect(context).toEqual({ hos_organization_id: ORG_A, hos_property_id: PROP });
    expect(String(put?.headers.authorization)).toMatch(/^AWS4-HMAC-SHA256 /); // signed by the SDK
    expect((await storage.get({ organizationId: ORG_A, propertyId: PROP }, key)).toString()).toBe(
      'content-a',
    );
  });

  it("another tenant's context can never address the object", async () => {
    const key = await storage.put({ organizationId: ORG_A, propertyId: null }, Buffer.from('a'));
    await expect(
      storage.get({ organizationId: ORG_B, propertyId: null }, key),
    ).rejects.toBeInstanceOf(DocumentObjectNotFoundError);
    await expect(
      storage.get({ organizationId: ORG_A, propertyId: null }, '../../etc/passwd'),
    ).rejects.toThrow('invalid object key');
    await expect(
      storage.get({ organizationId: 'not-a-uuid', propertyId: null }, key),
    ).rejects.toThrow('invalid storage context');
  });

  it('refuses to return an object that is not KMS-encrypted', async () => {
    const key = await storage.put({ organizationId: ORG_A, propertyId: null }, Buffer.from('a'));
    double.handle(() => ({ headers: { 'x-amz-server-side-encryption': 'AES256' }, body: 'a' }));
    await expect(storage.get({ organizationId: ORG_A, propertyId: null }, key)).rejects.toThrow(
      'not KMS-encrypted',
    );
  });

  it('delete removes every version and delete marker, and is idempotent', async () => {
    const key = await storage.put({ organizationId: ORG_A, propertyId: null }, Buffer.from('a'));
    await storage.delete({ organizationId: ORG_A, propertyId: null }, key);
    const deleteRequest = double.requests.find((r) => r.method === 'POST');
    const body = deleteRequest?.body.toString('utf8') ?? '';
    expect(body).toContain('<VersionId>v1</VersionId>');
    expect(body).toContain('<VersionId>dm1</VersionId>');
    await expect(
      storage.get({ organizationId: ORG_A, propertyId: null }, key),
    ).rejects.toBeInstanceOf(DocumentObjectNotFoundError);
    await storage.delete({ organizationId: ORG_A, propertyId: null }, key); // nothing left: no error
  });

  it('retries a server error within the attempt bound, then fails without leaking request data', async () => {
    let calls = 0;
    double.handle(() => {
      calls += 1;
      return s3Error('InternalError', 500);
    });
    const error = await storage
      .put({ organizationId: ORG_A, propertyId: null }, Buffer.from('secret-content'))
      .catch((e: unknown) => e);
    expect(calls).toBe(2); // maxAttempts
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain('secret-content');
  });

  it('times out a hanging request', async () => {
    double.handle(() => ({ hang: true }));
    const started = Date.now();
    await expect(
      storage.get({ organizationId: ORG_A, propertyId: null }, 'A'.repeat(43)),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
