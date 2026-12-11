import type { ClientConfig } from 'pg';

export function getDatabaseConfig(): ClientConfig {
  const database = process.env.DB_NAME;
  const user = process.env.DB_USER;
  const password = process.env.DB_PASSWORD;

  if (database && user && password) {
    return {
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT || 5432),
      database,
      user,
      password,
    };
  }

  const connectionString = process.env.DATABASE_URL;
  if (connectionString) return { connectionString };

  throw new Error('Set DATABASE_URL or configure DB_NAME, DB_USER, and DB_PASSWORD.');
}
