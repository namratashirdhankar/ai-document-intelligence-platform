import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createApp } from './app.js';

async function withServer(app, fn) {
  const server = app.listen(0);
  const port = server.address().port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('health endpoint returns ok', async () => {
  const app = createApp({ pool: {}, queue: {}, uploadDir: '/tmp/aidoc-test-health' });
  await withServer(app, async base => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });
});

test('upload without a file is rejected', async () => {
  const app = createApp({ pool: {}, queue: {}, uploadDir: '/tmp/aidoc-test-missing' });
  await withServer(app, async base => {
    const res = await fetch(`${base}/documents`, { method: 'POST' });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'file is required' });
  });
});

test('unknown document returns 404', async () => {
  const pool = { query: async () => ({ rows: [] }) };
  const app = createApp({ pool, queue: {}, uploadDir: '/tmp/aidoc-test-notfound' });
  await withServer(app, async base => {
    const res = await fetch(`${base}/documents/00000000-0000-0000-0000-000000000000`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'not found' });
  });
});

test('upload persists metadata and enqueues processing', async () => {
  const uploadDir = '/tmp/aidoc-test-upload';
  fs.rmSync(uploadDir, { recursive: true, force: true });
  const queries = [];
  const jobs = [];
  const pool = { query: async (...args) => { queries.push(args); return { rows: [] }; } };
  const queue = { add: async (...args) => { jobs.push(args); } };
  const app = createApp({ pool, queue, uploadDir });

  await withServer(app, async base => {
    const form = new FormData();
    form.append('file', new Blob(['hello invoice']), 'invoice.txt');
    const res = await fetch(`${base}/documents`, { method: 'POST', body: form });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.status, 'queued');
    assert.ok(body.id);

    assert.equal(queries.length, 1);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0][0], 'process-document');
    assert.equal(jobs[0][1].documentId, body.id);
    assert.ok(fs.existsSync(jobs[0][1].filePath));
  });

  fs.rmSync(uploadDir, { recursive: true, force: true });
});

test('prescription demo is disabled by default and does not proxy', async (t) => {
  const priorFlag = process.env.ASK_PRESCRIPTIONS_DEMO_ENABLED;
  delete process.env.ASK_PRESCRIPTIONS_DEMO_ENABLED;
  t.after(() => {
    if (priorFlag !== undefined) process.env.ASK_PRESCRIPTIONS_DEMO_ENABLED = priorFlag;
  });
  const app = createApp({
    pool: {}, queue: {}, uploadDir: '/tmp/aidoc-test-demo-disabled',
    fetchDemo: () => assert.fail('Unexpected demo upstream call'),
  });
  await withServer(app, async base => {
    const status = await fetch(`${base}/prescription-demo/status`);
    assert.equal(status.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await status.json(), { enabled: false });
    const response = await fetch(`${base}/prescription-demo/chat`, { method: 'POST' });
    assert.equal(response.status, 404);
  });
});

test('prescription demo proxies only a bounded question without touching the documents pipeline', async () => {
  const calls = [];
  const app = createApp({
    pool: { query: () => assert.fail('Unexpected database query') },
    queue: { add: () => assert.fail('Unexpected queue write') },
    uploadDir: '/tmp/aidoc-test-demo-proxy', prescriptionDemoEnabled: true, llmUrl: 'http://llm.invalid:8001',
    fetchDemo: async (url, options) => {
      calls.push({ url, options });
      return Response.json({ answer: 'Fictional answer', sourceRecordIds: ['AL-001'], internal: true });
    },
  });
  await withServer(app, async base => {
    const status = await fetch(`${base}/prescription-demo/status`);
    assert.deepEqual(await status.json(), { enabled: true });
    const url = `${base}/prescription-demo/chat`;
    const post = body => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    assert.equal((await post(JSON.stringify({ question: 'Follow-up?', profile: 'bob' }))).status, 400);
    assert.equal((await post(JSON.stringify({ question: 'x'.repeat(2001) }))).status, 400);
    assert.equal((await post('{')).status, 400);
    assert.equal((await post(JSON.stringify({ question: 'x'.repeat(17_000) }))).status, 413);
    assert.equal((await fetch(url, { method: 'POST', body: '{"question":"Follow-up?"}' })).status, 415);
    const preflight = await fetch(url, {
      method: 'OPTIONS', headers: { Origin: 'https://other.invalid', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
    assert.equal(calls.length, 0);

    const response = await post(JSON.stringify({ question: '  Follow-up?  ' }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { answer: 'Fictional answer', sourceRecordIds: ['AL-001'] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://llm.invalid:8001/prescription-demo/chat');
    assert.equal(calls[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].options.body), { question: 'Follow-up?' });
    assert.ok(calls[0].options.signal instanceof AbortSignal);
  });
});

test('prescription demo does not expose internal upstream errors', async () => {
  const app = createApp({
    pool: {}, queue: {}, uploadDir: '/tmp/aidoc-test-demo-error',
    prescriptionDemoEnabled: true, llmUrl: 'http://llm.invalid:8001',
    fetchDemo: async () => { throw new Error('sensitive upstream diagnostic'); },
  });
  await withServer(app, async base => {
    const response = await fetch(`${base}/prescription-demo/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'Follow-up?' }),
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'The prescription demo is unavailable' });
  });
});
