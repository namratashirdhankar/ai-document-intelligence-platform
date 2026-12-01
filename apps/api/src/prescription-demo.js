import express from 'express';

export function prescriptionDemoRouter({ enabled, llmUrl, fetchDemo }) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.get('/status', (_req, res) => res.json({ enabled }));
  router.post('/chat',
    (_req, res, next) => {
      if (!enabled) return res.status(404).json({ error: 'Prescription demo is disabled' });
      next();
    },
    express.json({ limit: '16kb', inflate: false }),
    async (req, res) => {
      if (!req.is('application/json')) return res.status(415).json({ error: 'Use application/json' });
      const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
      if (!question || [...question].length > 2000 || Object.keys(req.body).length !== 1) {
        return res.status(400).json({ error: 'Send only a question of 1-2000 characters' });
      }
      if (!llmUrl) return res.status(503).json({ error: 'The prescription demo is not configured' });
      try {
        const response = await fetchDemo(`${llmUrl.replace(/\/$/, '')}/prescription-demo/chat`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question }), signal: AbortSignal.timeout(20000), redirect: 'error',
        });
        if (response.status === 503) return res.status(503).json({ error: 'The prescription demo is not configured' });
        if (response.status === 504) return res.status(504).json({ error: 'The prescription demo timed out' });
        if (!response.ok) throw new Error('Demo upstream failed');
        const { answer, sourceRecordIds } = await response.json();
        if (typeof answer !== 'string' || !answer || !Array.isArray(sourceRecordIds) ||
            !sourceRecordIds.every(id => typeof id === 'string')) throw new Error('Invalid demo response');
        return res.json({ answer, sourceRecordIds });
      } catch (err) {
        if (err.name === 'TimeoutError') return res.status(504).json({ error: 'The prescription demo timed out' });
        return res.status(502).json({ error: 'The prescription demo is unavailable' });
      }
    },
  );
  router.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  router.use((err, _req, res, _next) => {
    const errors = { 400: 'Invalid JSON request', 413: 'Demo request is too large', 415: 'Unsupported request encoding' };
    const status = Object.hasOwn(errors, err.status) ? err.status : 500;
    res.status(status).json({ error: errors[status] || 'The prescription demo is unavailable' });
  });
  return router;
}
