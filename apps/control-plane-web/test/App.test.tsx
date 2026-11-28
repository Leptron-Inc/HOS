import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const ORG = '0a100000-0000-4000-8000-00000000000a';

/** Simulates the return from the identity provider for a pending PKCE sign-in. */
function returningFromProvider() {
  sessionStorage.setItem(
    'hos.cp.signin',
    JSON.stringify({ state: 's1', verifier: 'v'.repeat(43), returnTo: '/' }),
  );
  window.history.pushState(null, '', '/auth/callback?code=c1&state=s1');
}

describe('Control Plane console', () => {
  it('signs in, lists organizations, and shows the one-time invitation after creating one', async () => {
    sessionStorage.clear();
    const organization = {
      id: ORG,
      display_name: 'Harbour Hotels',
      cell_id: 'local-cell',
      first_administrator_name: 'Asha Menon',
      provisioning_status: 'provisioned',
      invitation_issued_at: '2026-11-27T00:00:00.000Z',
      last_error: null,
      property_count: 0,
      created_at: '2026-11-27T00:00:00.000Z',
    };
    const calls: { url: string; method: string; body: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        calls.push({
          url,
          method: init?.method ?? 'GET',
          body:
            typeof init?.body === 'string' && init.body.startsWith('{')
              ? JSON.parse(init.body)
              : init?.body,
        });
        if (url.endsWith('/idp/operators/token'))
          return json({ access_token: 'a.b.c', expires_in: 3600 });
        if (url === '/cp/v1/me')
          return json({
            subject: 'ops',
            display_name: 'Ops',
            permissions: ['cp:customer:read', 'cp:customer:manage'],
          });
        if (url === '/cp/v1/organizations' && init?.method === 'POST')
          return json(
            {
              organization,
              first_administrator_invitation: {
                token: 'tok_123',
                expires_at: '2026-11-30T00:00:00.000Z',
              },
            },
            201,
          );
        if (url === '/cp/v1/organizations')
          return json({
            data: calls.some((c) => c.method === 'POST' && c.url === '/cp/v1/organizations')
              ? [organization]
              : [],
          });
        return json({ code: 'not_found' }, 404);
      }),
    );
    returningFromProvider();
    render(<App />);
    expect(await screen.findByText('No organizations yet.')).toBeDefined();
    expect(window.location.pathname).toBe('/');
    fireEvent.change(screen.getByLabelText('Organization name'), {
      target: { value: 'Harbour Hotels' },
    });
    fireEvent.change(screen.getByLabelText('First administrator (full name)'), {
      target: { value: 'Asha Menon' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create and provision' }));
    expect(
      await screen.findByText(
        /organization=0a100000-0000-4000-8000-00000000000a#invitation=tok_123/,
      ),
    ).toBeDefined();
    expect(await screen.findByRole('button', { name: 'Harbour Hotels' })).toBeDefined();
    expect(
      calls.find((c) => c.method === 'POST' && c.url === '/cp/v1/organizations')?.body,
    ).toEqual({
      display_name: 'Harbour Hotels',
      first_administrator_name: 'Asha Menon',
    });
    sessionStorage.clear();
  });

  it('without an operator grant, shows no access', async () => {
    returningFromProvider();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url.endsWith('/idp/operators/token')
          ? json({ access_token: 'a.b.c', expires_in: 3600 })
          : json({ code: 'no_operator_access' }, 403),
      ),
    );
    render(<App />);
    expect(await screen.findByText('no_operator_access (403)')).toBeDefined();
    sessionStorage.clear();
  });
});
