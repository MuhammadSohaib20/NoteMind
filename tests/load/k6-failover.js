/**
 * Failover probe for the two-replica deployment.
 *
 * Run this while an operator suspends one replica (or while it is restarting).
 * Five VUs keep asking /health through the Worker; every response is attributed
 * to the replica named in X-NoteMind-Replica. A passing run means the load
 * balancer moved traffic to the surviving replica without user-visible errors.
 *
 * This is deliberately a separate, smaller run from k6-load-test.js: the
 * baseline test asks "how does the fleet behave when both replicas are up?",
 * while this one asks "what does a user see while one replica disappears?".
 *
 * Usage:
 *   k6 run tests/load/k6-failover.js
 *   k6 run -e TARGET_URL=https://notemind-api-7wc5.onrender.com tests/load/k6-failover.js
 */

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL =
  __ENV.TARGET_URL || 'https://notemind.sohaibzaheer1987.workers.dev';

const replicaHits = new Counter('replica_hits');

export const options = {
  scenarios: {
    failover: {
      executor: 'constant-vus',
      vus: 5,
      duration: '120s',
      tags: { scenario: 'failover' },
    },
  },
  thresholds: {
    // A failover is allowed to add a little latency, but not to fail requests.
    'http_req_failed{scenario:failover}': ['rate<0.01'],
    'http_req_duration{scenario:failover}': ['p(95)<2000', 'p(99)<5000'],
  },
};

function headerValue(headers, name) {
  const wanted = name.toLowerCase();
  const key = Object.keys(headers || {}).find(
    (candidate) => candidate.toLowerCase() === wanted
  );
  return key ? headers[key] : '';
}

export default function () {
  const res = http.get(`${BASE_URL}/health`);
  const replica = headerValue(res.headers, 'X-NoteMind-Replica') || 'unknown';
  replicaHits.add(1, { replica });

  check(res, {
    'health 200': (r) => r.status === 200,
    'database ok': (r) => {
      try {
        return r.json('database') === 'ok';
      } catch {
        return false;
      }
    },
  });

  sleep(1);
}
