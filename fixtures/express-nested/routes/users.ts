import { Router } from 'express';
import { authenticate, protect } from '../middleware/auth';

const router = Router();

router.get('/', (_req, res) => {
  res.json([]);
});
router.get('/:id', (req, res) => {
  res.json({ id: req.params.id });
});
router.post('/', authenticate, (_req, res) => {
  res.status(201).json({});
});

// Everything registered below this line is protected.
router.use(protect);

router.delete('/:id', (_req, res) => {
  res.status(204).end();
});

export default router;
