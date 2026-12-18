import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { authenticate } from './middleware/auth';

const app = express();
app.use(express.json());

function validateBody(_req: Request, _res: Response, next: NextFunction): void {
  next();
}

function requireAdmin(_req: Request, _res: Response, next: NextFunction): void {
  next();
}

// Not statically evaluable: the scanner must report this route as unresolved.
const METRICS_PATH = process.env.METRICS_PATH ?? '/metrics';

// Express settings getter (one argument) - NOT a route.
const env = app.get('env');

app.get('/health', (_req, res) => {
  res.json({ ok: true, env });
});

app.get('/users', (_req, res) => {
  res.json([]);
});

app.post('/users', validateBody, (req, res) => {
  res.status(201).json(req.body);
});

app.get('/users/:id', authenticate, (req, res) => {
  res.json({ id: req.params.id });
});

app.delete('/users/:id', authenticate, requireAdmin, (_req, res) => {
  res.status(204).end();
});

app
  .route('/orders')
  .get((_req, res) => {
    res.json([]);
  })
  .post(authenticate, (_req, res) => {
    res.status(201).json({});
  });

app.get(METRICS_PATH, (_req, res) => {
  res.send('metrics');
});

app.listen(3000);
