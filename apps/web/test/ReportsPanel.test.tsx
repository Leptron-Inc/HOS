import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ReportsPanel } from '../src/components/ReportsPanel';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const ORG = '0a100000-0000-7000-8000-00000000000a';
const PROP = '0a100000-0000-7000-8000-0000000000aa';
const prefix = `/api/v1/organizations/${ORG}/properties/${PROP}`;
const panel = (
  <ReportsPanel
    baseUrl="/api"
    token="t"
    organizationId={ORG}
    propertyId={PROP}
    businessDate="2027-05-10"
  />
);

const dashboard = {
  property_id: PROP,
  business_date: '2027-05-10',
  data_as_of: '2027-05-10T08:00:00.000Z',
  sections: {
    stays: { arrivals: 3, departures: 1, in_house: 7 },
    occupancy: { rooms_available: 20, rooms_occupied: 10, occupancy_pct: '50.00' },
    revenue: {
      currency: 'INR',
      room_revenue: '30000.00',
      total_revenue: '28000.00',
      adr: '3000.00',
      revpar: '1500.00',
    },
  },
  omitted: ['payments', 'housekeeping'],
};
const occupancy = {
  report: 'occupancy',
  from: '2027-05-04',
  to: '2027-05-10',
  currency: 'INR',
  warnings: [],
  data_as_of: '2027-05-10T08:00:00.000Z',
  kpi_versions: { occupancy_pct: 1 },
  columns: ['date', 'rooms_occupied', 'occupancy_pct'],
  rows: [{ date: '2027-05-10', rooms_occupied: 10, occupancy_pct: '50.00' }],
  totals: { date: 'total', rooms_occupied: 10, occupancy_pct: '50.00' },
};

describe('Reports panel', () => {
  it('shows the dashboard from the API, says what is not shown, and runs a report with totals', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        urls.push(url);
        if (url === `${prefix}/dashboards/property`) return json(dashboard);
        if (url === `${prefix}/reports/kpis`)
          return json({
            data: [{ code: 'adr', name: 'Average daily rate (ADR)', version: 1, definition: 'x' }],
          });
        if (url === `${prefix}/report-definitions`) return json({ data: [] });
        if (url.startsWith(`${prefix}/reports/occupancy?from=2027-05-04&to=2027-05-10`))
          return json(occupancy);
        return json({ code: 'not_found' }, 404);
      }),
    );
    render(panel);

    expect(await screen.findByText('50.00%')).toBeTruthy();
    expect(screen.getByText('3 / 1 / 7')).toBeTruthy();
    expect(screen.getByText(/Not shown \(no access\): payments, housekeeping/)).toBeTruthy();
    expect(screen.queryByText('Payments, net')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Run report' }));
    const table = await screen.findByRole('table', { name: 'Report' });
    expect(within(table).getByText('2027-05-10')).toBeTruthy();
    expect(within(table).getAllByText('50.00').length).toBeGreaterThanOrEqual(2); // row and total
    expect(screen.getByText(/occupancy pct v1/)).toBeTruthy();
    expect(screen.getByText(/Average daily rate \(ADR\)/)).toBeTruthy();
  });

  it('shows the API problem code and invents no figures when a report is refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === `${prefix}/dashboards/property`) return json(dashboard);
        if (url === `${prefix}/reports/kpis`) return json({ data: [] });
        if (url === `${prefix}/report-definitions`) return json({ data: [] });
        return json({ code: 'forbidden' }, 403);
      }),
    );
    render(panel);
    await screen.findByText('50.00%');
    fireEvent.click(screen.getByRole('button', { name: 'Run report' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('forbidden (403)'));
    expect(screen.queryByRole('table', { name: 'Report' })).toBeNull();
  });
});
