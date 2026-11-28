# AWS adapters: configuration and IAM permissions

**Status:** implemented and tested against local test doubles only. **No AWS resource was created, called or validated.** Every resource named here must be provisioned separately, after founder approval of AWS spending (D-025).

Each adapter is **off by default**. When an adapter is selected, `AWS_REGION` is required. Credentials come from the AWS SDK default provider chain: in production, the ECS task role or EC2 instance role. HOS never configures, stores or logs access keys.

## Shared client settings

All clients use the AWS SDK v3 at 3.1178.0, pinned. The four packages are `@aws-sdk/client-s3`, `client-sqs`, `client-secrets-manager` and `client-cloudwatch-logs`. Settings come from `src/kernel/aws/client-options.ts`.

| Setting | Default | Notes |
|---|---|---|
| `AWS_MAX_ATTEMPTS` | 3 | The SDK's standard retry mode: exponential backoff with jitter. It retries throttling, 5xx responses and network errors. |
| `AWS_CONNECT_TIMEOUT_MS` | 2000 | |
| `AWS_REQUEST_TIMEOUT_MS` | 10000 | `throwOnRequestTimeout` is enabled. Without it, the SDK only logs a warning and keeps waiting. A test found this defect. |
| `HOS_AWS_ENDPOINT_URL` | (none) | Use it for a VPC endpoint or a local test double. In production it must be https. |

No SDK logger is configured, so credentials, signed requests, signed URLs and payloads are never logged. Adapter errors carry only the AWS error name.

## E. Documents: S3 with SSE-KMS (`HOS_DOCUMENT_STORAGE=s3`)

**Code:** `src/modules/documents/s3-document-storage.ts`.

| Variable | Example |
|---|---|
| `S3_DOCUMENT_BUCKET` | `hos-<cell>-documents` |
| `S3_DOCUMENT_PREFIX` | `documents/`, which may be empty |
| `S3_DOCUMENT_KMS_KEY_ID` | A key ARN or alias of a customer-managed key |

**Behaviour:**
- **Object keys** have the form `<prefix><organization>/<property or "organization">/<256-bit random>`. The tenant part is always rebuilt from the verified storage context. A caller never supplies it.
- **Writes** use:
  - SSE-KMS with an S3 Bucket Key;
  - an encryption context (`hos_organization_id`, `hos_property_id`);
  - a SHA-256 checksum;
  - `If-None-Match: *`, so no object is ever overwritten.
- **Reads** refuse an object that is not KMS-encrypted.
- **Deletes** remove every version and every delete marker of the object.
- **Versioning:** HOS document versions are separate objects. S3 versioning is still expected on the bucket for recovery.

**Required bucket setup (not created by HOS):**
- Block Public Access on.
- Versioning on.
- Default encryption SSE-KMS with the same key.
- A bucket policy that denies non-TLS access (`aws:SecureTransport`) and puts without `aws:kms`.
- An S3 Object Lock or retention configuration only if legal retention requires it (U-013). Object Lock makes retention deletes fail until the lock expires. The P5 retention job retries them.

**IAM policy for the API and worker task roles:**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion", "s3:DeleteObject", "s3:DeleteObjectVersion"],
      "Resource": "arn:aws:s3:::hos-<cell>-documents/<prefix>*" },
    { "Effect": "Allow", "Action": "s3:ListBucketVersions",
      "Resource": "arn:aws:s3:::hos-<cell>-documents",
      "Condition": { "StringLike": { "s3:prefix": "<prefix>*" } } },
    { "Effect": "Allow", "Action": ["kms:GenerateDataKey", "kms:Decrypt"],
      "Resource": "<document key ARN>",
      "Condition": { "StringEquals": { "kms:ViaService": "s3.<region>.amazonaws.com" } } }
  ]
}
```

**Open items:**
- The module map's separate key for sensitive document classes is not implemented. The storage interface does not receive the document class, so one key is used.
- Presigned URLs are not used. Downloads are streamed through the API.

## F. Queues: SQS FIFO (`HOS_QUEUE_ADAPTER=sqs`)

**Code:** `src/kernel/queue/sqs-queue.ts`.

| Variable | Example |
|---|---|
| `SQS_QUEUE_URL_PREFIX` | `https://sqs.<region>.amazonaws.com/<account>/hos-<cell>-` |
| `SQS_WAIT_TIME_SECONDS` | 1 (long polling, range 0–20) |

**Queues:**
- Each consumer has one FIFO queue: `<prefix><subscriber name with '.' replaced by '-'>.fifo`. Examples: `hos-<cell>-iam-data_request_erasure.fifo` and `hos-<cell>-security-data_request_completion.fifo`. The full list is the registered subscriptions (`CONSUMER_GRANTS` in `worker-runtime.ts` plus module subscriptions).
- Queue settings:
  - FIFO;
  - content-based deduplication **off**, because HOS sends explicit deduplication IDs;
  - SSE-SQS or SSE-KMS;
  - a visibility timeout at least as long as the worker's consumer visibility (30 s by default).
- Give each queue a redrive policy to a FIFO dead-letter queue, with `maxReceiveCount` **greater** than the application's maximum receives. The application dead-letters into `eventing.dead_letter`, where entries are replayable and audited. The SQS dead-letter queue is only a backstop.

**Semantics:**
- **At least once.** The relay sends inside its transaction, with the outbox rows locked, and marks them published afterwards. A crash causes a re-send. Two relays never send the same row at once.
- **Deduplication.** The deduplication ID is SHA-256 of the queue name and the event ID. SQS drops re-sends within its 5-minute window. Later duplicates are absorbed by the consumer inbox. A dead-letter replay uses its own ID (`replay-<dead letter id>`).
- **Ordering.** `MessageGroupId` is the event's ordering key.
- **Retries.** `release` changes the message's visibility, for backoff. The application reads SQS's `ApproximateReceiveCount`.

