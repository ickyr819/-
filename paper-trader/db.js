import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

const databaseUrl = process.env.DATABASE_URL?.trim() ?? '';
const published = (process.env.CURSOR_APP_ID?.trim() ?? '') !== '';
const cache = globalThis;

export async function sql(text, params = []) {
  if (databaseUrl !== '') {
    cache.dbPool ??= new pg.Pool({ connectionString: databaseUrl, max: 5 });
    return (await cache.dbPool.query(text, params)).rows;
  }
  const building =
    process.env.npm_lifecycle_event === 'build' || process.env.NEXT_PHASE === 'phase-production-build';
  if (published && !building) {
    throw new Error('DATABASE_URL is not set: declare the database in cursor-app.json and publish again');
  }
  cache.dbLocal ??= startLocal().catch((error) => {
    cache.dbLocal = undefined;
    throw error;
  });
  return (await (await cache.dbLocal).query(text, params)).rows;
}

async function startLocal() {
  const db = new PGlite(process.env.NODE_ENV === 'production' ? undefined : '.pglite');
  try {
    await db.exec('create table if not exists schema_migrations (name text primary key)');
    const done = new Set(
      (await db.query('select name from schema_migrations')).rows.map((r) => r.name),
    );
    const files = (await readdir('migrations').catch(() => [])).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files.filter((f) => !done.has(f))) {
      await db.transaction(async (tx) => {
        await tx.exec(await readFile(`migrations/${file}`, 'utf8'));
        await tx.query('insert into schema_migrations (name) values ($1)', [file]);
      });
    }
    return db;
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}

export async function loadState() {
  const rows = await sql('select payload from paper_state where id = $1', ['default']);
  if (!rows[0]?.payload) return undefined;
  try {
    return JSON.parse(rows[0].payload);
  } catch {
    return undefined;
  }
}

export async function saveState(payload) {
  await sql(
    `insert into paper_state (id, payload, updated_at)
     values ($1, $2, now())
     on conflict (id) do update set payload = excluded.payload, updated_at = now()`,
    ['default', payload],
  );
}
