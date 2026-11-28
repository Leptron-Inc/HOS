import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import type { Response } from 'express';
import { RegistryError } from '../domain/registry.service.js';

/** JSON errors with stable codes; internal errors never expose details. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (error instanceof RegistryError) {
      response.status(error.status).json({ code: error.code });
      return;
    }
    if (error instanceof HttpException) {
      const body = error.getResponse();
      const code =
        typeof body === 'object' && 'code' in body
          ? String(body.code)
          : error.name.replace(/Exception$/, '').toLowerCase();
      response.status(error.getStatus()).json({ code });
      return;
    }
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'request_failed',
        error_class: error instanceof Error ? error.name : 'unknown',
      }),
    );
    response.status(500).json({ code: 'internal_error' });
  }
}
