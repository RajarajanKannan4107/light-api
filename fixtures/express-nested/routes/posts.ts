import { Router } from 'express';
import { jwtGuard } from '../middleware/auth';

export const postsRouter = Router();

postsRouter.get('/', (_req, res) => {
  res.json([]);
});
postsRouter.get('/:slug', (req, res) => {
  res.json({ slug: req.params.slug });
});
postsRouter.put('/:slug', jwtGuard, (_req, res) => {
  res.json({});
});
