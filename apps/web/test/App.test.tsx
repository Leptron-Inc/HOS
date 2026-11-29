import { render, screen } from '@testing-library/react';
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
        if (input.endsWith('/idp/staff/token'))
          return json({ access_token: 'a.b.c', expires_in: 3600 });
        if (input.endsWith('/health/ready'))
          return json({ status: 'ready', checks: { database: 'up' } });
        if (input === '/api/v1/me') return json({ realm: 'hotel_employee', organizations: [org] });
        if (input === `/api/v1/organizations/${org}`)
          return json({ id: org, display_name: 'Harbour Hotels', status: 'active', version: 1 });
        if (input === `/api/v1/organizations/${org}/properties`)
          return json({ data: [{ id: prop, display_name: 'Harbour View', status: 'active' }] });
        if (input.includes('/front-desk'))
          return json({ date: '2027-05-01', arrivals: [], departures: [], in_house: [] });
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
    // Returning from the identity provider with a code for the pending PKCE sign-in.
    sessionStorage.setItem(
      'hos.cell.signin',
      JSON.stringify({ state: 's1', verifier: 'v'.repeat(43), returnTo: '/' }),
    );
    window.history.pushState(null, '', '/auth/callback?code=c1&state=s1');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Harbour Hotels' })).toBeDefined();
    expect(await screen.findByRole('heading', { name: 'Harbour View' })).toBeDefined();
    expect(await screen.findByText('INR')).toBeDefined();
    expect(window.location.pathname).toBe('/');
    expect(window.location.search).toBe('');
    expect(sessionStorage.getItem('hos.cell.signin')).toBeNull();
    sessionStorage.clear();
  });
});
