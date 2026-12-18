import { PGlite } from '@electric-sql/pglite';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';

const alice = 'a'.repeat(40), bob = 'b'.repeat(40);
export async function fixture(fn, overrides = {}) {
  const db = new PGlite();
  await db.exec(`CREATE TABLE documents (id UUID PRIMARY KEY, original_name TEXT NOT NULL,
    file_path TEXT NOT NULL, status TEXT NOT NULL, ocr_text TEXT, result JSONB, error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());`);
  for (const migration of ['001_prescriptions.sql', '002_document_ownership.sql', '003_prescription_audit.sql', '004_retrieval.sql', '005_source_storage.sql', '006_keyword_only_chunks.sql']) {
    const sql = await readFile(new URL(`../migrations/${migration}`, import.meta.url), 'utf8');
    await db.exec(sql);
    await db.exec(sql); // startup migrations must be repeatable
  }
  const uploadDir = await mkdtemp(join(tmpdir(), 'ownership-'));
  const app = createApp({ pool: db, queue: { add: async () => {} }, uploadDir, apiTokens: { [alice]: 'alice', [bob]: 'bob' }, ...overrides });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn({ db, base, alice, bob }); }
  finally { await new Promise(resolve => server.close(resolve)); await db.close(); await rm(uploadDir, { recursive: true, force: true }); }
}

