import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './fixture.js';
import { RetrievalService, openAIEmbeddings, embeddingConfig, KEYWORD_ONLY_MODEL } from './retrieval/service.js';

const okEmbeddings = (texts) => new Response(JSON.stringify({ data: texts.map((_, index) => ({ index, embedding: [1, 0, 0] })) }), { status: 200 });
function recorder(respond = (body) => okEmbeddings(body.input)) {
  const calls = [];
  const fetchFn = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return respond(JSON.parse(init.body)); };
  return { calls, fetchFn };
}

test('embedding config: OpenAI default, explicit endpoint and key precedence', () => {
  assert.deepEqual(embeddingConfig({}), { baseUrl: 'https://api.openai.com/v1', key: '', model: 'text-embedding-3-small' });
  assert.equal(embeddingConfig({ OPENAI_API_KEY: 'sk-openai' }).key, 'sk-openai');
  assert.deepEqual(embeddingConfig({ EMBEDDING_API_KEY: 'sk-emb', OPENAI_API_KEY: 'sk-openai', EMBEDDING_BASE_URL: 'https://openrouter.ai/api/v1/', EMBEDDING_MODEL: 'openai/text-embedding-3-small' }),
    { baseUrl: 'https://openrouter.ai/api/v1', key: 'sk-emb', model: 'openai/text-embedding-3-small' });
  assert.equal(embeddingConfig({ EMBEDDING_API_KEY: 'sk-emb', OPENAI_API_KEY: 'sk-openai' }).key, 'sk-emb');
  // An OpenAI key is never sent to a non-OpenAI host.
  assert.equal(embeddingConfig({ OPENAI_API_KEY: 'sk-openai', EMBEDDING_BASE_URL: 'https://openrouter.ai/api/v1' }).key, '');
  assert.equal(embeddingConfig({ EMBEDDING_BASE_URL: '' , OPENAI_API_KEY: 'k' }).baseUrl, 'https://api.openai.com/v1');
  for (const bad of ['file:///etc/passwd', 'ftp://example.test/v1', 'not a url', 'https://', 'javascript:alert(1)'])
    assert.throws(() => embeddingConfig({ EMBEDDING_BASE_URL: bad }), /EMBEDDING_BASE_URL must be an http\(s\) URL/, bad);
  assert.equal(embeddingConfig({ EMBEDDING_BASE_URL: 'http://gateway.internal:8080/v1' }).baseUrl, 'http://gateway.internal:8080/v1');
  // Whitespace-only keys are unset: no embeddings, and no fallback to a blank bearer token.
  assert.equal(embeddingConfig({ EMBEDDING_API_KEY: '   ' }).key, '');
  assert.equal(embeddingConfig({ EMBEDDING_API_KEY: '  ', OPENAI_API_KEY: 'sk-openai' }).key, 'sk-openai');
  assert.equal(embeddingConfig({ EMBEDDING_API_KEY: ' sk-emb ' }).key, 'sk-emb');
  assert.equal(openAIEmbeddings({ env: { EMBEDDING_API_KEY: '  ' } }).available, false);
  assert.equal(openAIEmbeddings({ env: { OPENAI_API_KEY: '\t' } }).available, false);
});

test('embeddings call the configured base URL with the configured bearer key', async () => {
  const { calls, fetchFn } = recorder();
  const provider = openAIEmbeddings({ env: { EMBEDDING_API_KEY: 'sk-emb', EMBEDDING_BASE_URL: 'https://openrouter.ai/api/v1', EMBEDDING_MODEL: 'openai/text-embedding-3-small' }, fetchFn });
  assert.equal(provider.available, true);
  assert.deepEqual(await provider.embed(['a', 'b']), [[1, 0, 0], [1, 0, 0]]);
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/embeddings');
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-emb');
  assert.deepEqual(calls[0].body, { model: 'openai/text-embedding-3-small', input: ['a', 'b'] });

  const openai = recorder();
  await openAIEmbeddings({ env: { OPENAI_API_KEY: 'sk-openai' }, fetchFn: openai.fetchFn }).embed(['x']);
  assert.equal(openai.calls[0].url, 'https://api.openai.com/v1/embeddings');
  assert.equal(openai.calls[0].init.headers.authorization, 'Bearer sk-openai');
  assert.equal(openai.calls[0].body.model, 'text-embedding-3-small');
});

