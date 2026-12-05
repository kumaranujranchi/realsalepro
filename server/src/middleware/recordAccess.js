/**
 * Object-level tenant isolation for routes addressed by record id (/:id).
 *
 * enforceTenantScope only checks a tenant_id the client sends; a route like DELETE /api/leads/:id
 * takes just an id, so without this guard a user of one workspace could read, change or delete
 * another workspace's records by id. requireOwnRecord(table) loads the record's tenant_id and lets
 * the request through only if it is the caller's tenant (platform users: any). A record of another
 * tenant answers 404, exactly like a missing one, so ids cannot be probed.
 */
import { query } from '../db/index.js';
import { isPlatformRole } from './auth.js';

// Fixed list: the table name is interpolated into SQL.
const TENANT_TABLES = new Set([
  'leads', 'sales', 'payments', 'projects', 'project_units', 'site_visits', 'sales_targets',
  'profiles', 'tenant_roles', 'departments', 'notifications', 'incentives', 'support_tickets',
]);

/** Tenant id of the record, null if it has none, or undefined if it does not exist / the id is malformed. */
export async function recordTenantId(table, id) {
  if (!TENANT_TABLES.has(table)) throw new Error(`requireOwnRecord: unknown table ${table}`);
  try {
    const r = await query(`SELECT tenant_id FROM ${table} WHERE id = $1`, [id]);
    return r.rows[0] ? r.rows[0].tenant_id : undefined;
  } catch (err) {
    if (err.code === '22P02') return undefined; // invalid uuid / integer syntax
    throw err;
  }
}

export function requireOwnRecord(table, param = 'id') {
  if (!TENANT_TABLES.has(table)) throw new Error(`requireOwnRecord: unknown table ${table}`);
  return async (req, res, next) => {
    try {
      const tenantId = await recordTenantId(table, req.params[param]);
      if (tenantId === undefined) return res.status(404).json({ error: 'Not found' });
      if (!isPlatformRole(req.user)) {
        if (!req.user?.tenant_id || tenantId === null || String(tenantId) !== String(req.user.tenant_id)) {
          return res.status(404).json({ error: 'Not found' });
        }
      }
      return next();
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  };
}
