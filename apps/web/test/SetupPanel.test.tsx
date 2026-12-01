import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { parseRoomNumbers, SetupPanel } from '../src/components/SetupPanel';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const ORG = '0a100000-0000-7000-8000-00000000000a';
const PROP = '0a100000-0000-7000-8000-0000000000aa';
const TYPE = '0a100000-0000-7000-8000-0000000000b1';
const PLAN = '0a100000-0000-7000-8000-0000000000c1';
const prefix = `/api/v1/organizations/${ORG}/properties/${PROP}`;

interface Call {
  method: string;
  url: string;
  body: unknown;
  ifMatch: string | null;
}

function setup(options: { failRoom?: string; forbidden?: boolean } = {}) {
  const calls: Call[] = [];
  const types = [
    { id: TYPE, code: 'DLX', name: 'Deluxe', max_occupancy: 3, status: 'active', version: 4 },
  ];
  const plans = [
    { id: PLAN, code: 'BAR', name: 'Best rate', currency: 'INR', status: 'active', version: 2 },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET')
        calls.push({
          method,
          url,
          body: init?.body === undefined ? undefined : JSON.parse(init.body as string),
          ifMatch: (init?.headers as Record<string, string>)['if-match'] ?? null,
        });
      if (method !== 'GET' && options.forbidden)
        return json({ code: 'iam.permission_denied' }, 403);
      if (url === `${prefix}/room-types` && method === 'GET') return json({ data: types });
      if (url === `${prefix}/rate-plans` && method === 'GET') return json({ data: plans });
      if (url === `${prefix}/rooms` && method === 'GET')
        return json({
          data: [
            {
              id: 'r1',
              room_type_id: TYPE,
              number: '101',
              floor: '1',
              status: 'active',
              version: 1,
            },
          ],
        });
      if (url === `${prefix}/configuration`)
        return json({ settings: { 'localization.currency': { value: 'INR' } } });
      if (url.startsWith(`${prefix}/availability`))
        return json({
          data: [
            {
              nights: [
                {
                  date: '2027-05-01',
                  total: 4,
                  held: 1,
                  available: 3,
                  rate: '6500.0000',
                  closed_to_arrival: false,
                  stop_sell: false,
                  min_stay: 2,
                  max_stay: null,
                },
              ],
            },
          ],
        });
      if (method === 'POST' && url === `${prefix}/rooms`) {
        const number = (JSON.parse(init?.body as string) as { number: string }).number;
        if (number === options.failRoom) return json({ code: 'inventory.room_number_taken' }, 409);
        return json({ id: `new-${number}` }, 201);
      }
      return json({ ok: true }, 200);
    }),
  );
  const changed = vi.fn();
  render(
    <SetupPanel
      baseUrl="/api"
      token="t"
      organizationId={ORG}
      propertyId={PROP}
      businessDate="2027-05-01"
      changed={changed}
    />,
  );
  return { calls, changed };
}

describe('parseRoomNumbers', () => {
  it('expands ranges, keeps zero padding, drops duplicates, accepts letters', () => {
    expect(parseRoomNumbers('101, 102 110-112 2A 102')).toEqual({
      numbers: ['101', '102', '110', '111', '112', '2A'],
    });
    expect(parseRoomNumbers('001-003')).toEqual({ numbers: ['001', '002', '003'] });
  });
  it('refuses empty input, backwards or huge ranges and invalid numbers', () => {
    expect(parseRoomNumbers('  ')).toHaveProperty('error');
    expect(parseRoomNumbers('120-110')).toHaveProperty('error');
    expect(parseRoomNumbers('1-1000')).toHaveProperty('error');
    expect(parseRoomNumbers('10/1')).toHaveProperty('error');
  });
});

