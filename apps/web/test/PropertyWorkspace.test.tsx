import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PropertyWorkspace } from '../src/components/PropertyWorkspace';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const ORG = '0a100000-0000-7000-8000-00000000000a';
const PROP = '0a100000-0000-7000-8000-0000000000aa';
const TYPE = '0a100000-0000-7000-8000-0000000000b1';
const PLAN = '0a100000-0000-7000-8000-0000000000c1';
const GUEST = '0a100000-0000-7000-8000-0000000000d1';
const RES = '0a100000-0000-7000-8000-0000000000e1';
const prefix = `/api/v1/organizations/${ORG}/properties/${PROP}`;

const reservation = {
  id: RES,
  confirmation_code: 'K7M2Q9XP',
  guest_id: GUEST,
  status: 'confirmed',
  source: 'phone',
  arrival: '2027-05-01',
  departure: '2027-05-03',
  nights: 2,
  adults: 2,
  children: 0,
  room_type_id: TYPE,
  rate_plan_id: PLAN,
  currency: 'INR',
  total_amount: '9000.0000',
  assigned_room_id: null,
  notes: null,
  failure_reason: null,
  version: 3,
};

describe('Property workspace', () => {
  it('books a stay: availability → room type → guest → confirmed reservation, from API data only', async () => {
    const posts: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST') posts.push({ url, body: JSON.parse(init.body as string) });
        if (url === `${prefix}/room-types`)
          return json({ data: [{ id: TYPE, code: 'DLX', name: 'Deluxe', max_occupancy: 3 }] });
        if (url === `${prefix}/rate-plans`)
          return json({
            data: [
              { id: PLAN, code: 'BAR', name: 'Best available', currency: 'INR', status: 'active' },
            ],
          });
        if (url.startsWith(`${prefix}/front-desk`)) return json({ date: '2027-05-01', data: [] });
        if (url.startsWith(`${prefix}/availability`))
          return json({
            data: [
              {
                room_type_id: TYPE,
                room_type_code: 'DLX',
                currency: 'INR',
                bookable: true,
                total_amount: '9000.0000',
                reasons: [],
                nights: [
                  { date: '2027-05-01', available: 4 },
                  { date: '2027-05-02', available: 3 },
                ],
              },
            ],
          });
        if (url.startsWith(`/api/v1/organizations/${ORG}/guests?q=`))
          return json({ data: [{ id: GUEST, display_name: 'Asha Menon', status: 'active' }] });
        if (url === `${prefix}/reservations` && init?.method === 'POST')
          return json(reservation, 201);
        if (url === `${prefix}/reservations/${RES}`) return json(reservation);
        if (url === `/api/v1/organizations/${ORG}/guests/${GUEST}`)
          return json({
            id: GUEST,
            given_name: 'Asha',
            family_name: 'Menon',
            status: 'active',
            version: 1,
          });
        if (url.endsWith('/available-rooms')) return json({ data: [{ id: 'r1', number: '101' }] });
        if (url.startsWith(`${prefix}/rooms`))
          return json({
            data: [{ id: 'r1', room_type_id: TYPE, number: '101', status: 'active' }],
          });
        return json({ code: 'not_found' }, 404);
      }),
    );
    render(
      <PropertyWorkspace
        baseUrl="/api"
        token="t"
        organizationId={ORG}
        propertyId={PROP}
        propertyName="Harbour View"
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Front desk' }));
    expect(await screen.findByText('No arrivals.')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'New reservation' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Search availability' }));
    expect(await screen.findByText('INR 9,000.00')).toBeDefined();
    expect(screen.getByRole('cell', { name: '3' })).toBeDefined(); // fewest rooms free over the stay
    fireEvent.click(screen.getByRole('button', { name: 'Select Deluxe' }));
    fireEvent.change(screen.getByLabelText('Find a guest (name)'), { target: { value: 'asha' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Asha Menon' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Book Deluxe/ }));
    expect(await screen.findByText(/Reservation K7M2Q9XP/)).toBeDefined();
    expect(await screen.findByRole('button', { name: 'Check in' })).toBeDefined();
    expect(posts).toEqual([
      {
        url: `${prefix}/reservations`,
        body: expect.objectContaining({
          guest_id: GUEST,
          room_type_id: TYPE,
          rate_plan_id: PLAN,
          adults: 2,
        }) as unknown,
      },
    ]);
  });

  it('shows the API problem code when booking fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === `${prefix}/room-types`) return json({ data: [] });
        if (url === `${prefix}/rate-plans`) return json({ data: [] });
        if (url === `${prefix}/front-desk`)
          return json({ date: '2027-05-01', arrivals: [], departures: [], in_house: [] });
        if (url.startsWith(`${prefix}/front-desk`)) return json({ code: 'forbidden' }, 403);
        return json({ code: 'not_found' }, 404);
      }),
    );
    render(
      <PropertyWorkspace
        baseUrl="/api"
        token="t"
        organizationId={ORG}
        propertyId={PROP}
        propertyName="Harbour View"
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Front desk' }));
    expect(await screen.findByText('forbidden (403)')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'New reservation' }));
    expect(await screen.findByText(/No active rate plan/)).toBeDefined();
  });
});
