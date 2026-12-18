import express from 'express';
import { RetrievalService } from './retrieval/service.js';
import { prescriptionRoutes } from './prescriptions/routes.js';
import { PrescriptionRepository } from './prescriptions/repository.js';
import { uuid, prescription } from './prescriptions/validation.js';
import { filters } from './prescriptions/validation.js';
import { requireOwner } from './security/auth.js';
import { authentication } from './security/auth.js';
import cors from 'cors';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { prescriptionDemoRouter } from './prescription-demo.js';

export function createApp({
  pool, queue, uploadDir,
  apiTokens = JSON.parse(process.env.API_TOKENS || '{}'),
  fetchFn = fetch, embeddingProvider, sourceStorage,
  prescriptionDemoEnabled = process.env.ASK_PRESCRIPTIONS_DEMO_ENABLED === 'true',
  llmUrl = process.env.LLM_URL,
  fetchDemo = globalThis.fetch,
}) {
  fs.mkdirSync(uploadDir, { recursive: true });
  const upload = multer({ dest: uploadDir, limits: { fileSize: 10 * 1024 * 1024 } });
  const app = express();
  app.use('/prescription-demo', prescriptionDemoRouter({ enabled: prescriptionDemoEnabled, llmUrl, fetchDemo }));
  app.use(cors());
  app.use(express.json());

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.use(authentication(apiTokens));
  const retrieval = new RetrievalService(pool, embeddingProvider);
  app.post('/api/v1/documents/:id/index', requireOwner, async (req,res) => res.json(await retrieval.index(req.ownerId,req.params.id)));
  app.post('/api/v1/search/semantic', requireOwner, async (req,res) => {
    if (!req.body || Object.keys(req.body).some(key=>!['query','limit','mode'].includes(key))) return res.status(400).json({error:'invalid retrieval input'});
    res.json(await retrieval.search(req.ownerId, req.body));
  });
  app.use(['/prescriptions', '/api/v1/prescriptions'], prescriptionRoutes(pool));
  app.get(['/medical-history', '/api/v1/medical-history'], requireOwner, async (req, res) => {
    res.json(await new PrescriptionRepository(pool).search(req.ownerId, filters(req.query)));
  });

  app.post(['/documents', '/api/v1/documents'], upload.single('file'), async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'file is required' });
      const id = uuidv4();
      const ext = path.extname(req.file.originalname || '');
      const finalPath = path.join(uploadDir, `${id}${ext}`);
      fs.renameSync(req.file.path, finalPath);
      const storageKey = sourceStorage && req.ownerId ? await sourceStorage.put(id, finalPath) : null;
      await pool.query(
        'INSERT INTO documents (id, original_name, file_path, status, owner_id, storage_key) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, req.file.originalname, finalPath, 'queued', req.ownerId, storageKey]
      );
      await queue.add('process-document', { documentId: id, filePath: finalPath }, { attempts: 3, backoff: { type: 'exponential', delay: 1000 } });
      res.status(202).json({ id, status: 'queued' });
    } catch (e) { next(e); }
  });

  app.get(['/documents/:id', '/api/v1/documents/:id'], async (req, res, next) => {
    try {
      const { rows } = await pool.query('SELECT id, original_name, status, result, error, created_at, updated_at FROM documents WHERE id=$1 AND owner_id IS NOT DISTINCT FROM $2', [req.params.id, req.ownerId]);
      if (!rows[0]) return res.status(404).json({ error: 'not found' });
      res.json(rows[0]);
    } catch (e) { next(e); }
  });

  app.get(['/documents', '/api/v1/documents'], async (req, res, next) => {
    try {
      const { rows } = await pool.query('SELECT id, original_name, status, result, error, created_at, updated_at FROM documents WHERE owner_id IS NOT DISTINCT FROM $1 ORDER BY created_at DESC LIMIT 100', [req.ownerId]);
      res.json(rows);
    } catch (e) { next(e); }
  });

  app.get('/api/v1/documents/:id/source', requireOwner, async (req,res) => {
    const { rows } = await pool.query('SELECT original_name,file_path,storage_key FROM documents WHERE id=$1 AND owner_id=$2',[uuid(req.params.id),req.ownerId]);
    if(!rows.length) return res.status(404).json({error:'document not found'});
    res.attachment(rows[0].original_name);res.set('X-Content-Type-Options','nosniff');
    if(rows[0].storage_key){
      if(!sourceStorage) return res.status(503).json({error:'source storage unavailable'});
      const stream=await sourceStorage.get(rows[0].storage_key);
      stream.on('error',()=>res.destroy());stream.pipe(res);
    }else res.sendFile(path.resolve(rows[0].file_path));
  });

  // Calls the llm-service within a fixed budget. A timeout/abort maps to 504, an upstream 503
  // (busy, quota or not configured) passes through as 503, anything else is a 502.
  async function callLlm(route, body, timeoutMs, unavailable) {
    let response;
    try {
      response = await fetchFn(llmUrl + route, { method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify(body), signal:AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw Object.assign(new Error('AI service timed out'), { status:504 });
      throw Object.assign(new Error(unavailable), { status:502 });
    }
    if (response.ok) {
      const data = await response.json().catch(() => null);
      if (data && typeof data === 'object') return data;
      throw Object.assign(new Error(unavailable), { status:502 });
    }
    if (response.status === 504) throw Object.assign(new Error('AI service timed out'), { status:504 });
    if (response.status === 503) {
      const detail = await response.json().then(d => d?.detail).catch(() => null);
      throw Object.assign(new Error(typeof detail === 'string' && detail.length <= 300 ? detail : 'AI service busy or not configured; retry later'), { status:503 });
    }
    throw Object.assign(new Error(unavailable), { status:502 });
  }

  app.post(['/documents/:id/extract', '/api/v1/documents/:id/extract'], requireOwner, async (req,res) => {
    const id = uuid(req.params.id);
    const { rows } = await pool.query('SELECT status, ocr_text FROM documents WHERE id=$1 AND owner_id=$2', [id,req.ownerId]);
    if (!rows.length) return res.status(404).json({error:'document not found'});
    if (rows[0].status !== 'completed') return res.status(409).json({error:'document is not processed yet'});
    const data = await callLlm('/extract-prescription', {text:rows[0].ocr_text || ''}, 60000, 'prescription extraction unavailable');
    const { uncertainFields = [], ...fields } = data.draft || {};
    const warnings = Array.isArray(uncertainFields) ? uncertainFields.filter(w => typeof w === 'string') : [];
    if (!Array.isArray(fields.medicines) || fields.medicines.length === 0) {
      // Keep the provider's warnings (e.g. an unreadable medicine name) even when no draft is returned.
      return res.json({documentId:id,draft:null,requiresVerification:true,
        warnings:[...warnings,'No medicines could be reliably extracted. Enter details from the source document.']});
    }
    // Validate provider output before exposing a draft. Ownership and status cannot come from the model.
    prescription({ ...fields, documentId:id, verificationStatus:'pending' });
    res.json({ documentId:id, draft:{...fields,documentId:id,verificationStatus:'pending'},
      warnings, requiresVerification:true,
      source:{documentId:id},provider:data.provider });
  });

  app.post(['/documents/:id/chat', '/api/v1/documents/:id/chat'], async (req, res, next) => {
    try {
      const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
      if (!question || question.length > 2000) return res.status(400).json({ error: 'question must be 1-2000 characters' });
      const { rows } = await pool.query('SELECT status, ocr_text, result FROM documents WHERE id=$1 AND owner_id IS NOT DISTINCT FROM $2', [req.params.id, req.ownerId]);
      if (!rows.length) return res.status(404).json({ error: 'document not found' });
      if (rows[0].status !== 'completed') return res.status(409).json({ error: 'document is not processed yet' });
      res.json(await callLlm('/chat', { question, text: rows[0].ocr_text || '', extraction: rows[0].result || {} }, 30000, 'assistant unavailable'));
    } catch (e) { next(e); }
  });

  app.use((err, _req, res, _next) => {
    const status = err.status || (['23503','23505'].includes(err.code) ? 409 : err.code === '22P02' ? 400 : 500);
    res.status(status).json({ error: status === 500 ? 'internal error' : err.status ? err.message : status === 400 ? 'invalid input' : 'record conflict' });
  });
  return app;
}
