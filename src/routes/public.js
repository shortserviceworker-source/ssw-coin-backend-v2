const router = require('express').Router();
const { pool } = require('../services/db');

const DEFAULT_TELEGRAM_CHANNEL = 'https://t.me/SSWCOINChannel';

router.get('/settings/telegram', async (_req, res) => {
  try {
    const q = await pool.query(
      'SELECT channel_url FROM telegram_settings ORDER BY id DESC LIMIT 1'
    );

    const configuredUrl = q.rows[0]?.channel_url;

    return res.json({
      channel_url: configuredUrl ||
        process.env.TELEGRAM_CHANNEL_URL ||
        DEFAULT_TELEGRAM_CHANNEL
    });
  } catch (error) {
    if (error.code === '42P01') {
      return res.json({
        channel_url: process.env.TELEGRAM_CHANNEL_URL ||
          DEFAULT_TELEGRAM_CHANNEL,
        fallback: true
      });
    }

    console.error('Telegram settings lookup failed:', error.message);
    return res.status(503).json({
      error: 'Telegram settings are temporarily unavailable'
    });
  }
});

module.exports = router;
