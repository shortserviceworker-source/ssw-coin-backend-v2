
const router = require('express').Router();
const { z } = require('zod');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const { pool } = require('../services/db');
const { configured, sendMail } = require('../services/mailer');
const { decryptSecret, verifyCodeStep } = require('../services/totp');
const { requireAuth } = require('../middleware/auth');

const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
  two_factor_code: z.string().optional()
});

const registerSchema = z.object({
  full_name: z.string().trim().min(2).max(160),
  username: z.string().trim().min(3).max(50).regex(/^[a-zA-Z0-9_]+$/),
  email: z.string().email().max(254),
  password: z.string().min(10).max(128),
  country_code: z.string().regex(/^[A-Z]{2}$/),
  mobile_optional: z.string().trim().max(32).optional().nullable(),
  referral_code: z.string().trim().max(32).optional().nullable(),
  accept_terms: z.literal(true)
});

const sha = value =>
  crypto.createHash('sha256').update(value).digest('hex');

const randomToken = () =>
  crypto.randomBytes(32).toString('base64url');

const referralCode = () =>
  crypto.randomBytes(6).toString('hex').toUpperCase();

const appUrlWithParam = (param, value) => {
  if (!process.env.PUBLIC_APP_URL) {
    throw new Error('PUBLIC_APP_URL is required');
  }

  const url = new URL(process.env.PUBLIC_APP_URL);
  url.searchParams.set(param, value);
  return url.toString();
};

// REGISTER
router.post('/register', async (req, res, next) => {
  const p = registerSchema.safeParse(req.body);

  if (!p.success) {
    return res.status(400).json({
      error: 'Invalid registration details',
      details: p.error.flatten()
    });
  }

  if (!configured()) {
    return res.status(503).json({
      error: 'Registration is temporarily unavailable because email delivery is not configured.'
    });
  }

  const controls = await pool.query(
    'SELECT registration_enabled, maintenance_mode, maintenance_enabled FROM system_controls WHERE id=1'
  ).catch(next);

  if (!controls) return;

  if (
    !controls.rowCount ||
    !controls.rows[0].registration_enabled ||
    controls.rows[0].maintenance_mode ||
    controls.rows[0].maintenance_enabled
  ) {
    return res.status(403).json({
      error: 'Registration is temporarily unavailable'
    });
  }

  const d = p.data;
  const email = d.email.trim().toLowerCase();
  const username = d.username.trim();
  const token = randomToken();
  const c = await pool.connect();

  try {
    await c.query('BEGIN');

    const existing = await c.query(
      'SELECT 1 FROM users WHERE lower(email)=lower($1) OR lower(username)=lower($2)',
      [email, username]
    );

    if (existing.rowCount) {
      await c.query('ROLLBACK');
      return res.status(409).json({
        error: 'Email or username is already registered'
      });
    }

    let referrer = null;

    if (d.referral_code) {
      const rr = await c.query(
        "SELECT id FROM users WHERE referral_code=$1 AND account_status IN ('active','pending')",
        [d.referral_code]
      );

      if (!rr.rowCount) {
        await c.query('ROLLBACK');
        return res.status(400).json({
          error: 'Referral code is invalid'
        });
      }

      referrer = rr.rows[0].id;
    }

    const hash = await bcrypt.hash(d.password, 12);
    let code = referralCode();

    for (let i = 0; i < 4; i++) {
      const chk = await c.query(
        'SELECT 1 FROM users WHERE referral_code=$1',
        [code]
      );

      if (!chk.rowCount) break;
      code = referralCode();
    }

    const u = await c.query(
      `INSERT INTO users
       (full_name, username, email, password_hash, country_code,
        mobile_optional, referral_code, email_verified, account_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,false,'pending')
       RETURNING id,email`,
      [
        d.full_name,
        username,
        email,
        hash,
        d.country_code,
        d.mobile_optional || null,
        code
      ]
    );

    await c.query(
      'INSERT INTO user_profiles(user_id,profile_metadata) VALUES($1,$2::jsonb)',
      [
        u.rows[0].id,
        JSON.stringify({
          terms_accepted_at: new Date().toISOString(),
          terms_version: '1.0'
        })
      ]
    );

    if (referrer) {
      await c.query(
        'INSERT INTO referrals(referrer_id,referred_user_id,referral_code_used) VALUES($1,$2,$3)',
        [referrer, u.rows[0].id, d.referral_code]
      );
    }

    await c.query(
      "INSERT INTO email_verification_tokens(user_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '24 hours')",
      [u.rows[0].id, sha(token)]
    );

    const verifyUrl = appUrlWithParam('verify-email', token);

    await sendMail({
      to: email,
      subject: 'Verify your Easy & Fresh COIN account',
      text:
        `Hello ${d.full_name},\n\n` +
        `Verify your email within 24 hours: ${verifyUrl}\n\n` +
        'If you did not request this account, ignore this message.'
    });

    await c.query('COMMIT');

    return res.status(201).json({
      message: 'Registration created. Check your email to verify your account.',
      userId: u.rows[0].id
    });
  } catch (e) {
    await c.query('ROLLBACK');

    if (e.code === '23505') {
      return res.status(409).json({
        error: 'Email, username or referral code already exists'
      });
    }

    return next(e);
  } finally {
    c.release();
  }
});

