const jwt = require('jsonwebtoken');
const { pool } = require('../services/db');

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  try {
    const claims = jwt.verify(token, process.env.JWT_SECRET, { issuer: 'ssw-coin-api' });
    const id = Number(claims.sub);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(401).json({ error: 'Invalid session' });
    const q = await pool.query(
      'SELECT account_status,email_verified,token_version FROM users WHERE id=$1',
      [id]
    );
    if (!q.rowCount || q.rows[0].account_status !== 'active' || !q.rows[0].email_verified) {
      return res.status(403).json({ error: 'Account is inactive or email is not verified' });
    }
    const currentVersion = Number(q.rows[0].token_version);
    const tokenVersion = Number(claims.ver);
    if (
      !Number.isSafeInteger(currentVersion) || currentVersion < 0 ||
      !Number.isSafeInteger(tokenVersion) || tokenVersion !== currentVersion
    ) {
      return res.status(401).json({ error: 'Session has been revoked. Please sign in again.' });
    }
    req.user = { ...claims, sub: String(id) };
    return next();
  } catch (e) {
    if (e.name === 'JsonWebTokenError' || e.name === 'TokenExpiredError' || e.name === 'NotBeforeError') {
      return res.status(401).json({ error: 'Invalid or expired session' });
    }
    return next(e);
  }
}

function requireAdmin(permission) {
  return async (req, res, next) => {
    try {
      const id = Number(req.user?.sub);
      if (!Number.isSafeInteger(id) || id < 1) return res.status(401).json({ error: 'Invalid session' });
      const q = await pool.query(`SELECT ar.role_name, ap.permission_code
        FROM admin_users au JOIN admin_user_roles aur ON aur.admin_user_id=au.user_id
        JOIN admin_roles ar ON ar.id=aur.role_id
        LEFT JOIN admin_role_permissions arp ON arp.role_id=ar.id
        LEFT JOIN admin_permissions ap ON ap.id=arp.permission_id
        WHERE au.user_id=$1 AND au.admin_status='active'`, [id]);
      if (!q.rowCount) return res.status(403).json({ error: 'Active Admin access required' });
      const permissions = new Set(q.rows.map(x => x.permission_code).filter(Boolean));
      if (permission && !permissions.has(permission)) return res.status(403).json({ error: 'Permission denied', required: permission });
      req.admin = { id, roles: [...new Set(q.rows.map(x => x.role_name))], permissions };
      return next();
    } catch (e) { return next(e); }
  };
}
module.exports = { requireAuth, requireAdmin };
