#!/usr/bin/env node
/**
 * Runs the organization-to-property workflow against the RUNNING local stack, through the same
 * proxied paths the two web apps use (Control Plane web :5174, cell web :5173). Creates real records
 * in PostgreSQL (hos_cp and hos_dev); nothing is mocked. Development only.
 *
 *   node tools/local/demo-workflow.mjs [operator subject] [hotel admin subject]
 */
const CP_WEB = 'http://127.0.0.1:5174';
const CELL_WEB = 'http://127.0.0.1:5173';
const operator = process.argv[2] ?? 'leptron.admin';
const hotelAdmin = process.argv[3] ?? `admin.${Date.now().toString(36)}`;
const suffix = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');

async function request(base, path, { token, method = 'GET', body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'idempotency-key': crypto.randomUUID() } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  const parsed = text === '' ? {} : JSON.parse(text);
  if (!response.ok)
    throw new Error(`${method} ${path} -> ${response.status} ${JSON.stringify(parsed)}`);
  return parsed;
}
const signIn = async (base, issuer, subject) =>
  (await request(base, '/idp/token', { method: 'POST', body: { issuer, subject } })).access_token;
const step = (text) => console.log(`\n▶ ${text}`);

step(`Leptron operator "${operator}" signs in to the Control Plane`);
const op = await signIn(CP_WEB, 'operators', operator);
const me = await request(CP_WEB, '/cp/v1/me', { token: op });
console.log(`  ${me.display_name}: ${me.permissions.join(', ')}`);

step(
  'Create the customer organization (provisioned in the cell, first-administrator invitation issued)',
);
const created = await request(CP_WEB, '/cp/v1/organizations', {
  token: op,
  method: 'POST',
  body: { display_name: `Demo Hotels ${suffix}`, first_administrator_name: 'Demo Administrator' },
});
const org = created.organization;
console.log(`  ${org.display_name} ${org.id}: ${org.provisioning_status}`);
if (created.first_administrator_invitation === null) throw new Error('no invitation returned');

step('Provision a property with its configuration');
const provisioned = await request(CP_WEB, `/cp/v1/organizations/${org.id}/properties`, {
  token: op,
  method: 'POST',
  body: {
    display_name: 'Demo Seaside Resort',
    country_code: 'IN',
    configuration: {
      'localization.time_zone': 'Asia/Kolkata',
      'localization.currency': 'INR',
      'localization.default_language': 'en',
    },
  },
});
const property = provisioned.property;
console.log(
  `  ${property.display_name} ${property.id}: ${property.lifecycle_status}, config v${property.applied_config_version}`,
);

step('Change the property configuration (new template snapshot in the cell)');
const configured = await request(CP_WEB, `/cp/v1/properties/${property.id}/configuration`, {
  token: op,
  method: 'PUT',
  body: {
    'localization.time_zone': 'Asia/Kolkata',
    'localization.currency': 'INR',
    'localization.default_language': 'hi',
  },
});
console.log(
  `  config v${configured.property.config_version}, applied v${configured.property.applied_config_version}`,
);

step(`Hotel administrator "${hotelAdmin}" accepts the invitation in the cell web app`);
const staff = await signIn(CELL_WEB, 'staff', hotelAdmin);
const user = await request(CELL_WEB, `/api/v1/organizations/${org.id}/invitations/accept`, {
  token: staff,
  method: 'POST',
  body: { token: created.first_administrator_invitation.token },
});
console.log(`  ${user.display_name}: ${user.status}`);

step('The hotel administrator reads cell data');
const memberships = await request(CELL_WEB, '/api/v1/me', { token: staff });
const properties = await request(CELL_WEB, `/api/v1/organizations/${org.id}/properties`, {
  token: staff,
});
const config = await request(
  CELL_WEB,
  `/api/v1/organizations/${org.id}/properties/${property.id}/configuration`,
  { token: staff },
);
console.log(`  member of: ${memberships.organizations.join(', ')}`);
console.log(
  `  properties: ${properties.data.map((p) => `${p.display_name} (${p.status})`).join(', ')}`,
);
console.log(
  `  language: ${config.settings['localization.default_language'].value} from ${config.settings['localization.default_language'].source}, template v${config.template.version}`,
);

step('Deactivate, then reactivate, the property from the Control Plane');
for (const status of ['inactive', 'active']) {
  const r = await request(CP_WEB, `/cp/v1/properties/${property.id}/status`, {
    token: op,
    method: 'PATCH',
    body: { status },
  });
  const cell = await request(CELL_WEB, `/api/v1/organizations/${org.id}/properties`, {
    token: staff,
  });
  console.log(
    `  Control Plane: ${r.property.lifecycle_status}; cell: ${cell.data.find((p) => p.id === property.id).status}`,
  );
}

step('Control Plane audit chain');
const audit = await request(CP_WEB, '/cp/v1/audit?limit=5', { token: op });
console.log(
  `  valid=${audit.verification.valid}, ${audit.verification.records} records; latest: ${audit.data[0].action}`,
);
console.log('\nWorkflow completed.');
