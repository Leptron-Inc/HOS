import { defineEvent, z } from '../../../kernel/public.js';
import { definePermissions } from '../../iam/public/permissions.js';

/** P7 public interface (F-15): permissions, data-request events and the participant registry. */
export const SECURITY_PERMISSIONS = definePermissions([
  {
    code: 'audit:read',
    description: 'Read audit records and verify the audit chain',
    scopes: ['organization'],
  },
  {
    code: 'compliance:data_request:read',
    description: 'Read data-protection requests',
    scopes: ['organization'],
  },
  {
    code: 'compliance:data_request:process',
    description:
      'Receive and process data-protection requests, and download access-request exports',
    scopes: ['organization'],
  },
  {
    // Closure item B: review of access requests before any personal data is exported.
    code: 'compliance:data_request:approve',
    description: 'Approve or reject data-protection access requests',
    scopes: ['organization'],
  },
]);

const id = z.string().uuid();
export const DataRequestReceived = defineEvent({
  type: 'compliance.data_request.received',
  version: 1,
  schema: z.strictObject({
    request_id: id,
    request_type: z.enum(['access', 'erasure']),
    subject_type: z.enum(['user', 'guest']),
    subject_id: id,
  }),
});
export const DataRequestModuleCompleted = defineEvent({
  type: 'compliance.data_request.module_completed',
  version: 1,
  schema: z.strictObject({ request_id: id, module: z.string() }),
});
export const DataRequestCompleted = defineEvent({
  type: 'compliance.data_request.completed',
  version: 1,
  schema: z.strictObject({ request_id: id }),
});

/**
 * Modules that hold personal data about a subject type declare themselves here; a data request
 * completes only when every participant reports completion (E-34).
 */
const participants = new Map<string, Set<string>>();
export function declareDataSubjectParticipant(
  module: string,
  subjectTypes: readonly string[],
): void {
  for (const type of subjectTypes) {
    const set = participants.get(type) ?? new Set<string>();
    set.add(module);
    participants.set(type, set);
  }
}
export function dataSubjectParticipants(subjectType: string): string[] {
  return [...(participants.get(subjectType) ?? [])].sort();
}

/**
 * Access-request exporters (closure item B). Every module that holds personal data about a subject
 * type supplies one, next to its erasure handler (E-34). An exporter reads ONLY its own tables, one
 * short transaction per page, and returns only the subject's own data (data minimization: no other
 * people's identifiers, no secrets, no internal correlation values). An access request whose
 * required modules do not all have an exporter fails; it is never marked completed.
 */
export interface DataSubjectExportPage {
  readonly records: readonly Record<string, unknown>[];
  /** Opaque cursor of the next page, or null when the module has no more data. */
  readonly next: string | null;
}
export interface DataSubjectExporter {
  readonly module: string;
  readonly subjectTypes: readonly string[];
  /** Runs under the request's tenant context and the export identity's grants. */
  exportPage(
    subjectType: string,
    subjectId: string,
    cursor: string | null,
  ): Promise<DataSubjectExportPage>;
}