**IAM policy for the worker task role:**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow",
      "Action": ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"],
      "Resource": "arn:aws:sqs:<region>:<account>:hos-<cell>-*" },
    { "Effect": "Allow", "Action": ["kms:GenerateDataKey", "kms:Decrypt"], "Resource": "<queue key ARN, if SSE-KMS>" }
  ]
}
```

**Note:** while the relay sends to SQS, its database transaction stays open. The transaction is bounded by the batch size (100) and the SDK timeouts.

## G. Connector secrets: Secrets Manager (`HOS_SECRET_STORE=aws`)

**Code:** `src/modules/integration/aws-secret-store.ts`.

| Variable | Example |
|---|---|
| `SECRETS_MANAGER_NAME_PREFIX` | `hos/<cell>/connectors/` |
| `SECRETS_MANAGER_KMS_KEY_ID` | Optional customer-managed key |
| `SECRETS_MANAGER_RECOVERY_WINDOW_DAYS` | 7 (range 7–30) |

**Behaviour:**
- **Secret names** have the form `<prefix><organization>/<random reference>`.
- **Tenant tables** store only `aws-sm:<reference>`. The organization part of the name is rebuilt from the verified context.
- **Rotation** is compatible: reads always take the `AWSCURRENT` stage, and `replace` writes a new current version, so the stored reference never changes. A Secrets Manager rotation Lambda can also be attached to a secret.
- **No plaintext persistence.** HOS never caches or persists plaintext. Values exist only in memory, for the call that needs them.

**Error mapping:**

| Condition | Error |
|---|---|
| Missing secret | `SecretNotFoundError` |
| Missing permission, or KMS denial | `SecretAccessDeniedError` |
| Throttling, timeout or outage (after the SDK's retries) | `DependencyUnavailableError`, which becomes HTTP 503 with `Retry-After` |
| Malformed value | `SecretValueInvalidError` |

**IAM policy for the API and worker task roles:**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow",
      "Action": ["secretsmanager:CreateSecret", "secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue", "secretsmanager:DeleteSecret"],
      "Resource": "arn:aws:secretsmanager:<region>:<account>:secret:hos/<cell>/connectors/*" },
    { "Effect": "Allow", "Action": ["kms:GenerateDataKey", "kms:Decrypt"], "Resource": "<secrets key ARN>",
      "Condition": { "StringEquals": { "kms:ViaService": "secretsmanager.<region>.amazonaws.com" } } }
  ]
}
```

## H. Logs to CloudWatch, and OTLP trace export

**CloudWatch Logs** (`HOS_LOG_SINK=cloudwatch`). **Code:** `src/kernel/observability/cloudwatch-log-sink.ts`.

| Variable | Notes |
|---|---|
| `CLOUDWATCH_LOG_GROUP` | Provisioned separately, with its retention set (U-013). |
| `CLOUDWATCH_LOG_STREAM` | The process appends `/<api or worker>-<pid>`. The stream is created on first use. |

**Behaviour:**
- **Content:** the lines are the Logger's already-redacted JSON, including the request, correlation and trace IDs.
- **Non-blocking and bounded:** at most 10,000 lines are buffered. Extra lines are dropped and counted. stdout always receives every line.
- **Batching** stays within the PutLogEvents limits.
- **Retries:** a failed batch is put back in order and retried with capped backoff.
- **Shutdown** flushes the buffer, with a deadline.

**IAM policy for the API and worker task roles:**
```json
{ "Version": "2012-10-17",
  "Statement": [ { "Effect": "Allow", "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
                   "Resource": "arn:aws:logs:<region>:<account>:log-group:<group>:log-stream:*" } ] }
```

**Traces** (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, for example the AWS Distro for OpenTelemetry collector at `http://localhost:4318/v1/traces` outside production). **Code:** `src/kernel/observability/otlp-trace-exporter.ts`.

**Behaviour:**
- **Format:** OTLP/HTTP with the JSON encoding. No dependency was added.
- **What is recorded:** one server span per HTTP request:
  - its trace ID and span ID are the propagated `traceparent`;
  - its name uses the route template only, never path values or a query string;
  - its attributes are the method, route, status and HOS request ID, and they pass through the logger's redaction.
- **Sampling:** `OTEL_TRACES_SAMPLE_RATIO`, or the incoming sampled flag.
- **Limits:** the queue is bounded; each request has a timeout; 429 and 5xx responses are retried; shutdown flushes with a deadline.
- **Not covered:** database and outbound HTTP spans are not instrumented, and the collector is not provisioned.

## How these adapters were tested

The real SDK clients ran against local HTTP test doubles (`test/support/aws-double.ts`). That exercises:
- request serialization and SigV4 signing;
- the SDK's retries and timeouts, and the MD5 checks on SQS messages;
- error parsing.

The tests are:
- unit: `test/unit/aws-*.test.ts` and `test/unit/observability-export.test.ts`;
- integration: `test/integration/sqs-outbox.integration.test.ts`, which runs the real outbox relay, consumers, inbox and PostgreSQL over the SQS double.

**Not tested:**
- **Real AWS behaviour:** IAM policies, KMS key policies and encryption contexts, S3 Object Lock, SQS FIFO deduplication windows and redrive, Secrets Manager rotation, CloudWatch quotas.
- **Collectors:** no real OTLP collector was used.
