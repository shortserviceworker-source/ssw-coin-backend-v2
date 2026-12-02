
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not configured.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: false,
  max: 1,
  connectionTimeoutMillis: 5000
});

const expectedTables = [
  'users',
  'admin_users',
  'telegram_settings',
  'telegram_members',
  'system_controls',
  'payment_method_settings',
  'task_daily_settings',
  'report_exports',
  'backup_records',
  'schema_migrations'
];

async function main() {
  const client = await pool.connect();

  try {
    await client.query('BEGIN READ ONLY');

    const result = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
       AND table_type = 'BASE TABLE'
       AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [expectedTables]
    );

    const found = new Set(
      result.rows.map(row => row.table_name)
    );

    console.log('READ-ONLY DATABASE INSPECTION');

    for (const name of expectedTables) {
      console.log(
        (found.has(name) ? '[FOUND] ' : '[MISSING] ') + name
      );
    }

    console.log('No database changes were made.');

    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
}

main()
  .catch(error => {
    console.error('Inspection failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
