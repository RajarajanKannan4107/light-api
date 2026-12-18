import { Router } from 'express';

// Never mounted anywhere: the full path is unknown.
export const ghostRouter = Router();

ghostRouter.get('/ghost', (_req, res) => {
  res.send('boo');
});
