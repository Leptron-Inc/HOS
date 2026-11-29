import { Body, Controller, Get, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { etag, parse, text, uuid, z } from '../../../kernel/public.js';
import type { ReportCell, ReportResult } from '../../../modules/reports/public/index.js';
import { PlatformServices } from '../../platform-services.js';
import { idempotentRequest, requiredVersion, sendWrite } from '../http-helpers.js';
import { TenantRoute } from '../route-scope.js';

const date = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const Range = z.strictObject({
  from: date(),
  to: date(),
  format: z.enum(['json', 'csv']).default('json'),
});
const Format = z.strictObject({ format: z.enum(['json', 'csv']).default('json') });
const Definition = z.strictObject({
  name: text(100),
  report: z.enum(['occupancy', 'revenue', 'payments', 'housekeeping', 'guests']),
  period_days: z.number().int().min(1).max(366),
  period_end: z.enum(['today', 'yesterday']).default('today'),
});

/** Spreadsheet programs run text starting with these as formulas; numbers are left alone. */
function csvCell(value: ReportCell): string {
  if (value === null) return '';
  let out = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(out) && !/^-?\d+(\.\d+)?$/.test(out))
    out = `'${out}`;
  return /[",\r\n]/.test(out) ? `"${out.replaceAll('"', '""')}"` : out;
}

export function reportCsv(report: ReportResult): string {
  const lines = [report.columns.map(csvCell).join(',')];
  for (const row of report.rows)
    lines.push(report.columns.map((c) => csvCell(row[c] ?? null)).join(','));
  lines.push(report.columns.map((c) => csvCell(report.totals[c] ?? null)).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/** M9 API (module map M9: /v1/reports, /v1/dashboards), property-scoped. */
@Controller('v1/organizations/:organizationId/properties/:propertyId')
export class ReportsController {
  constructor(private readonly services: PlatformServices) {}

  @Get('reports/kpis')
  @TenantRoute('property')
  kpis() {
    return { data: this.services.reports.kpis() };
  }

  @Get('dashboards/property')
  @TenantRoute('property')
  dashboard(@Param('propertyId') propertyId: string) {
    return this.services.reports.dashboard(propertyId);
  }

  @Get('reports/:report')
  @TenantRoute('property')
  async report(
    @Param('propertyId') propertyId: string,
    @Param('report') name: string,
    @Query() query: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const report = parse(
      z.enum(['occupancy', 'revenue', 'payments', 'housekeeping', 'guests']),
      name,
    );
    const q = parse(Range, query);
    return this.deliver(
      response,
      await this.services.reports.run(report, propertyId, q.from, q.to),
      q.format,
    );
  }

  @Get('report-definitions')
  @TenantRoute('property')
  async definitions(@Param('propertyId') propertyId: string, @Query() query: unknown) {
    const q = parse(
      z.strictObject({ include_archived: z.enum(['true', 'false']).default('false') }),
      query,
    );
    return {
      data: await this.services.reports.listDefinitions(propertyId, q.include_archived === 'true'),
    };
  }

  @Post('report-definitions')
  @TenantRoute('property')
  async createDefinition(
    @Param('propertyId') propertyId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(Definition, body);
    return sendWrite(
      response,
      await this.services.reports.createDefinition(propertyId, input, idempotentRequest(request)),
    );
  }

  @Post('report-definitions/:definitionId/archive')
  @TenantRoute('property')
  async archive(
    @Param('propertyId') propertyId: string,
    @Param('definitionId') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    parse(z.strictObject({ id: uuid() }), { id });
    const view = await this.services.reports.archiveDefinition(
      propertyId,
      id,
      requiredVersion(request),
    );
    response.status(200).setHeader('ETag', etag(view.version));
    return view;
  }

  @Get('report-definitions/:definitionId/run')
  @TenantRoute('property')
  async run(
    @Param('propertyId') propertyId: string,
    @Param('definitionId') id: string,
    @Query() query: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    parse(z.strictObject({ id: uuid() }), { id });
    const q = parse(Format, query);
    return this.deliver(
      response,
      await this.services.reports.runDefinition(propertyId, id),
      q.format,
    );
  }

  private deliver(response: Response, report: ReportResult, format: 'json' | 'csv'): unknown {
    if (format === 'json') return report;
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="${report.report}-${report.from}-${report.to}.csv"`,
    );
    return reportCsv(report);
  }
}
