import { Router } from 'express';
import { requireOwner } from '../security/auth.js';
import { PrescriptionRepository } from './repository.js';
import { prescription, filters, uuid, invalid } from './validation.js';

export function prescriptionRoutes(pool) {
  const router = Router(), repository = new PrescriptionRepository(pool);
  router.use(requireOwner);
  router.post('/', async (req,res) => {
    const result = await repository.create(req.ownerId, prescription(req.body));
    res.status(result.created ? 201 : 200).json(result.record);
  });
  router.get('/', async (req,res) => res.json(await repository.search(req.ownerId, filters(req.query))));
  router.post('/compare', async (req,res) => {
    if (!Array.isArray(req.body?.ids) || req.body.ids.length !== 2 || req.body.ids[0] === req.body.ids[1]) throw invalid('two different prescription IDs are required');
    const records = await Promise.all(req.body.ids.map(id => repository.get(req.ownerId, uuid(id))));
    const [before,after] = records.map(record => new Map(record.medicines.map(m => [m.name.toLowerCase(),m])));
    res.json({ sources: records.map(r => ({ prescriptionId: r.id, documentId: r.document_id, date: r.prescription_date })),
      added: [...after].filter(([key]) => !before.has(key)).map(([,m]) => m),
      removed: [...before].filter(([key]) => !after.has(key)).map(([,m]) => m),
      changed: [...after].filter(([key,m]) => before.has(key) && ['dosage','frequency','duration','instructions'].some(f => before.get(key)[f] !== m[f]))
        .map(([key,m]) => ({ before: before.get(key), after: m })),
      note: 'Documented differences only; this is not a recommendation to change treatment.' });
  });
  router.get('/:id', async (req,res) => res.json(await repository.get(req.ownerId,uuid(req.params.id))));
  router.patch('/:id', async (req,res) => {
    const data = prescription(req.body,true);
    res.json(await repository.update(req.ownerId,uuid(req.params.id),req.body.version,data));
  });
  router.delete('/:id', async (req,res) => {
    if (!Number.isSafeInteger(req.body?.version) || req.body.version < 1 || req.body.confirm !== true) throw invalid('version and explicit confirmation are required');
    await repository.delete(req.ownerId,uuid(req.params.id),req.body.version);
    res.status(204).end();
  });
  return router;
}
