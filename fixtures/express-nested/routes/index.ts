import { Router } from 'express';
import usersRouter from './users';
import { postsRouter } from './posts';

const router = Router();

router.get('/status', (_req, res) => {
  res.json({ ok: true });
});
router.use('/users', usersRouter);
router.use('/posts', postsRouter);

export default router;
