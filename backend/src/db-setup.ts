import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { getDatabaseConfig } from './database-config.js';

async function setupDatabase() {
  const config = getDatabaseConfig();
  const schema = await readFile(new URL('../sql/schema.sql', import.meta.url), 'utf8');
  const client = new pg.Client({ ...config, connectionTimeoutMillis: 5000 });

  try {
    await client.connect();
    await client.query(schema);
  } finally {
    await client.end();
  }
}

try {
  await setupDatabase();
  console.log('PostgreSQL schema is ready.');
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Database setup failed. ${message}`);
  process.exitCode = 1;
}
