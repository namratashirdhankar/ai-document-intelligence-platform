import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Runs in a child process so the time zone is fixed before pg and db.js load.
const probe = `
  import pg from 'pg';
  await import(${JSON.stringify(new URL('./db.js', import.meta.url).href)});
  const value = pg.types.getTypeParser(pg.types.builtins.DATE)('2026-12-01');
  process.stdout.write(JSON.stringify({ value, json: JSON.stringify({ d: value }) }));
`;
for (const tz of ['Asia/Kolkata', 'America/Los_Angeles', 'UTC']) {
  test(`SQL DATE values keep their calendar day in ${tz}`, () => {
    const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, TZ: tz, DATABASE_URL: 'postgresql://unused@127.0.0.1:1/none' },
    }).toString());
    assert.equal(out.value, '2026-12-01');
    assert.equal(out.json, '{"d":"2026-12-01"}');
  });
}
