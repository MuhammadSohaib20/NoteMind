/**
 * Stable identity for the process serving a request.
 *
 * Render provides RENDER_SERVICE_NAME and RENDER_GIT_COMMIT. REPLICA_ID is set
 * explicitly on each service so the dashboard can tell two replicas apart even
 * when their generated hostnames look alike.
 */

export function replicaId(): string {
  return (
    process.env.REPLICA_ID?.trim() ||
    process.env.RENDER_SERVICE_NAME?.trim() ||
    process.env.HOSTNAME?.trim() ||
    'local'
  );
}

export function commitId(): string {
  const sha = (process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || '').trim();
  return sha ? sha.slice(0, 12) : 'unknown';
}

export function instanceId(): string | null {
  return process.env.RENDER_INSTANCE_ID?.trim() || null;
}
