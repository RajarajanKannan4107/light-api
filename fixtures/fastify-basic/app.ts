import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { authenticate, verifyToken } from './middleware/auth';
import { userRoutes } from './routes/users';

const app = Fastify({ logger: true });

async function requestLogger(_req: FastifyRequest, _reply: FastifyReply): Promise<void> {}

app.addHook('onRequest', requestLogger);

// Not statically evaluable: the scanner must report this route as unresolved.
const METRICS_PATH = process.env.METRICS_PATH ?? '/metrics';

app.get('/health', async () => {
  return { ok: true };
});

app.register(userRoutes, { prefix: '/users' });

app.route({
  method: 'GET',
  url: '/orders',
  handler: async () => {
    return [];
  },
});

app.route({
  method: 'POST',
  url: '/orders',
  preHandler: authenticate,
  handler: async (_req, reply) => {
    return reply.code(201).send({});
  },
});

app.register(
  async (admin) => {
    admin.addHook('onRequest', verifyToken);
    admin.get('/stats', async () => {
      return {};
    });
  },
  { prefix: '/admin' },
);

app.get(METRICS_PATH, async () => {
  return 'metrics';
});

app.listen({ port: 3000 });
