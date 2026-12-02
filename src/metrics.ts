/**
 * In-process request metrics for the operations dashboard.
 *
 * Every API replica keeps its own counters. The Cloudflare Worker's `/ops`
 * page reads each replica separately and aggregates them, so the dashboard
 * shows the real traffic split instead of one process pretending to speak for
 * the fleet.
 *
 * Latency samples live in a bounded ring buffer. Percentiles are therefore
 * approximate under sustained load, and the whole snapshot resets when the
 * process restarts. The dashboard says so; it does not present these numbers
 * as durable time-series data.
 */

import type { NextFunction, Request, Response } from 'express';

export type RouteGroup =
  | 'health'
  | 'auth'
  | 'notes'
  | 'collections'
  | 'tags'
  | 'rag'
  | 'ops'
  | 'other';

type StatusClass = '2xx' | '3xx' | '4xx' | '5xx';

export interface RouteSnapshot {
  count: number;
  errors: number;
  clientErrors: number;
  p50: number;
  p95: number;
  p99: number;
  avg: number;
}

export interface MetricsSnapshot {
  startedAt: string;
  uptimeSeconds: number;
  totalRequests: number;
  statusClasses: Record<StatusClass, number>;
  routes: Record<string, RouteSnapshot>;
}

const MAX_SAMPLES = 2048;
const startedAt = Date.now();

interface RouteState {
  count: number;
  errors: number;
  clientErrors: number;
  totalMs: number;
  samples: number[];
  sampleCursor: number;
}

const routes = new Map<RouteGroup, RouteState>();
const statusClasses: Record<StatusClass, number> = {
  '2xx': 0,
  '3xx': 0,
  '4xx': 0,
  '5xx': 0,
};
let totalRequests = 0;

function stateFor(route: RouteGroup): RouteState {
  let state = routes.get(route);
  if (!state) {
    state = {
      count: 0,
      errors: 0,
      clientErrors: 0,
      totalMs: 0,
      samples: [],
      sampleCursor: 0,
    };
    routes.set(route, state);
  }
  return state;
}

function statusClassFor(statusCode: number): StatusClass {
  if (statusCode >= 500) return '5xx';
  if (statusCode >= 400) return '4xx';
  if (statusCode >= 300) return '3xx';
  return '2xx';
}

/** Nearest-rank percentile over an already sorted array. */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Group a request path into the coarse buckets the dashboard displays.
 * Query strings are already removed by Express's `req.path`.
 */
export function classifyRoute(pathname: string): RouteGroup {
  if (pathname === '/health') return 'health';
  if (pathname === '/api/v1/auth' || pathname.startsWith('/api/v1/auth/')) return 'auth';
  if (pathname === '/api/v1/notes' || pathname.startsWith('/api/v1/notes/')) return 'notes';
  if (pathname === '/api/v1/collections' || pathname.startsWith('/api/v1/collections/')) {
    return 'collections';
  }
  if (pathname === '/api/v1/tags' || pathname.startsWith('/api/v1/tags/')) return 'tags';
  if (pathname === '/api/v1/rag' || pathname.startsWith('/api/v1/rag/')) return 'rag';
  if (pathname === '/api/v1/ops' || pathname.startsWith('/api/v1/ops/')) return 'ops';
  return 'other';
}

/** Record one completed response. Exported so tests can drive it directly. */
export function recordRequest(
  pathname: string,
  statusCode: number,
  durationMs: number,
): void {
  const route = classifyRoute(pathname);
  const state = stateFor(route);
  const statusClass = statusClassFor(statusCode);

  state.count += 1;
  totalRequests += 1;
  statusClasses[statusClass] += 1;

  if (statusClass === '5xx') state.errors += 1;
  if (statusClass === '4xx') state.clientErrors += 1;

  if (Number.isFinite(durationMs) && durationMs >= 0) {
    state.totalMs += durationMs;
    if (state.samples.length < MAX_SAMPLES) {
      state.samples.push(durationMs);
    } else {
      state.samples[state.sampleCursor] = durationMs;
      state.sampleCursor = (state.sampleCursor + 1) % MAX_SAMPLES;
    }
  }
}

/** A point-in-time snapshot; safe to serialise as JSON. */
export function metricsSnapshot(): MetricsSnapshot {
  const routeSnapshots: Record<string, RouteSnapshot> = {};

  for (const [route, state] of routes) {
    const sorted = [...state.samples].sort((a, b) => a - b);
    routeSnapshots[route] = {
      count: state.count,
      errors: state.errors,
      clientErrors: state.clientErrors,
      p50: round(percentile(sorted, 50)),
      p95: round(percentile(sorted, 95)),
      p99: round(percentile(sorted, 99)),
      avg: state.samples.length > 0 ? round(state.totalMs / state.samples.length) : 0,
    };
  }

  return {
    startedAt: new Date(startedAt).toISOString(),
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    totalRequests,
    statusClasses: { ...statusClasses },
    routes: routeSnapshots,
  };
}

/** Test helper: start from an empty registry without reloading the module. */
export function resetMetrics(): void {
  routes.clear();
  totalRequests = 0;
  statusClasses['2xx'] = 0;
  statusClasses['3xx'] = 0;
  statusClasses['4xx'] = 0;
  statusClasses['5xx'] = 0;
}

/**
 * Time every response that reaches the client. `finish` fires for normal and
 * streamed responses alike; aborted connections are intentionally excluded
 * because no status was delivered.
 */
export function metricsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    recordRequest(req.path, res.statusCode, durationMs);
  });
  next();
}
