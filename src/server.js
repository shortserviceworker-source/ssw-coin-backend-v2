
require('dotenv').config();

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required');
}

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 64) {
  throw new Error('JWT_SECRET must be at least 64 characters');
}

const app = require('./app');
const { pool } = require('./services/db');

const port = Number(process.env.PORT || 4000);

async function inspectDatabase() {
  let client;

  try {
    client = await pool.connect();
    await client.query('BEGIN READ ONLY');

    const tables = [
      'users',
      'admin_users',
      'telegram_settings',
      'telegram_members',
      'system_controls',
      'payment_method_settings',
      'task_daily_settings',
      'report_exports',
      'backup_records'
    ];

    const result = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
       AND table_type = 'BASE TABLE'
       AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [tables]
    );

    const found = new Set(
      result.rows.map(row => row.table_name)
    );

    console.log('READ-ONLY DATABASE INSPECTION');
    console.log('TABLE CHECK');

    for (const name of tables) {
      console.log(
        (found.has(name) ? '[FOUND] ' : '[MISSING] ') + name
      );
    }

    const columns = [
      ['users', 'token_version'],
      ['admin_users', 'two_factor_last_used_step']
    ];

    const columnResult = await client.query(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
       AND (table_name, column_name) IN (
         ('users', 'token_version'),
         ('admin_users', 'two_factor_last_used_step')
       )`
    );

    const foundColumns = new Set(
      columnResult.rows.map(
        row => row.table_name + '.' + row.column_name
      )
    );

    console.log('REQUIRED COLUMN CHECK');

    for (const [table, column] of columns) {
      const key = table + '.' + column;

      console.log(
        (foundColumns.has(key) ? '[FOUND] ' : '[MISSING] ') + key
      );
    }

    await client.query('ROLLBACK');
    console.log('READ ONLY: no database changes were made.');

  } catch (error) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {}
    }

    console.error('Database inspection failed:', error.message);

  } finally {
    if (client) client.release();
  }
}

const server = app.listen(port, () => {
  console.log(`S.S.W COIN API v1.2.0 listening on port ${port}`);
  inspectDatabase();
});

async function shutdown() {
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
