import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

describe('App shell', () => {
  it('renders the HOS shell with an API status indicator and asks to sign in', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('offline'))),
    );
    render(<App />);
    expect(screen.getByRole('heading', { level: 1, name: 'Sign in' })).toBeDefined();
    expect(screen.getByText('HOS')).toBeDefined();
    expect(await screen.findByText('API unreachable')).toBeDefined();
  });

  it('after sign-in, shows the organization and properties returned by the API', async () => {
    sessionStorage.clear();
    const org = '0a100000-0000-7000-8000-00000000000a';
    const prop = '0a100000-0000-7000-8000-0000000000aa';
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string) => {
        if (input === '/idp/token') return json({ access_token: 'a.b.c' });
        if (input.endsWith('/health/ready'))
          return json({ status: 'ready', checks: { database: 'up' } });
        if (input === '/api/v1/me') return json({ realm: 'hotel_employee', organizations: [org] });
        if (input === `/api/v1/organizations/${org}`)
          return json({ id: org, display_name: 'Harbour Hotels', status: 'active', version: 1 });
        if (input === `/api/v1/organizations/${org}/properties`)
          return json({ data: [{ id: prop, display_name: 'Harbour View', status: 'active' }] });
        if (input.endsWith('/configuration'))
          return json({
            template: { code: 'cp.property_configuration', version: 1 },
            settings: {
              'localization.currency': {
                key: 'localization.currency',
                value: 'INR',
                source: 'template',
                locked: false,
              },
            },
          });
        return json({ code: 'not_found' }, 404);
      }),
    );
    render(<App />);
    fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'asha.menon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Harbour Hotels' })).toBeDefined();
    expect(await screen.findByText('Harbour View')).toBeDefined();
    expect(await screen.findByText('INR')).toBeDefined();
    sessionStorage.clear();
  });
});
