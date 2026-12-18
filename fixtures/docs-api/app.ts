import express from 'express';
import { authenticate, requireAdmin } from './middleware/auth';
import { createUser, updateUser } from './controllers/users';

const app = express();
app.use(express.json());

const DYNAMIC_PATH = process.env.DYNAMIC_PATH ?? '/dyn';

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

app.post('/users', createUser);

app.get('/users/:id', authenticate, (req, res) => {
  res.json({ id: req.params.id });
});

app.put('/users/:id', authenticate, updateUser);

app.delete('/users/:id', authenticate, requireAdmin, (_req, res) => {
  res.status(204).end();
});

app.get('/posts/:postId/comments/:commentId', (req, res) => {
  res.json(req.params);
});

app.all('/webhook', (_req, res) => {
  res.send('ok');
});

app.get(DYNAMIC_PATH, (_req, res) => {
  res.send('dynamic');
});

app.listen(3000);
