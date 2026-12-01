const express = require('express');
const rateLimit = require('express-rate-limit');
const { pool } = require('../services/db');
const { audit } = require('../services/audit');
const {
  generateSecret,
  verifyCodeStep,
  encryptSecret,
  decryptSecret
} = require('../services/totp');

const router = express.Router();
const aid = req => Number(req.user.sub);

const twoFactorLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many 2FA attempts. Please try again later.' }
});

router.post('/2fa/setup', twoFactorLimiter, async (req, res, next) => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');

    const admin = await c.query(
      `SELECT two_factor_enabled FROM admin_users
       WHERE user_id = $1 AND admin_status = 'active' FOR UPDATE`,
      [aid(req)]
    );

    if (!admin.rowCount) {
      await c.query('ROLLBACK');
      return res.status(403).json({ error: 'Active Admin access required' });
    }
    if (admin.rows[0].two_factor_enabled) {
      await c.query('ROLLBACK');
      return res.status(409).json({ error: 'Admin 2FA is already enabled' });
    }

    const secret = generateSecret();
    const encrypted = encryptSecret(secret);

    await c.query(
      `UPDATE admin_users
       SET two_factor_secret_encrypted = $1,
           two_factor_enabled = false,
           two_factor_last_used_step = NULL
       WHERE user_id = $2`,
      [encrypted, aid(req)]
    );

    const emailResult = await c.query(
      'SELECT email FROM users WHERE id = $1',
      [aid(req)]
    );
    const email = emailResult.rows[0]?.email || 'admin';
    const label = encodeURIComponent(`S.S.W COIN (${email})`);
    const uri = `otpauth://totp/${label}?secret=${secret}&issuer=S.S.W%20COIN&algorithm=SHA1&digits=6&period=30`;

    await audit(c, {
      adminId: aid(req),
      action: 'admin_2fa_setup_started',
      module: 'security',
      target: String(aid(req)),
      ip: req.ip
    });

    await c.query('COMMIT');
    return res.json({
      secret,
      otpauthUri: uri,
      message: 'Add this account to an authenticator app, then confirm with the current six-digit code. This secret is shown only during setup.'
    });
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally {
    c.release();
  }
});

router.post('/2fa/confirm', twoFactorLimiter, async (req, res, next) => {
  const code = String(req.body?.code || '');
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Six-digit authenticator code is required' });
  }

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const result = await c.query(
      `SELECT two_factor_secret_encrypted, two_factor_enabled,
              two_factor_last_used_step
       FROM admin_users
       WHERE user_id = $1 AND admin_status = 'active' FOR UPDATE`,
      [aid(req)]
    );

    if (!result.rowCount || !result.rows[0].two_factor_secret_encrypted) {
      await c.query('ROLLBACK');
      return res.status(400).json({ error: 'Start 2FA setup first' });
    }
    if (result.rows[0].two_factor_enabled) {
      await c.query('ROLLBACK');
      return res.status(409).json({ error: 'Admin 2FA is already enabled' });
    }

    const secret = decryptSecret(result.rows[0].two_factor_secret_encrypted);
    const matchedStep = verifyCodeStep(secret, code);
    if (matchedStep === null) {
      await c.query('ROLLBACK');
      return res.status(400).json({ error: 'Authenticator code is incorrect' });
    }

    const lastUsed = result.rows[0].two_factor_last_used_step;
    if (lastUsed !== null && matchedStep <= Number(lastUsed)) {
      await c.query('ROLLBACK');
      return res.status(409).json({ error: 'This authenticator code has already been used. Wait for a new code.' });
    }

    await c.query(
      `UPDATE admin_users
       SET two_factor_enabled = true, two_factor_last_used_step = $1
       WHERE user_id = $2`,
      [matchedStep, aid(req)]
    );

    await audit(c, {
      adminId: aid(req),
      action: 'admin_2fa_enabled',
      module: 'security',
      target: String(aid(req)),
      ip: req.ip
    });

    await c.query('COMMIT');
    return res.json({
      enabled: true,
      message: 'Admin two-factor authentication is now enabled.'
    });
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally {
    c.release();
  }
});

router.post('/2fa/disable', twoFactorLimiter, async (req, res, next) => {
  const code = String(req.body?.code || '');
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Six-digit authenticator code is required' });
  }

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const result = await c.query(
      `SELECT two_factor_secret_encrypted, two_factor_enabled,
              two_factor_last_used_step
       FROM admin_users
       WHERE user_id = $1 AND admin_status = 'active' FOR UPDATE`,
      [aid(req)]
    );

    if (!result.rowCount || !result.rows[0].two_factor_enabled ||
        !result.rows[0].two_factor_secret_encrypted) {
      await c.query('ROLLBACK');
      return res.status(400).json({ error: 'Admin 2FA is not enabled' });
    }

    const secret = decryptSecret(result.rows[0].two_factor_secret_encrypted);
    const matchedStep = verifyCodeStep(secret, code);
    if (matchedStep === null) {
      await c.query('ROLLBACK');
      return res.status(400).json({ error: 'Authenticator code is incorrect' });
    }

    const lastUsed = result.rows[0].two_factor_last_used_step;
    if (lastUsed !== null && matchedStep <= Number(lastUsed)) {
      await c.query('ROLLBACK');
      return res.status(409).json({ error: 'This authenticator code has already been used. Wait for a new code.' });
    }

    await c.query(
      `UPDATE admin_users
       SET two_factor_enabled = false,
           two_factor_secret_encrypted = NULL,
           two_factor_last_used_step = NULL
       WHERE user_id = $1`,
      [aid(req)]
    );

    await audit(c, {
      adminId: aid(req),
      action: 'admin_2fa_disabled',
      module: 'security',
      target: String(aid(req)),
      reason: 'Disabled after current authenticator code verification',
      ip: req.ip
    });

    await c.query('COMMIT');
    return res.json({ enabled: false });
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally {
    c.release();
  }
});

router.get('/2fa/status', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT two_factor_enabled FROM admin_users
       WHERE user_id = $1 AND admin_status = 'active'`,
      [aid(req)]
    );
    if (!result.rowCount) {
      return res.status(403).json({ error: 'Active Admin access required' });
    }
    return res.json({ enabled: result.rows[0].two_factor_enabled });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
