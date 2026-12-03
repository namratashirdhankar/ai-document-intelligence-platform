import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';

import { fixture } from './fixture.js';

test('owned and anonymous documents remain isolated across list, read and chat', async () => {
  await fixture(async ({ base, alice, bob }) => {
    const upload = async token => {
      const form = new FormData(); form.append('file', new Blob(['synthetic']), 'example.txt');
      const res = await fetch(`${base}/documents`, { method: 'POST', body: form,
        headers: token ? { authorization: `Bearer ${token}` } : {} });
      assert.equal(res.status, 202); return (await res.json()).id;
    };
    const privateId = await upload(alice), anonymousId = await upload();
    for (const token of [undefined, alice, bob]) {
      const headers = token ? { authorization: `Bearer ${token}` } : {};
      const list = await (await fetch(`${base}/documents`, { headers })).json();
      assert.deepEqual(list.map(d => d.id), token === alice ? [privateId] : token === bob ? [] : [anonymousId]);
      const read = await fetch(`${base}/documents/${privateId}`, { headers });
      assert.equal(read.status, token === alice ? 200 : 404);
      const chat = await fetch(`${base}/documents/${privateId}/chat`, { method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ question: 'What is documented?' }) });
      assert.equal(chat.status, token === alice ? 409 : 404);
    }
    const bad = await fetch(`${base}/documents`, { headers: { authorization: 'Bearer unknown' } });
    assert.equal(bad.status, 401);
  });
});

test('invalid token configuration fails closed', () => {
  assert.throws(() => createApp({ pool: {}, queue: {}, uploadDir: '/tmp/auth-config-test', apiTokens: { short: 'alice' } }), /32 characters/);
});
