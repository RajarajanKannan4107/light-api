import { Router } from 'express';

const router = Router();

router.get('/stats', (_req, res) => {
  res.json({});
});
router.post('/purge', (_req, res) => {
  res.status(202).end();
});

export default router;
