import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authenticate, requireAdmin } from '../middleware/auth';

async function validateBody(_req: FastifyRequest, _reply: FastifyReply): Promise<void> {}

export async function userRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/', async () => {
    return [];
  });

  fastify.post('/', { preHandler: [validateBody] }, async (req, reply) => {
    return reply.code(201).send(req.body);
  });

  fastify.get('/:id', { preHandler: authenticate }, async (req) => {
    return { id: (req.params as { id: string }).id };
  });

  fastify.delete('/:id', { preHandler: [authenticate, requireAdmin] }, async (_req, reply) => {
    return reply.code(204).send();
  });
}
