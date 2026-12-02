import {
  classifyRoute,
  metricsSnapshot,
  recordRequest,
  resetMetrics,
} from '../../src/metrics';

describe('request metrics', () => {
  beforeEach(() => {
    resetMetrics();
  });

  it('groups request paths into the dashboard buckets', () => {
    expect(classifyRoute('/health')).toBe('health');
    expect(classifyRoute('/api/v1/auth/login')).toBe('auth');
    expect(classifyRoute('/api/v1/notes')).toBe('notes');
    expect(classifyRoute('/api/v1/notes?limit=20')).toBe('notes');
    expect(classifyRoute('/api/v1/notes/abc/permanent')).toBe('notes');
    expect(classifyRoute('/api/v1/collections/1')).toBe('collections');
    expect(classifyRoute('/api/v1/tags')).toBe('tags');
    expect(classifyRoute('/api/v1/rag/ask')).toBe('rag');
    expect(classifyRoute('/api/v1/ops/metrics')).toBe('ops');
    expect(classifyRoute('/favicon.ico')).toBe('other');
  });

  it('counts requests, status classes and errors', () => {
    recordRequest('/api/v1/notes', 200, 12);
    recordRequest('/api/v1/notes', 201, 30);
    recordRequest('/api/v1/notes', 404, 4);
    recordRequest('/api/v1/rag/ask', 503, 80);

    const snapshot = metricsSnapshot();
    expect(snapshot.totalRequests).toBe(4);
    expect(snapshot.statusClasses['2xx']).toBe(2);
    expect(snapshot.statusClasses['4xx']).toBe(1);
    expect(snapshot.statusClasses['5xx']).toBe(1);
    expect(snapshot.routes.notes.count).toBe(3);
    expect(snapshot.routes.notes.clientErrors).toBe(1);
    expect(snapshot.routes.notes.errors).toBe(0);
    expect(snapshot.routes.rag.errors).toBe(1);
  });

  it('computes nearest-rank percentiles over the collected samples', () => {
    for (let i = 1; i <= 100; i += 1) {
      recordRequest('/health', 200, i);
    }

    const health = metricsSnapshot().routes.health;
    expect(health.count).toBe(100);
    expect(health.p50).toBe(50);
    expect(health.p95).toBe(95);
    expect(health.p99).toBe(99);
    expect(health.avg).toBe(50.5);
  });

  it('keeps the latency buffer bounded without losing the request count', () => {
    for (let i = 0; i < 3000; i += 1) {
      recordRequest('/health', 200, 1);
    }

    const health = metricsSnapshot().routes.health;
    expect(health.count).toBe(3000);
    expect(health.p50).toBe(1);
    expect(health.p99).toBe(1);
  });
});
