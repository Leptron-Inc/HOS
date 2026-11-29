import { Body, Controller, Get, Param, Patch, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { etag, parse, text, uuid, z } from '../../../kernel/public.js';
import { CONSENT_CHANNELS, CONSENT_PURPOSES } from '../../../modules/crm/public/index.js';
import { PlatformServices } from '../../platform-services.js';
import { idempotentRequest, queryString, requiredVersion, sendWrite } from '../http-helpers.js';
import { TenantRoute } from '../route-scope.js';

const email = () =>
  z
    .string()
    .max(254)
    .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'an email address');
const phone = () => z.string().regex(/^\+[1-9][0-9]{6,14}$/, 'E.164, for example +919812345678');
const pastDate = () =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(
      (d) =>
        !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && d <= new Date().toISOString().slice(0, 10),
      'a past date',
    );
const preferences = () =>
  z
    .record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.string().max(200))
    .refine((v) => Object.keys(v).length <= 30, 'at most 30 preferences');
const optional = {
  email: email().nullable().optional(),
  phone: phone().nullable().optional(),
  nationality: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .nullable()
    .optional(),
  date_of_birth: pastDate().nullable().optional(),
  language: z
    .string()
    .regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
    .nullable()
    .optional(),
  notes: text(2000).nullable().optional(),
  preferences: preferences().optional(),
};
export const GuestCreate = z.strictObject({
  given_name: text(100),
  family_name: text(100),
  ...optional,
});
const Update = z.strictObject({
  given_name: text(100).optional(),
  family_name: text(100).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  ...optional,
});
const Consent = z.strictObject({
  purpose: z.enum(CONSENT_PURPOSES),
  channel: z.enum(CONSENT_CHANNELS),
  status: z.enum(['granted', 'withdrawn']),
  source: z.enum(['staff', 'guest', 'import']).default('staff'),
  jurisdiction_basis: text(200).nullable().default(null),
});
const Merge = z.strictObject({
  merged_guest_id: uuid(),
  merged_version: z.number().int().min(1),
  reason: text(500),
});

/** B3 API (module map B3: /v1/guests, consents, duplicates, merge, stays). Organization-scoped. */
@Controller('v1/organizations/:organizationId/guests')
export class GuestsController {
  constructor(private readonly services: PlatformServices) {}

  @Get()
  @TenantRoute('organization')
  async search(@Req() request: Request) {
    const q = parse(
      z.strictObject({
        q: text(100).optional(),
        email: email().optional(),
        phone: phone().optional(),
      }),
      {
        ...(queryString(request, 'q') !== undefined ? { q: queryString(request, 'q') } : {}),
        ...(queryString(request, 'email') !== undefined
          ? { email: queryString(request, 'email') }
          : {}),
        ...(queryString(request, 'phone') !== undefined
          ? { phone: queryString(request, 'phone') }
          : {}),
      },
    );
    return {
      data: await this.services.guests.search({
        text: q.q ?? null,
        email: q.email ?? null,
        phone: q.phone ?? null,
      }),
    };
  }

  @Post()
  @TenantRoute('organization')
  async create(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return sendWrite(
      response,
      await this.services.guests.create(parse(GuestCreate, body), idempotentRequest(request)),
    );
  }

  @Get(':guestId')
  @TenantRoute('organization')
  async get(@Param('guestId') guestId: string, @Res({ passthrough: true }) response: Response) {
    const view = await this.services.guests.get(guestId);
    response.setHeader('ETag', etag(view.version));
    response.setHeader('Cache-Control', 'no-store');
    return view;
  }

  @Patch(':guestId')
  @TenantRoute('organization')
  async update(
    @Param('guestId') guestId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const view = await this.services.guests.update(
      guestId,
      requiredVersion(request),
      parse(Update, body),
    );
    response.setHeader('ETag', etag(view.version));
    return view;
  }

  @Get(':guestId/consents')
  @TenantRoute('organization')
  consents(@Param('guestId') guestId: string) {
    return this.services.guests.consents(guestId);
  }

  @Post(':guestId/consents')
  @TenantRoute('organization')
  async recordConsent(
    @Param('guestId') guestId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return sendWrite(
      response,
      await this.services.guests.recordConsent(
        guestId,
        parse(Consent, body),
        idempotentRequest(request),
      ),
    );
  }

  @Get(':guestId/duplicates')
  @TenantRoute('organization')
  async duplicates(@Param('guestId') guestId: string) {
    return { data: await this.services.guests.duplicates(guestId) };
  }

  /** Merge another profile into this one. If-Match carries this (surviving) profile's version. */
  @Post(':guestId/merge')
  @TenantRoute('organization')
  async merge(
    @Param('guestId') guestId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(Merge, body);
    const view = await this.services.guests.merge(guestId, {
      merged_id: input.merged_guest_id,
      survivor_version: requiredVersion(request),
      merged_version: input.merged_version,
      reason: input.reason,
    });
    response.status(200).setHeader('ETag', etag(view.version));
    return view;
  }

  @Get(':guestId/stays')
  @TenantRoute('organization')
  async stays(@Param('guestId') guestId: string) {
    return { data: await this.services.guests.stays(guestId) };
  }
}
