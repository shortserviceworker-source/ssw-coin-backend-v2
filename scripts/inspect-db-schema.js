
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
  'backup_records'
];

const expectedColumns = [
  { table: 'users', column: 'token_version' },
  { table: 'admin_users', column: 'two_factor_last_used_step' }
];

async function main() {
  const client = await pool.connect();

  try {
    await client.query('BEGIN READ ONLY');

    const tablesResult = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_type = 'BASE TABLE'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [expectedTables]
    );

    const foundTables = new Set(
      tablesResult.rows.map(row => row.table_name)
    );

    const columnsResult = await client.query(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (table_name, column_name) IN (
           ('users', 'token_version'),
           ('admin_users', 'two_factor_last_used_step')
         )`
    );

    const foundColumns = new Set(
      columnsResult.rows.map(
        row => row.table_name + '.' + row.column_name
      )
    );

    console.log('READ-ONLY DATABASE INSPECTION');
    console.log('TABLES');

    for (const name of expectedTables) {
      console.log(
        (foundTables.has(name) ? '[FOUND] ' : '[MISSING] ') + name
      );
    }

    console.log('REQUIRED MIGRATION COLUMNS');

    for (const item of expectedColumns) {
      const key = item.table + '.' + item.column;
      console.log(
        (foundColumns.has(key) ? '[FOUND] ' : '[MISSING] ') + key
      );
    }

    await client.query('ROLLBACK');
    console.log('READ ONLY: no database changes were made.');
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
