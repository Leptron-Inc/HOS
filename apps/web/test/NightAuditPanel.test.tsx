import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NightAuditPanel } from '../src/components/NightAuditPanel';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const ORG = '0a100000-0000-7000-8000-00000000000a';
const PROP = '0a100000-0000-7000-8000-0000000000aa';
const prefix = `/api/v1/organizations/${ORG}/properties/${PROP}/front-desk`;

const arrival = {
  reservation_id: 'res-1',
  confirmation_code: 'K7M2Q9XP',
  arrival: '2027-05-01',
  departure: '2027-05-03',
  guest: { display_name: 'Asha Menon' },
  room_type: { name: 'Deluxe' },
  room: null,
  balance: null,
};

const recon = {
  basis: 'live',
  currencies: [
    {
      currency: 'INR',
      room_revenue: '15000.0000',
      other_charges: '700.0000',
      allowances: '-200.0000',
      adjustments: '0.0000',
      net_revenue: '15500.0000',
      payments_posted: '2000.0000',
      refunds_posted: '0.0000',
    },
  ],
  postings: [],
  payments_received: [{ currency: 'INR', captured: '2000.0000', refunded: '0.0000' }],
  outstanding_balances: [{ currency: 'INR', amount: '9000.0000', folios: 2 }],
  discrepancies: [],
  taxes: { status: 'not_available', note: 'Tax is not built.' },
  outlet_revenue: { status: 'not_integrated', note: 'No outlet integration.' },
};
const mismatch = {
  code: 'payment_postings_mismatch',
  severity: 'blocker',
  title: 'Payments captured do not match folio payment postings',
  detail: 'INR: 2000.0000 recorded by payments, 0.0000 on the folios.',
  count: 1,
  records: [],
  resolution: 'Wait for the postings to finish and check again.',
  resolved_by: 'override',
  overridable: true,
};
const base = {
  business_date: '2027-05-01',
  calendar_date: '2027-05-02',
  mode: 'business_day',
  days_behind_calendar: 1,
  next_business_date: '2027-05-02',
  can_close: true,
  blockers: [],
  arrivals_pending: [],
  departures_overdue: [],
  in_house: 4,
  balances_open: 1,
  time_zone: 'Asia/Kolkata',
  audit_state: 'ready',
  exceptions: [],
  reconciliation: recon,
  last_run: null,
};

function setup(
  status: Record<string, unknown>,
  options: {
    closeStatus?: number;
    closeCode?: string;
    runs?: unknown[];
    snapshot?: Record<string, unknown>;
    closed?: Record<string, unknown>;
  } = {},
) {
  const posts: unknown[] = [];
  const changed = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (url === `${prefix}/night-audit/close` && init?.method === 'POST') {
        posts.push(JSON.parse(init.body as string));
        if (options.closeStatus !== undefined && options.closeStatus >= 400)
          return json({ code: options.closeCode }, options.closeStatus);
        return json(
          {
            closed_date: '2027-05-01',
            next_business_date: '2027-05-02',
            no_shows_marked: 1,
            ...(options.closed ?? {}),
          },
          201,
        );
      }
      if (url === `${prefix}/night-audit/runs`) return json({ data: options.runs ?? [] });
      if (url.startsWith(`${prefix}/night-audit/days/`) && url.endsWith('/snapshot'))
        return json({
          business_date: '2027-04-30',
          checksum: 'a'.repeat(64),
          checksum_valid: true,
          postings_unchanged: true,
          ...(options.snapshot ?? {}),
        });
      if (url === `${prefix}/night-audit`) return json({ ...base, ...status });
      if (url === `${prefix}/night-audit/days`)
        return json({
          data: [
            {
              business_date: '2027-05-02',
              status: 'open',
              opened_at: '2027-05-01T20:00:00Z',
              closed_at: null,
              summary: null,
            },
            {
              business_date: '2027-04-30',
              status: 'closed',
              opened_at: '2027-04-29T20:00:00Z',
              closed_at: '2027-05-01T02:10:00Z',
              summary: {
                no_shows_marked: 2,
                in_house_after_close: 4,
                postings: [{ currency: 'INR', kind: 'room_charge', amount: '20000.0000' }],
                payments: [{ currency: 'INR', captured: '12000.0000', refunded: '0.0000' }],
              },
            },
          ],
        });
      return json({ code: 'not_found' }, 404);
    }),
  );
  render(
    <NightAuditPanel
      baseUrl="/api"
      token="t"
      organizationId={ORG}
      propertyId={PROP}
      open={vi.fn()}
      dateChanged={changed}
    />,
  );
  return { posts, changed };
}

