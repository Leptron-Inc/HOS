import { randomUUID } from 'node:crypto';
import { importJWK, SignJWT } from 'jose';
import type { ControlPlaneConfig } from '../config.js';

/**
 * Calls a cell's provisioning API (CX-15) as the Control Plane provisioning identity: each call
 * carries a fresh ES256 token (2 minutes) for that cell's audience, and the Control Plane's
 * correlation ID so both planes' audit records can be linked (map §1.2). The cell is the authority
 * on validation; its problem code is returned to the caller.
 */
export interface CellResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
  /** `cell.<problem code>`, `cell.unreachable` or null on success. */
  readonly errorCode: string | null;
}

export class CellClient {
  private signingKey: CryptoKey | Uint8Array | undefined;

  constructor(
    private readonly config: ControlPlaneConfig,
    private readonly timeoutMs = 10_000,
  ) {}

  cellIds(): string[] {
    return this.config.cells.map((c) => c.id);
  }

  async put(
    cellId: string,
    path: string,
    body: unknown,
    correlationId: string,
  ): Promise<CellResponse> {
    const cell = this.config.cells.find((c) => c.id === cellId);
    if (cell === undefined) return { status: 0, body: {}, errorCode: 'cell.unknown' };
    this.signingKey ??= await importJWK(this.config.provisioning.key.privateJwk, 'ES256');
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: this.config.provisioning.key.kid, typ: 'JWT' })
      .setIssuer(this.config.provisioning.issuer)
      .setSubject(this.config.provisioning.subject)
      .setAudience(cell.audience)
      .setIssuedAt()
      .setExpirationTime('2m')
      .setJti(randomUUID())
      .sign(this.signingKey);
    try {
      const response = await fetch(new URL(path, cell.url), {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'x-correlation-id': correlationId,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await response.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
      } catch {
        parsed = {};
      }
      const code =
        typeof parsed.code === 'string' && /^[a-z][a-z0-9_.]{0,100}$/.test(parsed.code)
          ? parsed.code
          : 'error';
      return {
        status: response.status,
        body: parsed,
        errorCode: response.ok ? null : `cell.${code}`,
      };
    } catch {
      return { status: 0, body: {}, errorCode: 'cell.unreachable' };
    }
  }
}
