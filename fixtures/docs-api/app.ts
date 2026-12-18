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

app.get('/catalog', (req, res) => {
  const label = 'featured';
  res.send({
    title: 'Lamp',
    price: 19.5,
    discount: -2.5,
    inStock: true,
    tags: ['home', 'light'],
    seller: { name: 'Ada', rating: 5 },
    variants: [{ sku: 'brass', qty: 2 }],
    label,
    extra: req.query.q,
    mixed: [1, 'a'],
    related: [],
  });
});

app.all('/webhook', (_req, res) => {
  res.send('ok');
});

app.get(DYNAMIC_PATH, (_req, res) => {
  res.send('dynamic');
});

app.listen(3000);
