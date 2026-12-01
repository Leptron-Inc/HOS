import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  cp,
  errorText,
  type AuditRecord,
  type Invitation,
  type Me,
  type OperatorGrant,
  type Organization,
  type Property,
  type ProvisioningRequest,
} from './api';
import { createSession, currentPath } from './auth/session';
import { Icon } from './icons';

const CELL_WEB_URL = import.meta.env.VITE_CELL_WEB_URL ?? 'http://127.0.0.1:5173';
const PERMISSIONS = [
  'cp:customer:read',
  'cp:customer:manage',
  'cp:property:provision',
  'cp:operator:manage',
  'cp:audit:read',
];
const PERMISSION_LABELS: Readonly<Record<string, [string, string]>> = {
  'cp:customer:read': ['View customers', 'See organizations, properties and provisioning history'],
  'cp:customer:manage': ['Manage customers', 'Create organizations and retry provisioning'],
  'cp:property:provision': [
    'Provision properties',
    'Add properties, change status and configuration',
  ],
  'cp:operator:manage': ['Manage operators', 'Grant, revoke and restore operator access'],
  'cp:audit:read': ['Read audit', 'View and verify the Control Plane audit trail'],
};
const permissionLabel = (code: string) => PERMISSION_LABELS[code]?.[0] ?? code;

type View =
  | { name: 'organizations' }
  | { name: 'organization'; id: string }
  | { name: 'operators' }
  | { name: 'audit' };

const Badge = ({ value }: { value: string }) => (
  <span className={`badge badge--${value}`}>{value}</span>
);
const ErrorText = ({ text }: { text: string | null }) =>
  text === null ? null : (
    <p className="error" role="alert">
      {text}
    </p>
  );

const auth = createSession();

