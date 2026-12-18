import type { NextFunction, Request, Response } from 'express';

type Handler = (req: Request, res: Response, next: NextFunction) => void;

export const authenticate: Handler = (_req, _res, next) => next();
export const protect: Handler = (_req, _res, next) => next();
export const verifyToken: Handler = (_req, _res, next) => next();
export const jwtGuard: Handler = (_req, _res, next) => next();
