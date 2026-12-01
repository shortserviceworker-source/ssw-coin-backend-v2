const { pool } = require('./db');
async function audit(client, { adminId, action, module, target = null, oldValues = null, newValues = null, reason = null, ip = null }) {
  await client.query(
    `INSERT INTO admin_audit_logs(admin_user_id, action, module_name, target_reference, old_values, new_values, reason, ip_address)
     VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8)`,
    [adminId, action, module, target, oldValues ? JSON.stringify(oldValues) : null, newValues ? JSON.stringify(newValues) : null, reason, ip]
  );
}
async function auditPool(args) { const c = await pool.connect(); try { await c.query('BEGIN'); await audit(c,args); await c.query('COMMIT'); } catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } }
module.exports = { audit, auditPool };