// VERIFY EMAIL
router.post('/verify-email', async (req, res, next) => {
  const p = z.object({
    token: z.string().min(20).max(200)
  }).safeParse(req.body);

  if (!p.success) {
    return res.status(400).json({
      error: 'Verification token is required'
    });
  }

  const c = await pool.connect();

  try {
    await c.query('BEGIN');

    const t = await c.query(
      `SELECT id,user_id
       FROM email_verification_tokens
       WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW()
       FOR UPDATE`,
      [sha(p.data.token)]
    );

    if (!t.rowCount) {
      await c.query('ROLLBACK');
      return res.status(400).json({
        error: 'Verification link is invalid or expired'
      });
    }

    const account = await c.query(
      `UPDATE users
       SET email_verified=true,account_status='active',updated_at=NOW()
       WHERE id=$1
         AND email_verified=false
         AND account_status='pending'
       RETURNING id`,
      [t.rows[0].user_id]
    );

    if (!account.rowCount) {
      await c.query('ROLLBACK');
      return res.status(400).json({
        error: 'Account cannot be activated. Please contact support.'
      });
    }

    await c.query(
      'UPDATE email_verification_tokens SET used_at=NOW() WHERE id=$1',
      [t.rows[0].id]
    );

    await c.query(
      'UPDATE referrals SET verified_at=NOW() WHERE referred_user_id=$1',
      [t.rows[0].user_id]
    );

    await c.query('COMMIT');

    return res.json({
      verified: true,
      message: 'Email verified. You can now sign in.'
    });
  } catch (e) {
    await c.query('ROLLBACK');
    return next(e);
  } finally {
    c.release();
  }
});

// PASSWORD RESET REQUEST
router.post('/password-reset/request', async (req, res, next) => {
  const p = z.object({
    email: z.string().email().max(254)
  }).safeParse(req.body);

  if (!p.success) {
    return res.status(400).json({
      error: 'Valid email is required'
    });
  }

  if (!configured()) {
    return res.status(503).json({
      error: 'Password reset email service is not configured'
    });
  }

  try {
    const q = await pool.query(
      "SELECT id,email,full_name FROM users WHERE lower(email)=lower($1) AND account_status IN ('active','pending')",
      [p.data.email.trim().toLowerCase()]
    );

    if (q.rowCount) {
      const token = randomToken();

      await pool.query(
        "INSERT INTO password_reset_tokens(user_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 minutes')",
        [q.rows[0].id, sha(token)]
      );

      const url = appUrlWithParam('reset-password', token);

      await sendMail({
        to: q.rows[0].email,
        subject: 'Easy & Fresh COIN password reset',
        text:
          `Hello ${q.rows[0].full_name},\n\n` +
          `Reset your password within 30 minutes: ${url}\n\n` +
          'If you did not request this, ignore this message.'
      });
    }

    return res.json({
      message: 'If the account exists, password reset instructions have been sent.'
    });
  } catch (e) {
    return next(e);
  }
});

