import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { createLocalJWKSet, createRemoteJWKSet, type JWTVerifyGetKey } from 'jose';
import type { ControlPlaneConfig } from '../config.js';
import type { OperatorPermission } from '../domain/permissions.js';
import { RegistryService, type Operator } from '../domain/registry.service.js';
import { OperatorTokenError, verifyOperatorToken } from './operator-token.js';
import { CONTROL_PLANE_CONFIG } from './tokens.js';

/**
 * Leptron operators authenticate with the Control Plane's identity issuer (map §1.2: Leptron
 * employees exist only in the Control Plane). Every route needs a verified token, fresh verified
 * MFA (Control Plane administration is privileged), an active operator grant and the route's
 * permission. Cell tokens are never accepted: their audience differs.
 */
export const PERMISSION = 'cp:permission';
export const RequirePermission = (permission: OperatorPermission) =>
  SetMetadata(PERMISSION, permission);
export const PUBLIC_ROUTE = 'cp:public';
export const PublicRoute = () => SetMetadata(PUBLIC_ROUTE, true);

export interface OperatorRequest extends Request {
  operator?: Operator;
}

@Injectable()
export class OperatorAuthGuard implements CanActivate {
  private readonly keys: JWTVerifyGetKey;

  constructor(
    private readonly reflector: Reflector,
    private readonly registry: RegistryService,
    @Inject(CONTROL_PLANE_CONFIG) private readonly config: ControlPlaneConfig,
  ) {
    this.keys =
      config.operator.jwks !== null
        ? createLocalJWKSet(config.operator.jwks)
        : createRemoteJWKSet(new URL(config.operator.jwksUrl ?? ''));
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, targets)) return true;
    const permission = this.reflector.getAllAndOverride<OperatorPermission | undefined>(
      PERMISSION,
      targets,
    );
    if (permission === undefined) throw new ForbiddenException(); // fail closed: undeclared route
    const request = context.switchToHttp().getRequest<OperatorRequest>();
    const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
      request.headers.authorization ?? '',
    );
    if (match === null) throw new UnauthorizedException();
    let subject: string;
    try {
      ({ subject } = await verifyOperatorToken(match[1] ?? '', this.keys, this.config.operator));
    } catch (error) {
      if (error instanceof OperatorTokenError && error.failure === 'mfa_required')
        throw new ForbiddenException({ code: 'mfa_required' });
      throw new UnauthorizedException();
    }
    const operator = await this.registry.operatorFor(subject);
    if (operator === null) throw new ForbiddenException({ code: 'no_operator_access' });
    if (!operator.permissions.includes(permission)) {
      throw new ForbiddenException({ code: 'permission_missing' });
    }
    request.operator = operator;
    return true;
  }
}
