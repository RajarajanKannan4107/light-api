import type { Request, Response } from 'express';

interface CreateUserBody {
  email: string;
  age: number;
}

export function createUser(req: Request<unknown, unknown, CreateUserBody>, res: Response): void {
  const email = req.body.email;
  const { name, role } = req.body as CreateUserBody & { name: unknown; role: unknown };
  const age = req.body.age;
  res.status(201).json({ email, name, role, age });
}

export function updateUser(req: Request, res: Response): void {
  const displayName = req.body.displayName;
  res.json({ id: req.params.id, displayName });
}
