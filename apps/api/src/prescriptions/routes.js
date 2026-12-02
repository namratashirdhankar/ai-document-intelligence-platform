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
  return router;
}
