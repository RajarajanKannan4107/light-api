import type { FastifyReply, FastifyRequest } from 'fastify';

export async function authenticate(_req: FastifyRequest, _reply: FastifyReply): Promise<void> {}

export async function requireAdmin(_req: FastifyRequest, _reply: FastifyReply): Promise<void> {}

export async function verifyToken(_req: FastifyRequest, _reply: FastifyReply): Promise<void> {}
