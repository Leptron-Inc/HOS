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
  arrival: '2027-04-29',
  departure: '2027-05-02',
  nights: 3,
  adults: 2,
  children: 0,
  room_type_id: TYPE,
  rate_plan_id: PLAN,
  currency: 'INR',
  total_amount: '13500.0000',
  assigned_room_id: null,
  notes: null,
  failure_reason: null,
  version: 1,
};

describe('Past-dated reservation (decision D-2)', () => {
  it('asks for a reason when the arrival is before the property date, and sends it with the booking', async () => {
    const posts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST' && url === `${prefix}/reservations`) {
          posts.push(JSON.parse(init.body as string));
          return json(reservation, 201);
        }
        if (url === `${prefix}/room-types`)
          return json({ data: [{ id: TYPE, code: 'DLX', name: 'Deluxe', max_occupancy: 3 }] });
        if (url === `${prefix}/rate-plans`)
          return json({
            data: [{ id: PLAN, code: 'BAR', name: 'BAR', currency: 'INR', status: 'active' }],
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
                total_amount: '13500.0000',
                reasons: [],
                nights: [{ date: '2027-04-29', available: 4 }],
              },
            ],
          });
        if (url.startsWith(`/api/v1/organizations/${ORG}/guests?q=`))
          return json({ data: [{ id: GUEST, display_name: 'Asha Menon', status: 'active' }] });
        if (url === `${prefix}/reservations/${RES}`) return json(reservation);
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
    fireEvent.click(await screen.findByRole('button', { name: 'New reservation' }));
    // Arrival two days before the property's business date (2027-05-01).
    fireEvent.change(await screen.findByLabelText('Arrival'), { target: { value: '2027-04-29' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search availability' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Select Deluxe' }));
    fireEvent.change(screen.getByLabelText('Find a guest (name)'), { target: { value: 'asha' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Asha Menon' }));

    const book = await screen.findByRole('button', { name: /^Book Deluxe/ });
    const reason = screen.getByLabelText(/Reason for a past arrival/);
    expect((book as HTMLButtonElement).disabled).toBe(true); // no reason yet
    fireEvent.change(reason, { target: { value: 'Guest stayed before the booking was entered' } });
    expect((book as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(book);
    expect(await screen.findByText(/Reservation K7M2Q9XP/)).toBeDefined();
    expect(posts).toEqual([
      expect.objectContaining({
        arrival: '2027-04-29',
        backdated_reason: 'Guest stayed before the booking was entered',
      }) as unknown,
    ]);
  });

  it('does not show the reason field for an arrival on or after the property date', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === `${prefix}/room-types`)
          return json({ data: [{ id: TYPE, code: 'DLX', name: 'Deluxe', max_occupancy: 3 }] });
        if (url === `${prefix}/rate-plans`)
          return json({
            data: [{ id: PLAN, code: 'BAR', name: 'BAR', currency: 'INR', status: 'active' }],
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
                total_amount: '4500.0000',
                reasons: [],
                nights: [{ date: '2027-05-01', available: 4 }],
              },
            ],
          });
        if (url.startsWith(`/api/v1/organizations/${ORG}/guests?q=`))
          return json({ data: [{ id: GUEST, display_name: 'Asha Menon', status: 'active' }] });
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
    fireEvent.click(await screen.findByRole('button', { name: 'New reservation' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Search availability' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Select Deluxe' }));
    fireEvent.change(screen.getByLabelText('Find a guest (name)'), { target: { value: 'asha' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Asha Menon' }));
    expect(await screen.findByRole('button', { name: /^Book Deluxe/ })).toBeDefined();
    expect(screen.queryByLabelText(/Reason for a past arrival/)).toBeNull();
  });
});