// RESEND EMAIL VERIFICATION
router.post('/resend-verification', async (req, res, next) => {
  const p = z.object({
    email: z.string().email().max(254)
  }).safeParse(req.body);

  if (!p.success) {
    return res.status(400).json({
      error: 'Valid email is required'
    });
  }

  if (!configured()) {
    return res.status(503).json({
      error: 'Email delivery is not configured'
    });
  }

  try {
    const q = await pool.query(
      "SELECT id,email,full_name FROM users WHERE lower(email)=lower($1) AND email_verified=false AND account_status='pending'",
      [p.data.email.trim().toLowerCase()]
    );

    if (q.rowCount) {
      const token = randomToken();

      await pool.query(
        "UPDATE email_verification_tokens SET used_at=NOW() WHERE user_id=$1 AND used_at IS NULL",
        [q.rows[0].id]
      );

      await pool.query(
        "INSERT INTO email_verification_tokens(user_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '24 hours')",
        [q.rows[0].id, sha(token)]
      );

      const url = appUrlWithParam('verify-email', token);

      await sendMail({
        to: q.rows[0].email,
        subject: 'Verify your Easy & Fresh COIN account',
        text:
          `Hello ${q.rows[0].full_name},\n\n` +
          `Verify your email within 24 hours: ${url}`
      });
    }

    return res.json({
      message: 'If the account is pending verification, a new email has been sent.'
    });
  } catch (e) {
    return next(e);
  }
});

// CONFIRM PASSWORD RESET
router.post('/password-reset/confirm', async (req, res, next) => {
  const p = z.object({
    token: z.string().min(20).max(200),
    new_password: z.string().min(10).max(128)
  }).safeParse(req.body);

  if (!p.success) {
    return res.status(400).json({
      error: 'Valid token and a password of at least 10 characters are required'
    });
  }

  const c = await pool.connect();

  try {
    await c.query('BEGIN');

    const t = await c.query(
      `SELECT id,user_id
       FROM password_reset_tokens
       WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW()
       FOR UPDATE`,
      [sha(p.data.token)]
    );

    if (!t.rowCount) {
      await c.query('ROLLBACK');
      return res.status(400).json({
        error: 'Reset link is invalid or expired'
      });
    }

    const hash = await bcrypt.hash(p.data.new_password, 12);

    await c.query(
      'UPDATE users SET password_hash=$1,token_version=token_version+1,updated_at=NOW() WHERE id=$2',
      [hash, t.rows[0].user_id]
    );

    await c.query(
      'UPDATE password_reset_tokens SET used_at=NOW() WHERE user_id=$1 AND used_at IS NULL',
      [t.rows[0].user_id]
    );

    await c.query(
      'UPDATE user_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL',
      [t.rows[0].user_id]
    );

    await c.query('COMMIT');

    return res.json({
      reset: true,
      message: 'Password updated. Please sign in again.'
    });
  } catch (e) {
    await c.query('ROLLBACK');
    return next(e);
  } finally {
    c.release();
  }
});