export function App() {
  const [token, setToken] = useState<string | null>(null);
  const [completing, setCompleting] = useState(() => auth?.isCallback() ?? false);
  const [me, setMe] = useState<Me | null>(null);
  const [view, setView] = useState<View>({ name: 'organizations' });
  const [error, setError] = useState<string | null>(null);

  // Returning from the identity provider: exchange the code (PKCE). The token stays in memory.
  useEffect(() => {
    if (auth === null || !auth.isCallback()) return;
    auth
      .completeCallback()
      .then(setToken)
      .catch(() => setError('Sign-in did not complete. Please try again.'))
      .finally(() => setCompleting(false));
  }, []);
  useEffect(() => {
    if (auth === null || token === null) return undefined;
    const wait = auth.msUntilRefresh();
    if (wait === null) return undefined;
    const timer = setTimeout(() => {
      void auth.refresh().then(setToken);
    }, wait);
    return () => clearTimeout(timer);
  }, [token]);

  const signOut = () => {
    setToken(null);
    setMe(null);
    auth?.signOut(`${window.location.origin}/`);
  };
  useEffect(() => {
    if (token === null) return;
    cp<Me>(token, '/v1/me')
      .then(setMe)
      .catch((e: unknown) => setError(errorText(e)));
  }, [token]);

  const can = (permission: string) => me?.permissions.includes(permission) === true;
  const brand = (
    <div className="brand">
      <span className="brand__mark" aria-hidden="true">
        L
      </span>
      <div>
        <p className="brand__name">Leptron Control Plane</p>
        <p className="brand__tagline">Customers, properties and provisioning</p>
      </div>
    </div>
  );
  const nav = (name: View['name'], label: string, icon: string, target: View, active: boolean) => (
    <button
      key={name}
      type="button"
      className={active ? 'nav__item nav__item--active' : 'nav__item'}
      aria-current={active ? 'page' : undefined}
      onClick={() => setView(target)}
    >
      <Icon name={icon} />
      <span className="nav__text">{label}</span>
    </button>
  );
  const initials = (me?.display_name ?? '?')
    .split(/\s+/)
    .map((w) => w[0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase();

  const body = completing ? (
    <p className="muted">Signing in…</p>
  ) : token === null ? (
    <SignIn
      available={auth !== null}
      error={error}
      onSignIn={() => void auth?.signIn(currentPath(), 'login')}
    />
  ) : me === null ? (
    error !== null ? (
      <section className="panel">
        <h1>No access</h1>
        <ErrorText text={error} />
        <div className="actions">
          <button type="button" onClick={signOut}>
            Sign in as someone else
          </button>
        </div>
      </section>
    ) : (
      <p className="muted">Loading…</p>
    )
  ) : view.name === 'organizations' ? (
    <Organizations
      token={token}
      canManage={can('cp:customer:manage')}
      open={(id) => setView({ name: 'organization', id })}
    />
  ) : view.name === 'organization' ? (
    <OrganizationDetail
      token={token}
      id={view.id}
      canProvision={can('cp:property:provision')}
      canManage={can('cp:customer:manage')}
      back={() => setView({ name: 'organizations' })}
    />
  ) : view.name === 'operators' ? (
    <Operators token={token} self={me.subject} />
  ) : (
    <Audit token={token} />
  );

  if (token === null || me === null) {
    return (
      <div className="auth">
        <div className="auth__card">
          {brand}
          {body}
        </div>
      </div>
    );
  }
  return (
    <div className="app">
      <aside className="sidebar">
        {brand}
        <p className="sidebar__label">Manage</p>
        <nav className="nav" aria-label="Main">
          {nav(
            'organizations',
            'Organizations',
            'organizations',
            { name: 'organizations' },
            view.name === 'organizations' || view.name === 'organization',
          )}
          {can('cp:operator:manage') &&
            nav(
              'operators',
              'Operators',
              'operators',
              { name: 'operators' },
              view.name === 'operators',
            )}
          {can('cp:audit:read') &&
            nav('audit', 'Audit', 'audit', { name: 'audit' }, view.name === 'audit')}
        </nav>
        <div className="sidebar__foot">Leptron staff only</div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="topbar__context">
            <h2 className="topbar__title">Control Plane</h2>
          </div>
          <div className="header__actions">
            <span className="muted">{me.display_name}</span>
            <span className="avatar" aria-hidden="true">
              {initials}
            </span>
            <button type="button" className="secondary" onClick={signOut}>
              Sign out
            </button>
          </div>
        </header>
        <main className="content">{body}</main>
      </div>
    </div>
  );
}

function SignIn(props: {
  readonly available: boolean;
  readonly error: string | null;
  readonly onSignIn: () => void;
}) {
  if (!props.available) {
    return (
      <section className="panel">
        <h1>Sign in</h1>
        <p>No identity provider is configured for this deployment.</p>
      </section>
    );
  }
  return (
    <section className="panel" aria-labelledby="signin">
      <h1 id="signin">Operator sign-in</h1>
      <p>
        Sign in with your Leptron operator account. Multi-factor authentication is required, and
        access also needs an operator grant in the Control Plane.
      </p>
      {import.meta.env.DEV && (
        <p className="notice">Development: the local identity service accepts any user name.</p>
      )}
      <div className="actions">
        <button type="button" onClick={props.onSignIn}>
          Sign in
        </button>
      </div>
      <ErrorText text={props.error} />
    </section>
  );
}

function Organizations({
  token,
  canManage,
  open,
}: {
  token: string;
  canManage: boolean;
  open: (id: string) => void;
}) {
  const [rows, setRows] = useState<readonly Organization[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{
    organization: Organization;
    invitation: Invitation | null;
  } | null>(null);
  const load = useCallback(() => {
    cp<{ data: Organization[] }>(token, '/v1/organizations')
      .then((r) => setRows(r.data))
      .catch((e: unknown) => setError(errorText(e)));
  }, [token]);
  useEffect(load, [load]);

  return (
    <div className="stack">
      {created !== null && (
        <InvitationNotice organization={created.organization} invitation={created.invitation} />
      )}
      <section className="panel" aria-labelledby="orgs">
        <h1 id="orgs">Customer organizations</h1>
        <p className="muted">
          {rows === null
            ? 'Loading organizations'
            : `${rows.length} ${rows.length === 1 ? 'organization' : 'organizations'}, ${rows.filter((o) => o.provisioning_status === 'provisioned').length} provisioned`}
        </p>
        <ErrorText text={error} />
        {rows === null ? (
          <p className="muted">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="muted">No organizations yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Organization</th>
                <th>Cell</th>
                <th>Provisioning</th>
                <th>Properties</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((o) => (
                <tr key={o.id}>
                  <td>
                    <button type="button" className="link" onClick={() => open(o.id)}>
                      {o.display_name}
                    </button>
                  </td>
                  <td>{o.cell_id}</td>
                  <td>
                    <Badge value={o.provisioning_status} />
                  </td>
                  <td>{o.property_count ?? 0}</td>
                  <td>{new Date(o.created_at).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {canManage && (
        <CreateOrganization
          token={token}
          onCreated={(result) => {
            setCreated(result);
            load();
          }}
        />
      )}
    </div>
  );
}

function CreateOrganization({
  token,
  onCreated,
}: {
  token: string;
  onCreated: (r: { organization: Organization; invitation: Invitation | null }) => void;
}) {
  const [name, setName] = useState('');
  const [admin, setAdmin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    cp<{ organization: Organization; first_administrator_invitation: Invitation | null }>(
      token,
      '/v1/organizations',
      'POST',
      {
        display_name: name.trim(),
        first_administrator_name: admin.trim(),
      },
    )
      .then((r) => {
        setName('');
        setAdmin('');
        onCreated({ organization: r.organization, invitation: r.first_administrator_invitation });
      })
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };
  return (
    <section className="panel" aria-labelledby="new-org">
      <h2 id="new-org">New customer organization</h2>
      <form className="form" onSubmit={submit}>
        <label className="field">
          Organization name
          <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} />
        </label>
        <label className="field">
          First administrator (full name)
          <input
            value={admin}
            onChange={(e) => setAdmin(e.target.value)}
            required
            maxLength={200}
          />
        </label>
        <div className="actions">
          <button type="submit" disabled={busy}>
            {busy ? 'Provisioning…' : 'Create and provision'}
          </button>
        </div>
      </form>
      <ErrorText text={error} />
    </section>
  );
}

function InvitationNotice({
  organization,
  invitation,
}: {
  organization: Organization;
  invitation: Invitation | null;
}) {
  if (organization.provisioning_status !== 'provisioned') {
    return (
      <section className="panel">
        <h2>Provisioning failed</h2>
        <p className="error">
          {organization.display_name}: {organization.last_error ?? 'unknown error'}. Open it to
          retry.
        </p>
      </section>
    );
  }
  if (invitation === null) return null;
  const link = `${CELL_WEB_URL}/?organization=${organization.id}#invitation=${encodeURIComponent(invitation.token)}`;
  return (
    <section className="panel" aria-labelledby="invite">
      <h2 id="invite">First-administrator invitation</h2>
      <p className="notice">
        Shown once and not stored by the Control Plane. Send it to{' '}
        {organization.first_administrator_name} through a trusted channel. Expires{' '}
        {new Date(invitation.expires_at).toLocaleString()}.
      </p>
      <p>
        <a href={link} target="_blank" rel="noreferrer">
          {link}
        </a>
      </p>
    </section>
  );
}

function OrganizationDetail({
  token,
  id,
  canProvision,
  canManage,
  back,
}: {
  token: string;
  id: string;
  canProvision: boolean;
  canManage: boolean;
  back: () => void;
}) {
  const [data, setData] = useState<{
    organization: Organization;
    properties: Property[];
    provisioning_requests: ProvisioningRequest[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const load = useCallback(() => {
    cp<{
      organization: Organization;
      properties: Property[];
      provisioning_requests: ProvisioningRequest[];
    }>(token, `/v1/organizations/${id}`)
      .then(setData)
      .catch((e: unknown) => setError(errorText(e)));
  }, [token, id]);
  useEffect(load, [load]);
  if (data === null)
    return error === null ? <p className="muted">Loading…</p> : <ErrorText text={error} />;
  const org = data.organization;
  const property = data.properties.find((p) => p.id === selected) ?? null;

  const retry = () => {
    setError(null);
    cp<{ organization: Organization; first_administrator_invitation: Invitation | null }>(
      token,
      `/v1/organizations/${id}/provision`,
      'POST',
    )
      .then((r) => {
        setInvitation(r.first_administrator_invitation);
        load();
      })
      .catch((e: unknown) => setError(errorText(e)));
  };
  return (
    <div className="stack">
      <section className="panel" aria-labelledby="org">
        <div className="crumbs">
          <button type="button" className="link" onClick={back}>
            Organizations
          </button>
          <span aria-hidden="true">/</span>
          <span>{org.display_name}</span>
        </div>
        <h1 id="org">{org.display_name}</h1>
        <dl className="kv">
          <dt>Cell</dt>
          <dd>{org.cell_id}</dd>
          <dt>Provisioning</dt>
          <dd>
            <Badge value={org.provisioning_status} />
          </dd>
          <dt>First administrator</dt>
          <dd>
            {org.first_administrator_name}
            {org.invitation_issued_at !== null &&
              ` (invitation issued ${new Date(org.invitation_issued_at).toLocaleString()})`}
          </dd>
        </dl>
        {org.last_error !== null && <p className="error">Last error: {org.last_error}</p>}
        {canManage && org.provisioning_status !== 'provisioned' && (
          <div className="actions">
            <button type="button" onClick={retry}>
              Retry provisioning
            </button>
          </div>
        )}
        <ErrorText text={error} />
      </section>
      {invitation !== null && <InvitationNotice organization={org} invitation={invitation} />}
      <section className="panel" aria-labelledby="props">
        <h2 id="props">Properties</h2>
        {data.properties.length === 0 ? (
          <p className="muted">No properties yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Property</th>
                <th>Country</th>
                <th>Status</th>
                <th>Configuration</th>
              </tr>
            </thead>
            <tbody>
              {data.properties.map((p) => (
                <tr key={p.id} className={p.id === selected ? 'selected' : undefined}>
                  <td>
                    <button type="button" className="link" onClick={() => setSelected(p.id)}>
                      {p.display_name}
                    </button>
                  </td>
                  <td>{p.country_code}</td>
                  <td>
                    <Badge value={p.lifecycle_status} />
                  </td>
                  <td>
                    v{p.config_version}{' '}
                    {p.configuration_in_sync ? (
                      <Badge value="succeeded" />
                    ) : (
                      <Badge value="pending" />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {canProvision && org.provisioning_status === 'provisioned' && (
          <AddProperty token={token} organizationId={id} onDone={load} />
        )}
      </section>
      {property !== null && (
        <PropertyPanel
          token={token}
          property={property}
          canProvision={canProvision}
          onChange={load}
        />
      )}
      <section className="panel" aria-labelledby="requests">
        <h2 id="requests">Provisioning requests</h2>
        <Requests rows={data.provisioning_requests} />
      </section>
    </div>
  );
}

function Requests({ rows }: { rows: readonly ProvisioningRequest[] }) {
  if (rows.length === 0) return <p className="muted">None yet.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>When</th>
          <th>Step</th>
          <th>Outcome</th>
          <th>HTTP</th>
          <th>Error</th>
          <th>By</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} title={`correlation ${r.correlation_id}`}>
            <td>{new Date(r.completed_at).toLocaleString()}</td>
            <td>{r.step}</td>
            <td>
              <Badge value={r.outcome} />
            </td>
            <td>{r.http_status ?? '—'}</td>
            <td>{r.error_code ?? ''}</td>
            <td>{r.requested_by}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface ConfigForm {
  time_zone: string;
  currency: string;
  language: string;
  workflow_triggers: boolean;
}
const toPayload = (f: ConfigForm) => ({
  ...(f.time_zone.trim() !== '' ? { 'localization.time_zone': f.time_zone.trim() } : {}),
  ...(f.currency.trim() !== '' ? { 'localization.currency': f.currency.trim().toUpperCase() } : {}),
  ...(f.language.trim() !== '' ? { 'localization.default_language': f.language.trim() } : {}),
  'features.workflow_triggers': f.workflow_triggers,
});
const fromConfiguration = (c: Readonly<Record<string, unknown>>): ConfigForm => ({
  time_zone: typeof c['localization.time_zone'] === 'string' ? c['localization.time_zone'] : '',
  currency: typeof c['localization.currency'] === 'string' ? c['localization.currency'] : '',
  language:
    typeof c['localization.default_language'] === 'string'
      ? c['localization.default_language']
      : '',
  workflow_triggers: c['features.workflow_triggers'] !== false,
});

function ConfigFields({
  value,
  onChange,
}: {
  value: ConfigForm;
  onChange: (v: ConfigForm) => void;
}) {
  return (
    <>
      <label className="field">
        Time zone (IANA)
        <input
          value={value.time_zone}
          placeholder="Asia/Kolkata"
          onChange={(e) => onChange({ ...value, time_zone: e.target.value })}
        />
      </label>
      <label className="field">
        Currency (ISO 4217)
        <input
          value={value.currency}
          placeholder="INR"
          maxLength={3}
          onChange={(e) => onChange({ ...value, currency: e.target.value })}
        />
      </label>
      <label className="field">
        Default language (BCP 47)
        <input
          value={value.language}
          placeholder="en"
          onChange={(e) => onChange({ ...value, language: e.target.value })}
        />
      </label>
      <label className="field">
        <span>
          <input
            type="checkbox"
            checked={value.workflow_triggers}
            onChange={(e) => onChange({ ...value, workflow_triggers: e.target.checked })}
          />{' '}
          Event-triggered workflows enabled
        </span>
      </label>
    </>
  );
}

const EMPTY_CONFIG: ConfigForm = {
  time_zone: '',
  currency: '',
  language: '',
  workflow_triggers: true,
};

function AddProperty({
  token,
  organizationId,
  onDone,
}: {
  token: string;
  organizationId: string;
  onDone: () => void;
}) {
  const [name, setName] = useState('');
  const [country, setCountry] = useState('');
  const [config, setConfig] = useState<ConfigForm>(EMPTY_CONFIG);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    cp<{ property: Property }>(token, `/v1/organizations/${organizationId}/properties`, 'POST', {
      display_name: name.trim(),
      country_code: country.trim().toUpperCase(),
      configuration: toPayload(config),
    })
      .then((r) => {
        if (r.property.last_error !== null)
          setError(`Registered, but the cell reported ${r.property.last_error}`);
        setName('');
        setCountry('');
        setConfig(EMPTY_CONFIG);
        onDone();
      })
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };
  return (
    <form className="form" onSubmit={submit} aria-labelledby="add-prop">
      <h2 id="add-prop">Provision a property</h2>
      <label className="field">
        Property name
        <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} />
      </label>
      <label className="field">
        Country (ISO 3166-1 alpha-2)
        <input
          value={country}
          onChange={(e) => setCountry(e.target.value)}
          required
          pattern="[A-Za-z]{2}"
          maxLength={2}
        />
      </label>
      <ConfigFields value={config} onChange={setConfig} />
      <div className="actions">
        <button type="submit" disabled={busy}>
          {busy ? 'Provisioning…' : 'Provision property'}
        </button>
      </div>
      <ErrorText text={error} />
    </form>
  );
}

function PropertyPanel({
  token,
  property,
  canProvision,
  onChange,
}: {
  token: string;
  property: Property;
  canProvision: boolean;
  onChange: () => void;
}) {
  const [config, setConfig] = useState(() => fromConfiguration(property.configuration));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(
    () => setConfig(fromConfiguration(property.configuration)),
    [property.id, property.configuration],
  );
  const act = (work: Promise<{ property: Property }>) => {
    setBusy(true);
    setError(null);
    work
      .then((r) => {
        if (r.property.last_error !== null) setError(`The cell reported ${r.property.last_error}`);
        onChange();
      })
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };
  const next = property.requested_status === 'active' ? 'inactive' : 'active';
  return (
    <section className="panel" aria-labelledby="prop">
      <h2 id="prop">{property.display_name}</h2>
      <p>
        Status <Badge value={property.lifecycle_status} /> · configuration v
        {property.config_version}, applied v{property.applied_config_version}
      </p>
      {property.last_error !== null && <p className="error">Last error: {property.last_error}</p>}
      {canProvision && (
        <>
          <div className="actions">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                act(cp(token, `/v1/properties/${property.id}/status`, 'PATCH', { status: next }))
              }
            >
              {next === 'active' ? 'Activate property' : 'Deactivate property'}
            </button>
            {(property.lifecycle_status === 'failed' || !property.configuration_in_sync) && (
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => act(cp(token, `/v1/properties/${property.id}/provision`, 'POST'))}
              >
                Retry provisioning
              </button>
            )}
          </div>
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              act(
                cp(token, `/v1/properties/${property.id}/configuration`, 'PUT', toPayload(config)),
              );
            }}
          >
            <h2>Configuration</h2>
            <ConfigFields value={config} onChange={setConfig} />
            <div className="actions">
              <button type="submit" disabled={busy}>
                Apply configuration
              </button>
            </div>
          </form>
        </>
      )}
      <ErrorText text={error} />
    </section>
  );
}

function Operators({ token, self }: { token: string; self: string }) {
  const [rows, setRows] = useState<readonly OperatorGrant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [subject, setSubject] = useState('');
  const [name, setName] = useState('');
  const [perms, setPerms] = useState<string[]>(['cp:customer:read']);
  const load = useCallback(() => {
    cp<{ data: OperatorGrant[] }>(token, '/v1/operators')
      .then((r) => setRows(r.data))
      .catch((e: unknown) => setError(errorText(e)));
  }, [token]);
  useEffect(load, [load]);
  const save = (grant: {
    subject: string;
    display_name: string;
    permissions: readonly string[];
    status: string;
  }) => {
    setError(null);
    cp(token, `/v1/operators/${encodeURIComponent(grant.subject)}`, 'PUT', {
      display_name: grant.display_name,
      permissions: grant.permissions,
      status: grant.status,
    })
      .then(load)
      .catch((e: unknown) => setError(errorText(e)));
  };
  return (
    <div className="stack">
      <section className="panel" aria-labelledby="ops">
        <h1 id="ops">Operator access</h1>
        <ErrorText text={error} />
        {rows === null ? (
          <p className="muted">Loading…</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Operator</th>
                <th>Permissions</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((g) => (
                <tr key={g.subject}>
                  <td>
                    {g.display_name}
                    <div className="muted mono">{g.subject}</div>
                  </td>
                  <td>
                    <div className="chips">
                      {g.permissions.map((p) => (
                        <span key={p} className="chip" title={p}>
                          {permissionLabel(p)}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <Badge value={g.status} />
                  </td>
                  <td>
                    {g.subject !== self && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() =>
                          save({ ...g, status: g.status === 'active' ? 'revoked' : 'active' })
                        }
                      >
                        {g.status === 'active' ? 'Revoke' : 'Restore'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section className="panel" aria-labelledby="grant">
        <h2 id="grant">Grant access</h2>
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            save({
              subject: subject.trim(),
              display_name: name.trim(),
              permissions: perms,
              status: 'active',
            });
          }}
        >
          <label className="field">
            Operator user name (identity subject)
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              required
              pattern="[A-Za-z0-9@._:-]{1,200}"
            />
          </label>
          <label className="field">
            Display name
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={200}
            />
          </label>
          <fieldset className="field">
            <legend>Permissions</legend>
            {PERMISSIONS.map((p) => (
              <label key={p}>
                <input
                  type="checkbox"
                  checked={perms.includes(p)}
                  onChange={(e) =>
                    setPerms(e.target.checked ? [...perms, p] : perms.filter((x) => x !== p))
                  }
                />
                <span className="perm">
                  <span>{p}</span>
                  <small>{PERMISSION_LABELS[p]?.[1]}</small>
                </span>
              </label>
            ))}
          </fieldset>
          <div className="actions">
            <button type="submit">Save grant</button>
          </div>
        </form>
      </section>
    </div>
  );
}

function Audit({ token }: { token: string }) {
  const [data, setData] = useState<{
    data: AuditRecord[];
    verification: { valid: boolean; records: number };
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    cp<{ data: AuditRecord[]; verification: { valid: boolean; records: number } }>(
      token,
      '/v1/audit?limit=100',
    )
      .then(setData)
      .catch((e: unknown) => setError(errorText(e)));
  }, [token]);
  let body: ReactNode = <p className="muted">Loading…</p>;
  if (data !== null) {
    body = (
      <>
        <p>
          Hash chain:{' '}
          {data.verification.valid ? <Badge value="succeeded" /> : <Badge value="failed" />} (
          {data.verification.records} records verified)
        </p>
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>When</th>
              <th>Actor</th>
              <th>Action</th>
              <th>Entity</th>
            </tr>
          </thead>
          <tbody>
            {data.data.map((r) => (
              <tr key={r.sequence} title={`correlation ${r.correlation_id}`}>
                <td>{r.sequence}</td>
                <td>{new Date(r.recorded_at).toLocaleString()}</td>
                <td className="mono">{r.actor_subject}</td>
                <td>
                  <span className="chip">{r.action}</span>
                </td>
                <td>
                  {r.entity_type} {r.entity_id.slice(0, 8)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </>
    );
  }
  return (
    <section className="panel" aria-labelledby="audit">
      <h1 id="audit">Control Plane audit</h1>
      <ErrorText text={error} />
      {body}
    </section>
  );
}
