import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { OPERATOR_PERMISSIONS } from '../domain/permissions.js';
import { appendAudit, createPool, migrate, transaction } from './database.js';

/**
 * Control Plane database commands.
 *   setup   LOCAL ONLY: create the hos_cp_owner and hos_cp_app roles and the hos_cp database on a
 *           throwaway cluster (CP_ADMIN_URL), then migrate.
 *   migrate apply pending migrations as the schema owner (CP_MIGRATOR_URL).
 *   grant <subject> <display name> [permission...]
 *           LOCAL bootstrap of an operator grant (all permissions when none are given); recorded
 *           in the Control Plane audit. Later grants are managed through the API.
 */
function required(name: string): string {
  const value = process.env[name]?.trim() ?? '';
  if (value === '') throw new Error(`${name} is required`);
  return value;
}

async function setup(): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('setup is for local development only');
  const admin = new pg.Client({ connectionString: required('CP_ADMIN_URL') });
  await admin.connect();
  try {
    for (const role of ['hos_cp_owner', 'hos_cp_app']) {
      const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      if (exists.rowCount === 0) {
        await admin.query(
          `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
        );
        process.stdout.write(`created role ${role}\n`);
      }
    }
    const db = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'hos_cp'");
    if (db.rowCount === 0) {
      await admin.query('CREATE DATABASE hos_cp OWNER hos_cp_owner');
      process.stdout.write(`created database hos_cp\n`);
    }
    await admin.query('REVOKE ALL ON DATABASE hos_cp FROM PUBLIC');
    await admin.query('GRANT CONNECT ON DATABASE hos_cp TO hos_cp_app');
  } finally {
    await admin.end();
  }
  await runMigrate();
}

async function runMigrate(): Promise<void> {
  const applied = await migrate(required('CP_MIGRATOR_URL'));
  const detail = applied.length > 0 ? ` (${applied.join(', ')})` : '';
  process.stdout.write(`migrate: ${applied.length} applied${detail}\n`);
}

async function grant(
  subject: string | undefined,
  displayName: string | undefined,
  permissions: string[],
) {
  if (process.env.NODE_ENV === 'production') throw new Error('grant is a local bootstrap command');
  if (subject === undefined || displayName === undefined)
    throw new Error('usage: grant <subject> <display name> [permission...]');
  const chosen = permissions.length > 0 ? permissions : [...OPERATOR_PERMISSIONS];
  const unknown = chosen.filter((p) => !(OPERATOR_PERMISSIONS as readonly string[]).includes(p));
  if (unknown.length > 0) throw new Error(`unknown permissions: ${unknown.join(', ')}`);
  const pool = createPool(required('CP_DATABASE_URL'), 'hos-cp-cli');
  try {
    await transaction(pool, async (client) => {
      await client.query(
        `INSERT INTO cp.operator_grant (subject, display_name, permissions, status, created_by, updated_by)
         VALUES ($1, $2, $3, 'active', 'local-cli', 'local-cli')
         ON CONFLICT (subject) DO UPDATE SET display_name = EXCLUDED.display_name, permissions = EXCLUDED.permissions,
           status = 'active', version = cp.operator_grant.version + 1, updated_at = now(), updated_by = 'local-cli'`,
        [subject, displayName, chosen],
      );
      await appendAudit(client, {
        actor: 'local-cli',
        action: 'cp.operator.granted',
        entityType: 'operator',
        entityId: subject,
        correlationId: randomUUID(),
        payload: { permissions: chosen },
      });
    });
    process.stdout.write(`granted ${subject}: ${chosen.join(', ')}\n`);
  } finally {
    await pool.end();
  }
}

// `pnpm run grant:local -- <subject> ...` passes the `--` separator through; it is not an argument.
const [command, ...args] = process.argv.slice(2).filter((a, i) => !(a === '--' && i <= 1));
try {
  if (command === 'setup') await setup();
  else if (command === 'migrate') await runMigrate();
  else if (command === 'grant') await grant(args[0], args[1], args.slice(2));
  else
    throw new Error(
      'usage: db-cli setup | migrate | grant <subject> <display name> [permission...]',
    );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
