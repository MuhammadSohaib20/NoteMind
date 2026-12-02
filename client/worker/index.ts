/**
 * Cloudflare Worker in front of the NoteMind frontend and API fleet.
 *
 * Three jobs:
 *   1. Serve the built Vite bundle from ./dist (SPA fallback for client routes).
 *   2. Load-balance /api/* and /health across the Render replicas, with a
 *      short circuit breaker and read-only failover.
 *   3. Serve /ops — a live dashboard that reads every replica's health and
 *      in-process metrics, so the traffic split is measured rather than
 *      asserted.
 *
 * API_ORIGINS (Worker variable) is a comma-separated list of public API base
 * URLs, for example:
 *   https://notemind-api-7wc5.onrender.com,https://notemind-api-b.onrender.com
 * API_ORIGIN is still accepted as a single-origin fallback so an older
 * deployment keeps working.
 */

type AssetFetcher = {
  fetch(request: Request): Promise<Response>;
};

export interface Env {
  ASSETS: AssetFetcher;
  API_ORIGIN?: string;
  API_ORIGINS?: string;
}

const API_PATHS = ["/api", "/health"] as const;
const OPS_PATHS = ["/ops", "/ops.json"] as const;

// The query string makes keep-alive pings easy to spot in the API logs.
const KEEPALIVE_PATH = "/health?keepalive=1";
const KEEPALIVE_TIMEOUT_MS = 25_000;
const UPSTREAM_TIMEOUT_MS = 15_000;
const FAILURE_COOLDOWN_MS = 15_000;

