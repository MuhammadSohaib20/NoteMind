/**
 * Cloudflare Worker in front of the NoteMind frontend.
 *
 * Two jobs:
 *   1. Serve the built Vite bundle from ./dist (SPA fallback for client routes).
 *   2. Proxy /api/* and /health to the Express API, so the browser only ever
 *      talks to one origin. That keeps `BASE_URL = '/api/v1'` in
 *      client/src/api/client.ts working unchanged and avoids CORS entirely.
 *
 * API_ORIGIN (Worker variable or secret) is the public base URL of the API,
 * for example https://notemind-api.onrender.com — no trailing slash needed.
 */

type AssetFetcher = {
  fetch(request: Request): Promise<Response>;
};

export interface Env {
  ASSETS: AssetFetcher;
  API_ORIGIN?: string;
}

const API_PATHS = ["/api", "/health"] as const;

// The query string makes keep-alive pings easy to spot in the API logs.
const KEEPALIVE_PATH = "/health?keepalive=1";
const KEEPALIVE_TIMEOUT_MS = 25_000;

function isApiPath(pathname: string): boolean {
  return API_PATHS.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Static assets (and client-side routes, via SPA fallback).
    if (!isApiPath(url.pathname)) {
      const assetResponse = await env.ASSETS.fetch(request);
      return withAssetCacheHeaders(url.pathname, assetResponse);
    }

    if (!env.API_ORIGIN) {
      return json(
        {
          error: "api_not_configured",
          message:
            "The NoteMind API is not connected yet. Set API_ORIGIN on the " +
            "`notemind` Worker to the public URL of the Express API.",
        },
        503,
      );
    }

    let origin: URL;
    try {
      origin = new URL(env.API_ORIGIN);
    } catch {
      return json(
        {
          error: "api_origin_invalid",
          message: "API_ORIGIN must be an absolute http(s) URL.",
        },
        500,
      );
    }

    const target = new URL(url.pathname + url.search, origin);

    // Reuse the original request so methods, headers and streamed bodies
    // (uploads, SSE) pass through untouched.
    const proxied = new Request(target.toString(), request);
    proxied.headers.set("X-Forwarded-Host", url.host);
    proxied.headers.set("X-Forwarded-Proto", url.protocol.replace(":", ""));

    return fetch(proxied);
  },

  /**
   * Render's free tier spins a web service down after 15 minutes without
   * inbound traffic; its own health checks do not reset that timer. This
   * scheduled request is real inbound traffic and keeps the API awake.
   */
  async scheduled(
    _controller: unknown,
    env: Env,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<void> {
    if (!env.API_ORIGIN) return;

    let target: URL;
    try {
      target = new URL(KEEPALIVE_PATH, env.API_ORIGIN);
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