// LOGIN
router.post('/login', async (req, res, next) => {
  const p = loginSchema.safeParse(req.body);

  if (!p.success) {
    return res.status(400).json({
      error: 'Valid email and password are required'
    });
  }

  try {
    const email = p.data.email.trim().toLowerCase();

    const controls = await pool.query(
      'SELECT login_enabled,maintenance_mode,maintenance_enabled FROM system_controls WHERE id=1'
    );

    if (
      !controls.rowCount ||
      !controls.rows[0].login_enabled ||
      controls.rows[0].maintenance_mode ||
      controls.rows[0].maintenance_enabled
    ) {
      return res.status(403).json({
        error: 'Login is temporarily unavailable'
      });
    }

    const q = await pool.query(
      `SELECT
         u.id,u.email,u.password_hash,u.email_verified,u.account_status,
         u.token_version,
         au.two_factor_enabled,au.two_factor_secret_encrypted,
         EXISTS(
           SELECT 1 FROM admin_users ax
           WHERE ax.user_id=u.id AND ax.admin_status='active'
         ) AS is_admin
       FROM users u
       LEFT JOIN admin_users au ON au.user_id=u.id
       WHERE lower(u.email)=$1`,
      [email]
    );

    const u = q.rows[0];

    if (!u || !u.password_hash || !(await bcrypt.compare(p.data.password, u.password_hash))) {
      return res.status(401).json({
        error: 'Email or password is incorrect'
      });
    }

    if (!u.email_verified) {
      return res.status(403).json({
        error: 'Email verification required'
      });
    }

    if (u.account_status !== 'active') {
      return res.status(403).json({
        error: 'Account is not active'
      });
    }

    if (u.is_admin && u.two_factor_enabled) {
      if (!p.data.two_factor_code) {
        return res.status(401).json({
          error: 'Authenticator code required',
          twoFactorRequired: true
        });
      }

      let secret;

      try {
        secret = decryptSecret(u.two_factor_secret_encrypted);
      } catch (e) {
        return res.status(503).json({
          error: 'Admin 2FA secret cannot be decrypted. Contact the system owner.'
        });
      }

      const matchedStep = verifyCodeStep(
        secret,
        p.data.two_factor_code
      );

      if (matchedStep === null) {
        return res.status(401).json({
          error: 'Authenticator code is incorrect',
          twoFactorRequired: true
        });
      }

      const stepUpdate = await pool.query(
        `UPDATE admin_users
         SET two_factor_last_used_step=$2
         WHERE user_id=$1
           AND (two_factor_last_used_step IS NULL OR two_factor_last_used_step < $2)
         RETURNING user_id`,
        [u.id, matchedStep]
      );

      if (!stepUpdate.rowCount) {
        return res.status(401).json({
          error: 'Authenticator code was already used. Wait for a new code.',
          twoFactorRequired: true
        });
      }
    }

    const currentVersion = Number(u.token_version);

    if (!Number.isSafeInteger(currentVersion) || currentVersion < 0) {
      return res.status(500).json({
        error: 'Account session security is not configured correctly'
      });
    }

    const expiresIn = process.env.JWT_EXPIRES_IN || '2h';

    const token = jwt.sign(
      { sub: String(u.id), ver: currentVersion },
      process.env.JWT_SECRET,
      {
        expiresIn,
        issuer: 'ssw-coin-api'
      }
    );

    if (u.is_admin) {
      await pool.query(
        'UPDATE admin_users SET last_login_at=NOW() WHERE user_id=$1',
        [u.id]
      );

      await pool.query(
        "INSERT INTO security_events(user_id,admin_user_id,event_type,severity,ip_address) VALUES($1,$1,'admin_login','normal',$2)",
        [u.id, req.ip]
      );
    }

    return res.json({
      accessToken: token,
      tokenType: 'Bearer',
      expiresIn,
      user: {
        id: u.id,
        email: u.email,
        isAdmin: u.is_admin
      }
    });
  } catch (e) {
    return next(e);
  }
});

// LOGOUT
router.post('/logout', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.user.sub);

    const result = await pool.query(
      `UPDATE users
       SET token_version=token_version+1,updated_at=NOW()
       WHERE id=$1
       RETURNING id`,
      [id]
    );

    if (!result.rowCount) {
      return res.status(401).json({
        error: 'Invalid session'
      });
    }

    await pool.query(
      'UPDATE user_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL',
      [id]
    );

    return res.json({
      ok: true,
      message: 'You have been signed out. Please sign in again.'
    });
  } catch (e) {
    return next(e);
  }
});

// GOOGLE LOGIN
router.post('/google', (_req, res) => {
  return res.status(501).json({
    error: 'Google OAuth is not configured. Add a verified OAuth client and server-side token validation before enabling this endpoint.'
  });
});

module.exports = router;
