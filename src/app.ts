import './config/env';
import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import authRoutes from './routes/auth.routes';
import collectionRoutes from './routes/collections.routes';
import noteRoutes from './routes/notes.routes';
import tagRoutes from './routes/tags.routes';
import ragRoutes from './routes/rag.routes';
import { errorHandler } from './middleware/errorHandler';
import { structuredLogger } from './middleware/logger';
import { authRateLimiter, apiRateLimiter } from './middleware/rateLimiter';
import { checkDatabaseHealth } from './db';
import { metricsMiddleware, metricsSnapshot } from './metrics';
import { commitId, instanceId, replicaId } from './runtime';

export function createApp(): Express {
  const app = express();

  // Trust Cloudflare and reverse proxy headers (CF-Connecting-IP, X-Forwarded-For)
  app.set('trust proxy', 1);

  // Middleware. The replica header is set before anything can answer, so every
  // response — errors and SSE included — identifies the process that served it.
  // The /ops dashboard and the load test use it to prove traffic reaches both
  // replicas instead of assuming it does.
  app.use((_req, res, next) => {
    res.setHeader('X-NoteMind-Replica', replicaId());
    next();
  });
  app.use(
    cors({
      exposedHeaders: [
        'X-NoteMind-Replica',
        'X-RateLimit-Limit',
        'X-RateLimit-Remaining',
        'X-RateLimit-Reset',
      ],
    }),
  );
  app.use(express.json());
  app.use(structuredLogger);
  app.use(metricsMiddleware);

  // Health check. `startedAt` is the boot timestamp: the client polls it and
  // reloads when it changes, so a page can never keep running code that
  // predates a server restart (the dev workflow restarts the server to pick
  // up updates — an already-open tab must follow).
  const SERVER_STARTED_AT = Date.now();
  app.get('/health', async (req: Request, res: Response) => {
    const base = {
      service: 'NoteMind API',
      timestamp: new Date().toISOString(),
      startedAt: SERVER_STARTED_AT,
      replica: replicaId(),
      commit: commitId(),
      instance: instanceId(),
    };

    try {
      // A 200 here means the API can actually reach PostgreSQL, not just that
      // the Node process is alive. Docker then restarts an unhealthy container.
      await checkDatabaseHealth();
      return res.status(200).json({ ...base, status: 'ok', database: 'ok' });
    } catch {
      return res.status(503).json({ ...base, status: 'error', database: 'unreachable' });
    }
  });

  // Read-only traffic snapshot for the Worker's /ops dashboard. It contains
  // counts and latencies only — no note text, no user identifiers.
  app.get('/api/v1/ops/metrics', (_req: Request, res: Response) => {
    return res.status(200).json({ success: true, data: metricsSnapshot() });
  });

  // API Routes (v1) with rate limiting
  app.use('/api/v1/auth', authRateLimiter, authRoutes);
  app.use('/api/v1/collections', apiRateLimiter, collectionRoutes);
  app.use('/api/v1/notes', apiRateLimiter, noteRoutes);
  app.use('/api/v1/tags', apiRateLimiter, tagRoutes);
  app.use('/api/v1/rag', apiRateLimiter, ragRoutes);

  // Serve React Frontend Statically (if client/dist exists)
  const clientDistPath = path.join(__dirname, '../client/dist');
  if (fs.existsSync(clientDistPath)) {
    app.use(express.static(clientDistPath));
    app.get('*', (req: Request, res: Response, next) => {
      if (req.path.startsWith('/api') || req.path === '/health') return next();
      res.sendFile(path.join(clientDistPath, 'index.html'));
    });
  }

  // Global Error Handler
  app.use(errorHandler);

  return app;
}
