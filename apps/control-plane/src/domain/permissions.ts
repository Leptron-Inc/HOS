/**
 * Control Plane permissions (map §1.2: `cp:*` permissions are evaluated only in the Control Plane;
 * C1 `cp:customer:manage`, C2 `cp:property:provision`). Read, operator and audit permissions are
 * provisional names until the Control Plane identity specification exists.
 */
export const OPERATOR_PERMISSIONS = [
  'cp:customer:read',
  'cp:customer:manage',
  'cp:property:provision',
  'cp:operator:manage',
  'cp:audit:read',
] as const;
export type OperatorPermission = (typeof OPERATOR_PERMISSIONS)[number];

export function isOperatorPermission(value: string): value is OperatorPermission {
  return (OPERATOR_PERMISSIONS as readonly string[]).includes(value);
}
