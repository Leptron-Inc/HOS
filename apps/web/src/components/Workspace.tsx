import { useCallback, useEffect, useState } from 'react';
import { ApiError, apiFetch } from '../api/client';
import { PropertyWorkspace } from './PropertyWorkspace';

interface Organization {
  readonly id: string;
  readonly display_name: string;
  readonly status: string;
}
interface Property {
  readonly id: string;
  readonly display_name: string;
  readonly status: string;
}
interface Setting {
  readonly key: string;
  readonly value: unknown;
  readonly source: string;
  readonly locked: boolean;
}
interface Configuration {
  readonly template: { readonly code: string; readonly version: number } | null;
  readonly settings: Readonly<Record<string, Setting>>;
}

const formatValue = (value: unknown): string =>
  value === null || value === undefined
    ? '—'
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);

const message = (error: unknown) =>
  error instanceof ApiError ? `${error.code} (${error.status})` : 'The API could not be reached.';

/** Accepts a first-administrator (or staff) invitation for the signed-in identity. */
export function AcceptInvitation(props: {
  readonly baseUrl: string;
  readonly token: string;
  readonly organizationId: string;
  readonly invitation: string;
  readonly onDone: () => void;
}) {
  const [state, setState] = useState<'idle' | 'working' | 'error'>('idle');
  const [error, setError] = useState('');
  const accept = async () => {
    setState('working');
    try {
      await apiFetch(
        props.baseUrl,
        `/v1/organizations/${props.organizationId}/invitations/accept`,
        { token: props.token, method: 'POST', body: { token: props.invitation } },
      );
      props.onDone();
    } catch (e) {
      setError(message(e));
      setState('error');
    }
  };
  return (
    <section className="panel" aria-labelledby="invite-heading">
      <h1 id="invite-heading">Accept invitation</h1>
      <p>You were invited to administer an organization in HOS.</p>
      <div className="actions">
        <button type="button" onClick={() => void accept()} disabled={state === 'working'}>
          Accept invitation
        </button>
      </div>
      {state === 'error' && <p className="error">Could not accept: {error}</p>}
    </section>
  );
}

/** The signed-in user's organizations, their properties and effective configuration (cell data). */
export function Workspace(props: { readonly baseUrl: string; readonly token: string }) {
  const { baseUrl, token } = props;
  const [memberships, setMemberships] = useState<readonly string[] | null>(null);
  const [organizationId, setOrganizationId] = useState<string | null>(null);
  const [organization, setOrganization] = useState<Organization | null>(null);
  const [properties, setProperties] = useState<readonly Property[]>([]);
  const [propertyId, setPropertyId] = useState<string | null>(null);
  const [configuration, setConfiguration] = useState<Configuration | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiFetch<{ organizations: string[] }>(baseUrl, '/v1/me', { token })
      .then((me) => {
        setMemberships(me.organizations);
        setOrganizationId(me.organizations[0] ?? null);
      })
      .catch((e: unknown) => setError(message(e)));
  }, [baseUrl, token]);

  const loadOrganization = useCallback(
    async (id: string) => {
      setError(null);
      try {
        const [org, props] = await Promise.all([
          apiFetch<Organization>(baseUrl, `/v1/organizations/${id}`, { token }),
          apiFetch<{ data: Property[] }>(baseUrl, `/v1/organizations/${id}/properties`, { token }),
        ]);
        setOrganization(org);
        setProperties(props.data);
        setPropertyId((current) => current ?? props.data[0]?.id ?? null);
      } catch (e) {
        setError(message(e));
      }
    },
    [baseUrl, token],
  );

  useEffect(() => {
    if (organizationId !== null) void loadOrganization(organizationId);
  }, [organizationId, loadOrganization]);

  useEffect(() => {
    if (organizationId === null || propertyId === null) return;
    setConfiguration(null);
    apiFetch<Configuration>(
      baseUrl,
      `/v1/organizations/${organizationId}/properties/${propertyId}/configuration`,
      { token },
    )
      .then(setConfiguration)
      .catch((e: unknown) => setError(message(e)));
  }, [baseUrl, token, organizationId, propertyId]);

  if (memberships === null && error === null) return <p className="muted">Loading…</p>;
  if (memberships !== null && memberships.length === 0) {
    return (
      <section className="panel">
        <h1>No organization</h1>
        <p>
          This identity is not a member of any organization in this cell. Use the invitation link
          sent by Leptron.
        </p>
      </section>
    );
  }
  return (
    <div className="stack">
      {error !== null && <p className="error">{error}</p>}
      {memberships !== null && memberships.length > 1 && (
        <label className="field">
          Organization
          <select
            value={organizationId ?? ''}
            onChange={(e) => {
              setPropertyId(null);
              setOrganizationId(e.target.value);
            }}
          >
            {memberships.map((id) => (
              <option key={id} value={id}>
                {id === organization?.id ? organization.display_name : id}
              </option>
            ))}
          </select>
        </label>
      )}
      {organization !== null && (
        <section className="panel" aria-labelledby="org-heading">
          <h1 id="org-heading">{organization.display_name}</h1>
          <p>
            Organization status: <span className="badge">{organization.status}</span>
          </p>
          <h2>Properties</h2>
          {properties.length === 0 ? (
            <p className="muted">No properties have been provisioned yet.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Property</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {properties.map((p) => (
                  <tr
                    key={p.id}
                    className={p.id === propertyId ? 'selected' : undefined}
                    onClick={() => setPropertyId(p.id)}
                  >
                    <td>
                      <button type="button" className="link" onClick={() => setPropertyId(p.id)}>
                        {p.display_name}
                      </button>
                    </td>
                    <td>
                      <span className={`badge badge--${p.status}`}>{p.status}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
      {organization !== null && propertyId !== null && (
        <PropertyWorkspace
          key={propertyId}
          baseUrl={baseUrl}
          token={token}
          organizationId={organization.id}
          propertyId={propertyId}
          propertyName={properties.find((p) => p.id === propertyId)?.display_name ?? ''}
        />
      )}
      {configuration !== null && (
        <section className="panel" aria-labelledby="config-heading">
          <h2 id="config-heading">Effective configuration</h2>
          <p className="muted">
            {configuration.template === null
              ? 'No provisioning template applied.'
              : `Template ${configuration.template.code}, version ${configuration.template.version}`}
          </p>
          <table>
            <thead>
              <tr>
                <th>Setting</th>
                <th>Value</th>
                <th>Source</th>
              </tr>
            </thead>
            <tbody>
              {Object.values(configuration.settings).map((s) => (
                <tr key={s.key}>
                  <td>{s.key}</td>
                  <td>{formatValue(s.value)}</td>
                  <td>
                    {s.source}
                    {s.locked ? ' (locked)' : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
