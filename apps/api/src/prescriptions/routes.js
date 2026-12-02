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
  router.get('/:id', async (req,res) => res.json(await repository.get(req.ownerId,uuid(req.params.id))));
  router.get('/', async (req,res) => res.json(await repository.search(req.ownerId, filters(req.query))));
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
