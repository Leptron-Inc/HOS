import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FrontDeskPanel } from '../src/components/FrontDeskPanel';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const ORG = '0a100000-0000-7000-8000-00000000000a';
const PROP = '0a100000-0000-7000-8000-0000000000aa';
const RES = '0a100000-0000-7000-8000-0000000000e1';
const prefix = `/api/v1/organizations/${ORG}/properties/${PROP}/front-desk`;

const row = (over: Record<string, unknown>) => ({
  reservation_id: RES,
  confirmation_code: 'K7M2Q9XP',
  status: 'confirmed',
  arrival: '2027-05-10',
  departure: '2027-05-11',
  adults: 2,
  version: 4,
  guest: { id: 'g1', display_name: 'Asha Menon' },
  room_type: { name: 'Standard' },
  room: { id: 'r1', number: '501', housekeeping_status: 'dirty' },
  registration_complete: false,
  balance: null,
  flags: {
    needs_room: false,
    room_not_ready: true,
    balance_due: false,
    registration_pending: true,
  },
  ...over,
});
const panel = (
  <FrontDeskPanel
    baseUrl="/api"
    token="t"
    organizationId={ORG}
    propertyId={PROP}
    businessDate="2027-05-10"
    roomTypes={[{ id: 't1', name: 'Standard', max_occupancy: 2 }]}
    ratePlans={[{ id: 'p1', name: 'BAR', currency: 'INR' }]}
    open={() => undefined}
  />
);

describe('Front desk panel', () => {
  it('shows what needs attention, and asks for a reason only when the API refuses a dirty room', async () => {
    const posts: { url: string; body: unknown; ifMatch: string | null }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const body = JSON.parse((init.body as string | undefined) ?? '{}') as Record<
            string,
            unknown
          >;
          posts.push({
            url,
            body,
            ifMatch: (init.headers as Record<string, string>)['if-match'] ?? null,
          });
          return body.accept_room_not_ready === true
            ? json({ id: RES, status: 'in_house', version: 5 })
            : json({ code: 'frontdesk.room_not_ready' }, 409);
        }
        if (url.startsWith(`${prefix}/arrivals`))
          return json({ date: '2027-05-10', data: [row({})] });
        return json({ date: '2027-05-10', data: [] });
      }),
    );
    render(panel);

    const arrivals = await screen.findByRole('table', { name: 'Arrivals' });
    expect(within(arrivals).getByText('Asha Menon')).toBeTruthy();
    expect(within(arrivals).getByText('room is dirty, registration')).toBeTruthy();
    expect(screen.getByText('Arrivals (1)')).toBeTruthy();

    fireEvent.click(within(arrivals).getByRole('button', { name: 'Check in' }));
    await screen.findByText(/The room is dirty \(housekeeping\)/);
    const reason = await screen.findByLabelText(/Room is dirty. Reason to check in anyway/);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.ifMatch).toBe('"4"');

    fireEvent.change(reason, { target: { value: 'Guest agreed to wait for cleaning' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check in anyway' }));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]?.url).toBe(`${prefix}/stays/${RES}/check-in`);
    expect(posts[1]?.body).toEqual({
      accept_room_not_ready: true,
      reason: 'Guest agreed to wait for cleaning',
    });
    await screen.findByText('Checked in; the override is recorded.');
  });

  it('asks for a reason before checking out with a balance, and shows the API refusal for a missing permission', async () => {
    let attempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          attempts += 1;
          return json(
            { code: attempts === 1 ? 'frontdesk.balance_due' : 'iam.permission_denied' },
            attempts === 1 ? 409 : 403,
          );
        }
        if (url.startsWith(`${prefix}/in-house`))
          return json({
            date: '2027-05-10',
            data: [
              row({
                status: 'in_house',
                balance: { currency: 'INR', amount: '3000.0000' },
                flags: {
                  needs_room: false,
                  room_not_ready: false,
                  balance_due: true,
                  registration_pending: false,
                },
              }),
            ],
          });
        return json({ date: '2027-05-10', data: [] });
      }),
    );
    render(panel);
    const table = await screen.findByRole('table', { name: 'In house' });
    expect(within(table).getByText('balance due')).toBeTruthy();
    fireEvent.click(within(table).getByRole('button', { name: 'Check out' }));
    const reason = await screen.findByLabelText(/Reason to check out anyway/);
    fireEvent.change(reason, { target: { value: 'Company will pay by invoice' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check out anyway' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('You do not have permission'),
    );
  });
});
