import { randomBytes } from 'node:crypto';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { DocumentStorage, StorageContext } from './document-storage.js';

/**
 * P5 production document storage: Amazon S3 with SSE-KMS (closure item E; module map §5.1 P5
 * protection model). Creates no AWS resources: the bucket (private, versioned, TLS-only policy)
 * and the KMS key are provisioned separately (D-025).
 *
 * - Keys: `<prefix><organization>/<property|organization>/<256-bit random>`. The caller holds only
 *   the random part; the tenant part is always rebuilt from the verified storage context, so one
 *   tenant's reference can never address another tenant's object.
 * - Encryption: every object is written with SSE-KMS under the configured key, with an encryption
 *   context naming the organization and property (recorded in CloudTrail for each KMS use). Reads
 *   refuse an object that is not KMS-encrypted.
 * - Versioning and retention: HOS document versions are separate objects (append-only), never
 *   overwritten (conditional write). Deletion (P5 retention, export purge) removes every S3 version
 *   and delete marker of the object; S3 Object Lock, if configured, takes precedence and makes the
 *   delete fail (it is retried by the caller's job).
 * - Retries and timeouts: the client's (client-options.ts). Content, keys and signed URLs are never
 *   logged; errors carry only the AWS error name.
 */
export interface S3DocumentStorageOptions {
  readonly bucket: string;
  /** Empty or ending in '/'. */
  readonly prefix: string;
  readonly kmsKeyId: string;
}

const KEY = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class DocumentObjectNotFoundError extends Error {
  constructor() {
    super('document object not found');
    this.name = 'DocumentObjectNotFoundError';
  }
}

export class S3DocumentStorage implements DocumentStorage {
  readonly name = 's3-kms';

  constructor(
    private readonly client: S3Client,
    private readonly options: S3DocumentStorageOptions,
  ) {}

  async put(context: StorageContext, content: Buffer): Promise<string> {
    const key = randomBytes(32).toString('base64url');
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.options.bucket,
        Key: this.objectKey(context, key),
        Body: content,
        ContentLength: content.length,
        ContentType: 'application/octet-stream',
        ServerSideEncryption: 'aws:kms',
        SSEKMSKeyId: this.options.kmsKeyId,
        SSEKMSEncryptionContext: Buffer.from(JSON.stringify(encryptionContext(context))).toString(
          'base64',
        ),
        BucketKeyEnabled: true,
        ChecksumAlgorithm: 'SHA256',
        // Never overwrite an existing object (append-only versions).
        IfNoneMatch: '*',
      }),
    );
    return key;
  }

  async get(context: StorageContext, key: string): Promise<Buffer> {
    try {
      const result = await this.client.send(
        new GetObjectCommand({
          Bucket: this.options.bucket,
          Key: this.objectKey(context, key),
          ChecksumMode: 'ENABLED',
        }),
      );
      if (
        result.ServerSideEncryption !== 'aws:kms' &&
        result.ServerSideEncryption !== 'aws:kms:dsse'
      ) {
        throw new Error('document object is not KMS-encrypted');
      }
      if (result.Body === undefined) throw new DocumentObjectNotFoundError();
      return Buffer.from(await result.Body.transformToByteArray());
    } catch (error) {
      if (error instanceof Error && (error.name === 'NoSuchKey' || error.name === 'NotFound')) {
        throw new DocumentObjectNotFoundError();
      }
      throw error;
    }
  }

  /** Removes every version and delete marker of the object (idempotent). */
  async delete(context: StorageContext, key: string): Promise<void> {
    const objectKey = this.objectKey(context, key);
    let keyMarker: string | undefined;
    let versionMarker: string | undefined;
    for (;;) {
      const listed = await this.client.send(
        new ListObjectVersionsCommand({
          Bucket: this.options.bucket,
          Prefix: objectKey,
          ...(keyMarker !== undefined ? { KeyMarker: keyMarker } : {}),
          ...(versionMarker !== undefined ? { VersionIdMarker: versionMarker } : {}),
        }),
      );
      const objects = [...(listed.Versions ?? []), ...(listed.DeleteMarkers ?? [])]
        .filter((v) => v.Key === objectKey)
        .map((v) => ({
          Key: objectKey,
          ...(v.VersionId !== undefined ? { VersionId: v.VersionId } : {}),
        }));
      if (objects.length > 0) {
        const deleted = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.options.bucket,
            Delete: { Objects: objects, Quiet: true },
            ChecksumAlgorithm: 'SHA256',
          }),
        );
        if ((deleted.Errors ?? []).length > 0) {
          throw new Error(
            `document object deletion failed: ${deleted.Errors?.[0]?.Code ?? 'unknown'}`,
          );
        }
      }
      if (listed.IsTruncated !== true) return;
      keyMarker = listed.NextKeyMarker;
      versionMarker = listed.NextVersionIdMarker;
    }
  }

  private objectKey(context: StorageContext, key: string): string {
    if (!KEY.test(key)) throw new Error('invalid object key');
    if (
      !UUID.test(context.organizationId) ||
      (context.propertyId !== null && !UUID.test(context.propertyId))
    ) {
      throw new Error('invalid storage context');
    }
    return `${this.options.prefix}${context.organizationId}/${context.propertyId ?? 'organization'}/${key}`;
  }
}

function encryptionContext(context: StorageContext): Record<string, string> {
  return {
    hos_organization_id: context.organizationId,
    hos_property_id: context.propertyId ?? 'organization',
  };
}