describe('Setup panel', () => {
  it('adds a room type with the entered values and tells the other screens', async () => {
    const { calls, changed } = setup();
    expect(await screen.findByRole('table', { name: 'Room types' })).toBeDefined();
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'ste' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Harbour Suite' } });
    fireEvent.change(screen.getByLabelText('Sleeps (maximum guests)'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add room type' }));
    expect(await screen.findByText(/Room type STE added/)).toBeDefined();
    expect(calls).toEqual([
      expect.objectContaining({
        method: 'POST',
        url: `${prefix}/room-types`,
        body: { code: 'STE', name: 'Harbour Suite', max_occupancy: 4 },
      }),
    ]);
    expect(changed).toHaveBeenCalled();
  });

  it('edits a room type with its version, and deactivates it', async () => {
    const { calls } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit DLX' }));
    fireEvent.change(screen.getByLabelText('Name of DLX'), { target: { value: 'Deluxe King' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save DLX' }));
    await screen.findByText('Room type DLX updated.');
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate DLX' }));
    await screen.findByText(/DLX is no longer sellable/);
    expect(calls.map((c) => [c.method, c.ifMatch, c.body])).toEqual([
      ['PATCH', '"4"', { name: 'Deluxe King', max_occupancy: 3 }],
      ['PATCH', '"4"', { status: 'inactive' }],
    ]);
  });

  it('adds many rooms from one entry and reports the ones that could not be added', async () => {
    const { calls } = setup({ failRoom: '103' });
    fireEvent.click(await screen.findByRole('button', { name: 'Rooms' }));
    fireEvent.change(await screen.findByLabelText('Room numbers'), {
      target: { value: '102-104' },
    });
    fireEvent.change(screen.getByLabelText(/Floor/), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add rooms' }));
    expect(
      await screen.findByText(/2 added, 1 not added: 103: That room number already exists/),
    ).toBeDefined();
    expect(calls.map((c) => (c.body as { number: string }).number)).toEqual(['102', '103', '104']);
    expect(calls[0]?.body).toEqual({ room_type_id: TYPE, number: '102', floor: '1' });
  });

  it('shows the permission refusal instead of pretending the change worked', async () => {
    setup({ forbidden: true });
    fireEvent.change(await screen.findByLabelText('Code'), { target: { value: 'XYZ' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add room type' }));
    expect(await screen.findByText('You do not have permission for that.')).toBeDefined();
  });

  it('adds a rate plan in the property currency', async () => {
    const { calls } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Rate plans' }));
    fireEvent.change(await screen.findByLabelText('Plan code'), { target: { value: 'corp' } });
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Corporate' } });
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('Currency').value).toBe('INR'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Add rate plan' }));
    await screen.findByText(/Rate plan CORP added/);
    expect(calls[0]?.body).toEqual({ code: 'CORP', name: 'Corporate', currency: 'INR' });
  });

  it('sets a rate for the chosen days: the last night is inclusive, the API end is exclusive', async () => {
    const { calls } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Rates and restrictions' }));
    fireEvent.change(await screen.findByLabelText('First night'), {
      target: { value: '2027-05-01' },
    });
    fireEvent.change(screen.getByLabelText('Last night'), { target: { value: '2027-05-31' } });
    // Weekend rate: only Friday and Saturday.
    for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Sun'])
      fireEvent.click(screen.getByLabelText(day));
    fireEvent.change(screen.getByLabelText(/Rate per night/), { target: { value: '8000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply rate' }));
    await screen.findByText(/Rate INR 8000 set for DLX on BAR/);
    expect(calls[0]).toMatchObject({
      method: 'PUT',
      url: `${prefix}/rates`,
      body: {
        rate_plan_id: PLAN,
        room_type_id: TYPE,
        from: '2027-05-01',
        to: '2027-06-01',
        amount: '8000',
        weekdays: expect.arrayContaining([5, 6]) as unknown,
      },
    });
    expect((calls[0]?.body as { weekdays: number[] }).weekdays).toHaveLength(2);
  });

  it('refuses a rate that is not a number, and restrictions where minimum exceeds maximum', async () => {
    const { calls } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Rates and restrictions' }));
    fireEvent.change(await screen.findByLabelText(/Rate per night/), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply rate' }));
    expect(await screen.findByText(/Enter the nightly rate as a number/)).toBeDefined();
    fireEvent.change(screen.getByLabelText('Minimum stay (nights)'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Maximum stay (nights)'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply restrictions' }));
    expect(await screen.findByText(/minimum stay cannot exceed the maximum/)).toBeDefined();
    expect(calls).toEqual([]); // nothing was sent
  });

  it('applies restrictions and shows the calendar from the API', async () => {
    const { calls } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Rates and restrictions' }));
    const calendar = await screen.findByRole('table', { name: 'Rate calendar' });
    expect(within(calendar).getByText('INR 6,500.00')).toBeDefined();
    expect(within(calendar).getByText('3 / 4')).toBeDefined();
    fireEvent.change(screen.getByLabelText('Minimum stay (nights)'), { target: { value: '2' } });
    fireEvent.click(screen.getByLabelText('Closed to arrival'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply restrictions' }));
    await screen.findByText(/Restrictions set for DLX on BAR/);
    expect(calls[0]?.body).toMatchObject({
      min_stay: 2,
      max_stay: null,
      closed_to_arrival: true,
      stop_sell: false,
    });
  });
});