test('embedding provider errors: missing key 503, 429 503, others 502', async () => {
  const none = recorder();
  const missing = openAIEmbeddings({ env: {}, fetchFn: none.fetchFn });
  assert.equal(missing.available, false);
  await assert.rejects(missing.embed(['x']), e => e.status === 503);
  assert.equal(none.calls.length, 0);
  const busy = openAIEmbeddings({ env: { EMBEDDING_API_KEY: 'k' }, fetchFn: async () => new Response('{}', { status: 429 }) });
  await assert.rejects(busy.embed(['x']), e => e.status === 503 && /quota/.test(e.message));
  const broken = openAIEmbeddings({ env: { EMBEDDING_API_KEY: 'k' }, fetchFn: async () => new Response('nope', { status: 500 }) });
  await assert.rejects(broken.embed(['x']), e => e.status === 502 && !e.message.includes('k '));
  const offline = openAIEmbeddings({ env: { EMBEDDING_API_KEY: 'k' }, fetchFn: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(offline.embed(['x']), e => e.status === 502);
});

async function seed(db, service, docs) {
  for (const [id, owner, text] of docs) {
    await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id,ocr_text) VALUES ($1,'synthetic','/tmp','completed',$2,$3)", [id, owner, text]);
    await service.index(owner, id);
  }
}

test('without an embedding key: indexing stores keyword-only chunks and search falls back to keyword with owner isolation', async () => {
  await fixture(async ({ db }) => {
    const { calls, fetchFn } = recorder();
    const service = new RetrievalService(db, openAIEmbeddings({ env: {}, fetchFn }));
    const a = randomUUID(), b = randomUUID();
    await seed(db, service, [[a, 'alice', 'synthetic amoxicillin record for alice'], [b, 'bob', 'synthetic amoxicillin private bob record']]);
    const indexed = await service.index('alice', a);
    assert.equal(indexed.chunks, 1);
    assert.equal(indexed.embeddings, false);
    assert.equal(indexed.model, null);
    assert.match(indexed.warning, /keyword/);
    const { rows } = await db.query('SELECT owner_id,embedding,embedding_model FROM document_chunks ORDER BY owner_id');
    assert.deepEqual(rows.map(r => [r.owner_id, r.embedding, r.embedding_model]), [['alice', null, KEYWORD_ONLY_MODEL], ['bob', null, KEYWORD_ONLY_MODEL]]);
    await assert.rejects(service.index('bob', a), /not found/);

    for (const mode of ['hybrid', 'semantic']) {
      const found = await service.search('alice', { query: 'amoxicillin', mode });
      assert.equal(found.mode, 'keyword');
      assert.equal(found.requestedMode, mode);
      assert.equal(found.fallback, 'embeddings_unavailable');
      assert.deepEqual(found.results.map(r => r.source.documentId), [a]);
    }
    const bobs = await service.search('bob', { query: 'amoxicillin' });
    assert.deepEqual(bobs.results.map(r => r.source.documentId), [b]);
    assert.equal((await service.search('alice', { query: 'private bob' })).results.length, 0);
    assert.equal((await service.search('carol', { query: 'amoxicillin' })).results.length, 0);
    const keyword = await service.search('alice', { query: 'amoxicillin', mode: 'keyword' });
    assert.deepEqual(Object.keys(keyword), ['mode', 'results']);
    assert.equal(calls.length, 0, 'no embedding requests without a key');
    await assert.rejects(service.search('alice', { query: '', mode: 'hybrid' }), /invalid/);
  });
});

test('embedding outage during search falls back to keyword; indexing reports the failure', async () => {
  await fixture(async ({ db }) => {
    let down = false;
    const provider = { model: 'synthetic', available: true, embed: async texts => {
      if (down) throw Object.assign(new Error('Embedding service busy or quota exhausted'), { status: 503 });
      return texts.map(() => [1, 0]);
    } };
    const service = new RetrievalService(db, provider), a = randomUUID(), b = randomUUID();
    await seed(db, service, [[a, 'alice', 'synthetic heart record'], [b, 'bob', 'synthetic heart record bob']]);
    assert.equal((await service.search('alice', { query: 'heart' })).fallback, undefined);
    down = true;
    const found = await service.search('alice', { query: 'heart', mode: 'semantic' });
    assert.equal(found.fallback, 'embeddings_error');
    assert.deepEqual(found.results.map(r => r.source.documentId), [a]);
    await assert.rejects(service.index('alice', a), e => e.status === 503);
  });
});

test('HTTP: index and semantic search work without any embedding key', async () => {
  const saved = { ...process.env };
  for (const key of ['OPENAI_API_KEY', 'EMBEDDING_API_KEY', 'EMBEDDING_BASE_URL']) delete process.env[key];
  try {
    await fixture(async ({ db, base, alice, bob }) => {
      const id = randomUUID();
      await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id,ocr_text) VALUES ($1,'synthetic','/tmp','completed','alice','synthetic metformin record')", [id]);
      const post = (path, token, body) => fetch(base + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
      const indexed = await post(`/api/v1/documents/${id}/index`, alice);
      assert.equal(indexed.status, 200);
      assert.equal((await indexed.json()).embeddings, false);
      assert.equal((await post(`/api/v1/documents/${id}/index`, bob)).status, 404);
      const search = await post('/api/v1/search/semantic', alice, { query: 'metformin', mode: 'hybrid' });
      assert.equal(search.status, 200);
      const body = await search.json();
      assert.equal(body.fallback, 'embeddings_unavailable');
      assert.equal(body.results[0].source.documentId, id);
      const other = await (await post('/api/v1/search/semantic', bob, { query: 'metformin' })).json();
      assert.deepEqual(other.results, []);
    });
  } finally { process.env = saved; }
});

test('mixed corpus: hybrid keeps keyword-only chunks as lexical candidates; semantic reports skipping them', async () => {
  await fixture(async ({ db }) => {
    // Vector provider: "heart" texts point one way, everything else the other way.
    const vectors = { model: 'synthetic', available: true, embed: async texts => texts.map(t => t.includes('heart') ? [1, 0, 0] : [0, 1, 0]) };
    const keywordOnly = openAIEmbeddings({ env: {}, fetchFn: async () => { throw new Error('must not fetch'); } });
    const vec = randomUUID(), vecMatch = randomUUID(), kw = randomUUID(), kwOther = randomUUID(), bobKw = randomUUID();
    await seed(db, new RetrievalService(db, vectors), [[vec, 'alice', 'synthetic unrelated record'], [vecMatch, 'alice', 'synthetic metformin vector record']]);
    await seed(db, new RetrievalService(db, keywordOnly), [[kw, 'alice', 'synthetic metformin dosage record'], [kwOther, 'alice', 'synthetic aspirin record'], [bobKw, 'bob', 'synthetic metformin bob record']]);
    const service = new RetrievalService(db, vectors);

    const hybrid = await service.search('alice', { query: 'metformin', mode: 'hybrid' });
    assert.equal(hybrid.mode, 'hybrid');
    assert.equal(hybrid.fallback, undefined);
    assert.equal(hybrid.skipped, undefined);
    const ids = hybrid.results.map(r => r.source.documentId);
    // Vector + lexical match first; keyword-only lexical match is found; keyword-only non-match is not returned.
    assert.equal(ids[0], vecMatch);
    assert.ok(ids.includes(kw), 'keyword-only chunk with the query word is a hybrid candidate');
    assert.ok(ids.includes(vec), 'vector chunks remain semantic candidates');
    assert.ok(!ids.includes(kwOther), 'keyword-only chunk without lexical match is not returned');
    assert.ok(!ids.includes(bobKw), 'owner isolation');
    const kwResult = hybrid.results.find(r => r.source.documentId === kw);
    assert.ok(kwResult.score > 0 && kwResult.score <= 1 / 61, 'keyword-only score is the lexical part only');
    assert.ok(hybrid.results[0].score > kwResult.score);

    const semantic = await service.search('alice', { query: 'metformin', mode: 'semantic' });
    assert.equal(semantic.mode, 'semantic');
    assert.deepEqual(new Set(semantic.results.map(r => r.source.documentId)), new Set([vec, vecMatch]));
    assert.equal(semantic.skipped.keywordOnlyChunks, 2);
    assert.match(semantic.skipped.note, /keyword-only/i);
    assert.equal((await service.search('bob', { query: 'metformin', mode: 'semantic' })).skipped.keywordOnlyChunks, 1);

    const keyword = await service.search('alice', { query: 'metformin', mode: 'keyword' });
    assert.deepEqual(new Set(keyword.results.map(r => r.source.documentId)), new Set([kw, vecMatch]));
    assert.deepEqual(Object.keys(keyword), ['mode', 'results']);

    // Once everything has vectors, semantic search no longer reports skipped chunks.
    await service.index('alice', kw); await service.index('alice', kwOther);
    assert.equal((await service.search('alice', { query: 'metformin', mode: 'semantic' })).skipped, undefined);
  });
});