describe('Night audit panel', () => {
  it('shows the business date, how far it is from the calendar, and the closed days with their figures', async () => {
    setup({});
    expect(await screen.findByText('2027-05-01', { selector: 'dd' })).toBeDefined();
    expect(screen.getByText('1 day behind the calendar')).toBeDefined();
    const closed = screen.getByRole('table', { name: 'Closed days' });
    expect(within(closed).getByText('2027-04-30')).toBeDefined();
    expect(within(closed).getByText('INR 20,000.00')).toBeDefined();
    expect(within(closed).getByText('INR 12,000.00')).toBeDefined();
  });

  it('closes the day only after the checklist is confirmed, sending the date it showed, then reloads the date', async () => {
    const { posts, changed } = setup({});
    const button = await screen.findByRole('button', { name: 'Close business day 2027-05-01' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/I have reviewed the checklist/));
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(await screen.findByText(/Business day 2027-05-01 closed/)).toBeDefined();
    expect(posts).toEqual([{ business_date: '2027-05-01', mark_no_shows: false }]);
    expect(changed).toHaveBeenCalled();
  });

  it('waiting arrivals block the close until they are marked no-shows, and the choice is sent', async () => {
    const { posts } = setup({ arrivals_pending: [arrival], blockers: ['arrivals_pending'] });
    const table = await screen.findByRole('table', { name: 'Arrivals waiting' });
    expect(within(table).getByText('Asha Menon')).toBeDefined();
    fireEvent.click(screen.getByLabelText(/I have reviewed the checklist/));
    const button = screen.getByRole('button', { name: 'Close business day 2027-05-01' });
    expect((button as HTMLButtonElement).disabled).toBe(true); // still blocked
    fireEvent.click(screen.getByLabelText(/Mark these 1 arrival as no-show/));
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(await screen.findByText(/1 arrival marked as no-show/)).toBeDefined();
    expect(posts).toEqual([{ business_date: '2027-05-01', mark_no_shows: true }]);
  });

  it('cannot be closed before the business date has started on the calendar', async () => {
    setup({ can_close: false, calendar_date: '2027-04-30', days_behind_calendar: -1 });
    expect(await screen.findByText(/has not started on the calendar/)).toBeDefined();
    expect(screen.getByLabelText<HTMLInputElement>(/I have reviewed the checklist/).disabled).toBe(
      true,
    );
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Close business day 2027-05-01' })
        .disabled,
    ).toBe(true);
  });

  it('shows the API refusal in words', async () => {
    setup({}, { closeStatus: 403, closeCode: 'iam.permission_denied' });
    fireEvent.click(await screen.findByLabelText(/I have reviewed the checklist/));
    fireEvent.click(screen.getByRole('button', { name: 'Close business day 2027-05-01' }));
    expect(
      await screen.findByText('You do not have permission to close the business day.'),
    ).toBeDefined();
  });

  it('says so when no day has been closed yet (the property follows the calendar)', async () => {
    setup({ mode: 'calendar', days_behind_calendar: 0 });
    expect(await screen.findByText(/No business day has been closed yet/)).toBeDefined();
  });

  it('shows the time zone, the audit status and the reconciliation from the API', async () => {
    setup({});
    expect(await screen.findByText('Ready to close')).toBeDefined();
    expect(screen.getByText(/Asia\/Kolkata/)).toBeDefined();
    const table = screen.getByRole('table', { name: 'Reconciliation' });
    expect(within(table).getByText('INR 15,000.00')).toBeDefined();
    expect(within(table).getByText('INR 15,500.00')).toBeDefined();
    expect(screen.getByText(/INR 9,000.00 \(2 folios\)/)).toBeDefined();
    expect(screen.getByText(/Tax is not built\./)).toBeDefined();
  });

  it('lists every finding with severity and resolution, and a blocker stops the close until a reason is given', async () => {
    const { posts } = setup({
      audit_state: 'needs_resolution',
      blockers: ['payment_postings_mismatch'],
      exceptions: [
        mismatch,
        {
          code: 'departures_expected',
          severity: 'warning',
          title: 'Expected departures not yet checked out',
          detail: 'Still in house.',
          count: 1,
          records: [{ type: 'reservation', id: 'res-9', label: 'ABC123 · Ravi' }],
          resolution: 'Check them out.',
          resolved_by: 'staff',
          overridable: false,
        },
      ],
    });
    const list = await screen.findByRole('list', { name: 'Pre-audit findings' });
    expect(
      within(list).getByText(/Payments captured do not match folio payment postings \(1\)/),
    ).toBeDefined();
    expect(within(list).getByText('blocker')).toBeDefined();
    expect(within(list).getByText('warning')).toBeDefined();
    expect(within(list).getByText(/Resolution: Check them out\./)).toBeDefined();
    fireEvent.click(screen.getByLabelText(/I have reviewed the checklist/));
    const button = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Close business day 2027-05-01',
    });
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Close over this finding/));
    expect(button.disabled).toBe(true); // a reason is needed
    fireEvent.change(screen.getByLabelText(/Reason to close over/), {
      target: { value: 'Worker is behind; verified by hand' },
    });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(await screen.findByText(/Business day 2027-05-01 closed/)).toBeDefined();
    expect(posts).toEqual([
      {
        business_date: '2027-05-01',
        mark_no_shows: false,
        overrides: [
          { code: 'payment_postings_mismatch', reason: 'Worker is behind; verified by hand' },
        ],
      },
    ]);
  });

  it('shows a failed audit attempt with its error, and the history of runs', async () => {
    const failed = {
      id: 'run-1',
      business_date: '2027-05-01',
      attempt: 1,
      status: 'failed',
      started_at: '2027-05-02T01:00:00Z',
      finished_at: '2027-05-02T01:00:02Z',
      error_code: 'frontdesk.audit_step_failed',
      error_detail: 'Error: simulated failure',
      overrides: [],
    };
    setup({ audit_state: 'last_attempt_failed', last_run: failed }, { runs: [failed] });
    expect(await screen.findByText(/The last audit attempt for 2027-05-01 failed/)).toBeDefined();
    expect(screen.getByText('Last attempt failed')).toBeDefined();
    const table = screen.getByRole('table', { name: 'Audit runs' });
    expect(within(table).getByText(/simulated failure/)).toBeDefined();
  });

  it('verifies a closed day snapshot through the API', async () => {
    setup({}, { snapshot: { postings_unchanged: false } });
    fireEvent.click(await screen.findByRole('button', { name: 'Verify 2027-04-30' }));
    expect(await screen.findByText(/the stored figures match their checksum/)).toBeDefined();
    expect(screen.getByText(/Postings were added to that date after the close/)).toBeDefined();
  });

  it('tells the user when the new night charges were deferred after the date advanced', async () => {
    setup({}, { closed: { next_night_charges: 'deferred', snapshot_checksum: 'b'.repeat(64) } });
    fireEvent.click(await screen.findByLabelText(/I have reviewed the checklist/));
    fireEvent.click(screen.getByRole('button', { name: 'Close business day 2027-05-01' }));
    expect(await screen.findByText(/could not be posted just now/)).toBeDefined();
    expect(screen.getByText(/Daily snapshot recorded/)).toBeDefined();
  });
  it('explains a close that lost its freeze: nothing was closed and the date did not change', async () => {
    setup({}, { closeStatus: 409, closeCode: 'frontdesk.freeze_lost' });
    fireEvent.click(await screen.findByLabelText(/I have reviewed the checklist/));
    fireEvent.click(screen.getByRole('button', { name: 'Close business day 2027-05-01' }));
    expect(await screen.findByText(/lost its hold on the day/)).toBeDefined();
  });
});
