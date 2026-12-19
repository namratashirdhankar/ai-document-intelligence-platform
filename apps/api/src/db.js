import { readFile } from 'node:fs/promises';
import pg from 'pg';
const { Pool } = pg;
// A SQL DATE has no time zone. By default pg turns it into a JS Date at local midnight, so on a server
// east of UTC (for example Asia/Kolkata) 2026-12-01 serialises as 2026-11-30T18:30:00Z. Keep it as text.
pg.types.setTypeParser(pg.types.builtins.DATE, value => value);
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
export async function initDb() {
  await pool.query(`CREATE TABLE IF NOT EXISTS documents (
    id UUID PRIMARY KEY,
    original_name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    status TEXT NOT NULL,
    ocr_text TEXT,
    result JSONB,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  for (const file of ['001_prescriptions.sql', '002_document_ownership.sql', '003_prescription_audit.sql', '004_retrieval.sql', '005_source_storage.sql', '006_keyword_only_chunks.sql']) {
    await pool.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
}