function isApiPath(pathname: string): boolean {
  return API_PATHS.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function isOpsPath(pathname: string): boolean {
  return OPS_PATHS.some((path) => pathname === path);
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

const IMMUTABLE_ASSET_PREFIX = "/assets/";

/**
 * Vite writes a content hash into every filename under /assets, so a file can
 * never change while keeping the same URL. Those responses are safe to cache
 * for a year without revalidation. Everything else (index.html and the SPA
 * fallback) must keep revalidating, otherwise a deploy would keep serving the
 * previous bundle to returning visitors.
 */
function withAssetCacheHeaders(pathname: string, response: Response): Response {
  if (!pathname.startsWith(IMMUTABLE_ASSET_PREFIX) || !response.ok) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Parse API_ORIGINS, falling back to the older single API_ORIGIN. */
function parseOrigins(env: Env): URL[] {
  const raw = (env.API_ORIGINS || env.API_ORIGIN || "").trim();
  if (!raw) return [];

  const origins: URL[] = [];
  const seen = new Set<string>();

  for (const part of raw.split(",")) {
    const value = part.trim();
    if (!value) continue;
    try {
      const origin = new URL(value);
      if (!seen.has(origin.origin)) {
        seen.add(origin.origin);
        origins.push(origin);
      }
    } catch {
      // Ignore malformed entries rather than taking the whole fleet down.
    }
  }

  return origins;
}

function primaryOrigin(env: Env): URL | null {
  return parseOrigins(env)[0] ?? null;
}

// Per-isolate state. Cloudflare may run many isolates, so this is a
// best-effort round-robin and circuit breaker, not a global scheduler. That is
// enough to spread load and to stop hammering a replica that just failed.
let roundRobin = Math.floor(Math.random() * 1024);
const cooldownUntil = new Map<string, number>();

function markFailure(origin: URL): void {
  cooldownUntil.set(origin.origin, Date.now() + FAILURE_COOLDOWN_MS);
}

function markSuccess(origin: URL): void {
  cooldownUntil.delete(origin.origin);
}

function pickOrigin(origins: URL[]): URL {
  if (origins.length === 1) return origins[0];

  const now = Date.now();
  const healthy = origins.filter(
    (origin) => (cooldownUntil.get(origin.origin) ?? 0) <= now,
  );
  const pool = healthy.length > 0 ? healthy : origins;
  const chosen = pool[roundRobin % pool.length];
  roundRobin = (roundRobin + 1) % 1_000_000;
  return chosen;
}

function orderedOrigins(origins: URL[]): URL[] {
  const first = pickOrigin(origins);
  return [first, ...origins.filter((origin) => origin.origin !== first.origin)];
}

/**
 * Proxy one API request.
 *
 * GET and HEAD are safe to retry on another replica after a network error or a
 * 5xx. POST/PUT/PATCH/DELETE are sent to exactly one replica: retrying a note
 * creation after the first replica committed it would duplicate the write.
 * That trade-off is deliberate and is stated on /ops.
 */
async function proxyApi(
  request: Request,
  url: URL,
  origins: URL[],
): Promise<Response> {
  const method = request.method.toUpperCase();
  const canRetry = method === "GET" || method === "HEAD";
  const ordered = orderedOrigins(origins);

  for (let i = 0; i < ordered.length; i += 1) {
    const origin = ordered[i];
    const target = new URL(url.pathname + url.search, origin);
    const proxied = new Request(target.toString(), request);
    proxied.headers.set("X-Forwarded-Host", url.host);
    proxied.headers.set("X-Forwarded-Proto", url.protocol.replace(":", ""));

    try {
      const response = await fetch(proxied);

      if (response.status >= 500) {
        markFailure(origin);
        if (canRetry && i < ordered.length - 1) continue;
      } else {
        markSuccess(origin);
      }

      return response;
    } catch {
      markFailure(origin);
      if (!canRetry || i === ordered.length - 1) {
        return json(
          {
            error: "upstream_unavailable",
            message: "No NoteMind API replica answered the request.",
          },
          502,
        );
      }
    }
  }

  return json(
    {
      error: "upstream_unavailable",
      message: "No NoteMind API replica answered the request.",
    },
    502,
  );
}

type HealthBody = {
  status?: string;
  database?: string;
  replica?: string;
  commit?: string;
  instance?: string | null;
  startedAt?: number;
  timestamp?: string;
};

type RouteMetrics = {
  count?: number;
  errors?: number;
  clientErrors?: number;
  p50?: number;
  p95?: number;
  p99?: number;
  avg?: number;
};

type MetricsData = {
  startedAt?: string;
  uptimeSeconds?: number;
  totalRequests?: number;
  statusClasses?: Record<string, number>;
  routes?: Record<string, RouteMetrics>;
};

type ReplicaStatus = "healthy" | "degraded" | "unreachable";

type ReplicaReport = {
  name: string;
  origin: string;
  status: ReplicaStatus;
  httpStatus: number | null;
  healthMs: number | null;
  health: HealthBody | null;
  metrics: MetricsData | null;
  error: string | null;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function collectReplicas(origins: URL[]): Promise<ReplicaReport[]> {
  return Promise.all(
    origins.map(async (origin): Promise<ReplicaReport> => {
      const started = Date.now();
      let healthRes: Response;
      let metricsRes: Response | null = null;

      try {
        [healthRes, metricsRes] = await Promise.all([
          fetch(new URL("/health", origin).toString(), {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          }),
          fetch(new URL("/api/v1/ops/metrics", origin).toString(), {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          }).catch(() => null),
        ]);
      } catch (error) {
        return {
          name: origin.hostname,
          origin: origin.origin,
          status: "unreachable",
          httpStatus: null,
          healthMs: null,
          health: null,
          metrics: null,
          error: errorMessage(error),
        };
      }

      const healthMs = Date.now() - started;

      let health: HealthBody | null = null;
      try {
        health = (await healthRes.json()) as HealthBody;
      } catch {
        health = null;
      }

      let metrics: MetricsData | null = null;
      if (metricsRes && metricsRes.ok) {
        try {
          const body = (await metricsRes.json()) as {
            success?: boolean;
            data?: MetricsData;
          };
          metrics = body.data ?? null;
        } catch {
          metrics = null;
        }
      }

      const healthy =
        healthRes.ok && health?.status === "ok" && health?.database === "ok";
      const status: ReplicaStatus = healthy
        ? "healthy"
        : healthRes.ok
          ? "degraded"
          : "unreachable";

      return {
        name: health?.replica || origin.hostname,
        origin: origin.origin,
        status,
        httpStatus: healthRes.status,
        healthMs,
        health,
        metrics,
        error: healthy ? null : `health returned HTTP ${healthRes.status}`,
      };
    }),
  );
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(seconds: number | undefined): string {
  if (!seconds || seconds < 0) return "—";
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const secs = Math.floor(seconds % 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

function statusColor(status: ReplicaStatus): string {
  if (status === "healthy") return "#3ddc97";
  if (status === "degraded") return "#f5c451";
  return "#ff6b6b";
}

function renderReplicaCard(report: ReplicaReport, totalRequests: number): string {
  const metrics = report.metrics;
  const count = metrics?.totalRequests ?? 0;
  const share = totalRequests > 0 ? Math.round((count / totalRequests) * 100) : 0;
  const statusClasses = metrics?.statusClasses ?? {};
  const errorRate =
    count > 0
      ? (((statusClasses["5xx"] ?? 0) / count) * 100).toFixed(1)
      : "0.0";

  const routeRows =
    metrics?.routes && Object.keys(metrics.routes).length > 0
      ? Object.entries(metrics.routes)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(
            ([name, route]) => `<tr>
              <td>${escapeHtml(name)}</td>
              <td>${route.count ?? 0}</td>
              <td>${route.errors ?? 0}</td>
              <td>${route.p50 ?? 0} ms</td>
              <td>${route.p95 ?? 0} ms</td>
              <td>${route.p99 ?? 0} ms</td>
            </tr>`,
          )
          .join("")
      : `<tr><td colspan="6" class="muted">No requests recorded yet.</td></tr>`;

  const booted = report.health?.startedAt
    ? new Date(report.health.startedAt).toISOString()
    : "—";

  return `<article class="card">
    <header>
      <span class="dot" style="background:${statusColor(report.status)}"></span>
      <h2>${escapeHtml(report.name)}</h2>
      <span class="badge ${report.status}">${report.status}</span>
    </header>
    <p class="origin">${escapeHtml(report.origin)}</p>
    <dl>
      <div><dt>Health</dt><dd>${report.httpStatus ?? "—"}${report.healthMs !== null ? ` · ${report.healthMs} ms` : ""}</dd></div>
      <div><dt>Database</dt><dd>${escapeHtml(report.health?.database ?? "—")}</dd></div>
      <div><dt>Commit</dt><dd><code>${escapeHtml(report.health?.commit ?? "—")}</code></dd></div>
      <div><dt>Instance</dt><dd>${escapeHtml(report.health?.instance ?? "—")}</dd></div>
      <div><dt>Booted</dt><dd>${escapeHtml(booted)}</dd></div>
      <div><dt>Uptime</dt><dd>${formatDuration(metrics?.uptimeSeconds)}</dd></div>
      <div><dt>Requests</dt><dd>${count} <span class="muted">(${share}% of fleet)</span></dd></div>
      <div><dt>5xx rate</dt><dd>${errorRate}%</dd></div>
    </dl>
    <h3>Routes</h3>
    <table>
      <thead><tr><th>Route</th><th>Count</th><th>5xx</th><th>p50</th><th>p95</th><th>p99</th></tr></thead>
      <tbody>${routeRows}</tbody>
    </table>
    ${report.error ? `<p class="error">${escapeHtml(report.error)}</p>` : ""}
  </article>`;
}

function renderOpsHtml(reports: ReplicaReport[], origins: URL[]): string {
  const generatedAt = new Date().toISOString();
  const totalRequests = reports.reduce(
    (sum, report) => sum + (report.metrics?.totalRequests ?? 0),
    0,
  );
  const healthy = reports.filter((report) => report.status === "healthy").length;

  const colors = ["#4f8cff", "#3ddc97", "#f5c451", "#ff6b6b"];
  const segments = reports
    .map((report, index) => {
      const count = report.metrics?.totalRequests ?? 0;
      const pct = totalRequests > 0 ? (count / totalRequests) * 100 : 0;
      return `<span style="width:${pct.toFixed(1)}%;background:${colors[index % colors.length]}" title="${escapeHtml(report.name)}: ${pct.toFixed(1)}%"></span>`;
    })
    .join("");

  const legend = reports
    .map((report, index) => {
      const count = report.metrics?.totalRequests ?? 0;
      return `<span><i style="background:${colors[index % colors.length]}"></i>${escapeHtml(report.name)}: ${count}</span>`;
    })
    .join("");

  const cards = reports.map((report) => renderReplicaCard(report, totalRequests)).join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="10">
  <title>NoteMind operations</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px; font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; background: #0b1020; color: #e6e9f2; }
    main { max-width: 1180px; margin: 0 auto; }
    h1 { margin: 0 0 4px; font-size: 26px; letter-spacing: -0.02em; }
    h2 { margin: 0; font-size: 17px; }
    h3 { margin: 18px 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #8e99b3; }
    a { color: #8ab4ff; }
    .muted { color: #8e99b3; }
    .sub { margin: 0 0 20px; color: #8e99b3; }
    .summary { display: flex; gap: 24px; flex-wrap: wrap; margin: 18px 0 24px; padding: 16px 18px; background: #111831; border: 1px solid #1e2740; border-radius: 12px; }
    .summary strong { display: block; font-size: 20px; }
    .summary span { color: #8e99b3; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; }
    .bar { display: flex; height: 10px; margin: 10px 0 8px; overflow: hidden; border-radius: 999px; background: #1a2340; }
    .bar span { display: block; height: 100%; }
    .legend { display: flex; gap: 16px; flex-wrap: wrap; font-size: 12px; color: #aab4cc; }
    .legend i { display: inline-block; width: 9px; height: 9px; margin-right: 6px; border-radius: 2px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; }
    .card { padding: 18px; background: #111831; border: 1px solid #1e2740; border-radius: 12px; }
    .card header { display: flex; align-items: center; gap: 9px; }
    .dot { width: 9px; height: 9px; border-radius: 50%; }
    .badge { margin-left: auto; padding: 2px 8px; border-radius: 999px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; background: #1a2340; }
    .badge.healthy { color: #3ddc97; }
    .badge.degraded { color: #f5c451; }
    .badge.unreachable { color: #ff6b6b; }
    .origin { margin: 6px 0 12px; color: #8e99b3; font-size: 12px; word-break: break-all; }
    dl { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 16px; margin: 0; }
    dl div { min-width: 0; }
    dt { color: #8e99b3; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
    dd { margin: 0; font-size: 13px; overflow-wrap: anywhere; }
    code { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; color: #c9d4ef; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { padding: 4px 5px; text-align: right; border-bottom: 1px solid #1e2740; }
    th:first-child, td:first-child { text-align: left; }
    th { color: #8e99b3; font-weight: 500; }
    .error { margin: 12px 0 0; color: #ff9b9b; font-size: 12px; }
    footer { margin-top: 24px; color: #8e99b3; font-size: 12px; }
  </style>
</head>
<body>
<main>
  <h1>NoteMind operations</h1>
  <p class="sub">Generated ${escapeHtml(generatedAt)} · refreshes every 10 seconds · <a href="/">open the app</a></p>

  <section class="summary">
    <div><span>Replicas</span><strong>${healthy}/${reports.length} healthy</strong></div>
    <div><span>Requests since boot</span><strong>${totalRequests}</strong></div>
    <div><span>Load balancer</span><strong>${origins.length} origins</strong></div>
  </section>

  <div class="bar">${segments}</div>
  <div class="legend">${legend || "<span>No replicas configured.</span>"}</div>

  <section class="grid">${cards || `<article class="card"><p class="error">API_ORIGINS is not configured on this Worker.</p></article>`}</section>

  <footer>
    Round-robin across healthy origins. GET/HEAD requests are retried on the
    other origin after a network error or a 5xx; POST/PUT/PATCH/DELETE are sent
    to one replica only, so a write is never duplicated. Metrics are in-memory,
    per replica, and reset when that replica restarts.
  </footer>
</main>
</body>
</html>`;
}

async function handleOps(env: Env, pathname: string): Promise<Response> {
  const origins = parseOrigins(env);
  const reports = await collectReplicas(origins);

  if (pathname === "/ops.json") {
    const response = json(
      {
        generatedAt: new Date().toISOString(),
        loadBalancer: {
          policy: "round-robin with read-only failover",
          origins: origins.map((origin) => origin.origin),
        },
        replicas: reports,
      },
      200,
    );
    response.headers.set("cache-control", "no-store");
    return response;
  }

  const response = new Response(renderOpsHtml(reports, origins), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  response.headers.set("cache-control", "no-store");
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (isOpsPath(url.pathname)) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return json({ error: "method_not_allowed" }, 405);
      }
      const response = await handleOps(env, url.pathname);
      if (request.method === "HEAD") {
        return new Response(null, {
          status: response.status,
          headers: response.headers,
        });
      }
      return response;
    }

    // Static assets (and client-side routes, via SPA fallback).
    if (!isApiPath(url.pathname)) {
      const assetResponse = await env.ASSETS.fetch(request);
      return withAssetCacheHeaders(url.pathname, assetResponse);
    }

    const origins = parseOrigins(env);
    if (origins.length === 0) {
      return json(
        {
          error: "api_not_configured",
          message:
            "The NoteMind API is not connected yet. Set API_ORIGINS on the " +
            "`notemind` Worker to the public URLs of the Express replicas.",
        },
        503,
      );
    }

    return proxyApi(request, url, origins);
  },

  /**
   * Render's free tier spins a web service down after 15 minutes without
   * inbound traffic; its own health checks do not reset that timer. This
   * scheduled request is real inbound traffic and keeps the primary API awake.
   * The secondary replica is deliberately not pinged: it is suspended outside
   * the load-test window to stay inside the 750 free instance-hours.
   */
  async scheduled(
    _controller: unknown,
    env: Env,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<void> {
    const origin = primaryOrigin(env);
    if (!origin) return;

    let target: URL;
    try {
      target = new URL(KEEPALIVE_PATH, origin);
    } catch {
      return;
    }

    ctx.waitUntil(
      fetch(target.toString(), {
        method: "GET",
        signal: AbortSignal.timeout(KEEPALIVE_TIMEOUT_MS),
      }).then(
        () => undefined,
        () => undefined,
      ),
    );
  },
};
