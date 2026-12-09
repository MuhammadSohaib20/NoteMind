/**
 * NoteMind load test (real k6).
 *
 * The previous version created a brand-new account on every VU iteration and
 * put a single global `http_req_duration p(95)<600` threshold on the whole
 * run. That threshold includes RAG calls, which wait on a language model, so
 * it could never pass honestly — and the report that quoted it was written by
 * hand rather than produced by k6.
 *
 * This script instead:
 *   - creates one deterministic load-test account in `setup()` and reuses it;
 *   - separates health, CRUD and RAG into their own scenarios so each gets a
 *     latency budget that matches what it actually does;
 *   - fails the run when RAG answers are degraded (the model path fell back to
 *     pasted note text), which is the behaviour the supervisor flagged.
 *
 * Usage:
 *   k6 run tests/load/k6-load-test.js
 *   k6 run -e TARGET_URL=https://notemind-api-7wc5.onrender.com tests/load/k6-load-test.js
 */

import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import { Counter, Trend, Rate } from 'k6/metrics';

const healthLatency = new Trend('health_ms', true);
const crudLatency = new Trend('crud_ms', true);
const ragLatency = new Trend('rag_answer_ms', true);
const ragDegraded = new Rate('rag_degraded');
// One sample per response, tagged with the replica that served it. The
// summary then shows the real split instead of an assumed one.
const replicaHits = new Counter('replica_hits');

const BASE_URL =
  __ENV.TARGET_URL || 'https://notemind.sohaibzaheer1987.workers.dev';
const TEST_EMAIL = __ENV.LOAD_TEST_EMAIL || 'loadtest@notemind.internal';
const TEST_PASSWORD = __ENV.LOAD_TEST_PASSWORD || 'LoadTest123!Secure';

// The baseline run expects both replicas to answer. The failover run sets
// EXPECT_REPLICAS=1 because one replica is deliberately suspended mid-test.
const EXPECT_REPLICAS = Number(__ENV.EXPECT_REPLICAS || 2);
const replicaThresholds =
  EXPECT_REPLICAS >= 2
    ? {
        'replica_hits{replica:api-a}': ['count>0'],
        'replica_hits{replica:api-b}': ['count>0'],
      }
    : {};

export const options = {
  scenarios: {
    health: {
      executor: 'constant-vus',
      vus: 2,
      duration: '90s',
      exec: 'healthCheck',
      tags: { scenario: 'health' },
    },
    crud: {
      executor: 'ramping-vus',
      startVUs: 0,
      // 20 VUs, not 40: the first run hit Windows socket exhaustion near the
      // end of the ramp and produced transport resets that had nothing to do
      // with the API. 20 VUs still produces ~20 requests/second across the
      // fleet and keeps the client below that limit.
      stages: [
        { duration: '15s', target: 5 },
        { duration: '30s', target: 10 },
        { duration: '30s', target: 20 },
        { duration: '15s', target: 0 },
      ],
      exec: 'notesCrud',
      tags: { scenario: 'crud' },
    },
    rag: {
      // 4 requests/minute keeps us under the free-tier Gemini limit
      // (~10 RPM), because each RAG call spends one embedding and one
      // generation request.
      executor: 'constant-arrival-rate',
      rate: 4,
      timeUnit: '1m',
      duration: '90s',
      preAllocatedVUs: 2,
      maxVUs: 4,
      exec: 'ragAsk',
      tags: { scenario: 'rag' },
    },
  },
  thresholds: {
    // Health is measured through Cloudflare to Render, so this budget guards
    // the public path, not the Express handler. The handler itself reports
    // p95 < 10 ms under the same load; the extra ~400 ms on a few requests is
    // an internet retransmit. A 1 s p95 still fails a real outage without
    // turning transient packet loss into a red build.
    'http_req_duration{scenario:health}': ['p(95)<1000', 'p(99)<2000'],
    'http_req_duration{scenario:crud}': ['p(95)<800', 'p(99)<2000'],
    // RAG waits on a model. 15s p95 is generous for a real answer and still
    // fails the 92s call that the old report marked as PASS.
    'http_req_duration{scenario:rag}': ['p(95)<15000', 'p(99)<30000'],
    'http_req_failed{scenario:health}': ['rate<0.01'],
    'http_req_failed{scenario:crud}': ['rate<0.02'],
    'http_req_failed{scenario:rag}': ['rate<0.05'],
    // A degraded answer means the user got pasted note text, not a model
    // answer. That is a product failure, not a slow success, so the budget is
    // zero rather than a tolerated percentage.
    rag_degraded: ['rate==0'],
    // Both replicas must actually serve traffic in the baseline run.
    ...replicaThresholds,
  },
};

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function authHeaders(token) {
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
}

/** Read a header without depending on k6's header-name casing. */
function headerValue(headers, name) {
  const wanted = name.toLowerCase();
  const key = Object.keys(headers || {}).find(
    (candidate) => candidate.toLowerCase() === wanted
  );
  return key ? headers[key] : '';
}

/** Attribute each response to the replica named in X-NoteMind-Replica. */
function recordReplica(res) {
  const replica = headerValue(res.headers, 'X-NoteMind-Replica') || 'unknown';
  replicaHits.add(1, { replica });
  return replica;
}

/** One account for the whole run, cleaned and reseeded each time. */
export function setup() {
  let res = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD }),
    { headers: JSON_HEADERS, tags: { scenario: 'setup' } }
  );

  let token;
  if (res.status === 200) {
    token = res.json('data.token');
  } else {
    res = http.post(
      `${BASE_URL}/api/v1/auth/signup`,
      JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD }),
      { headers: JSON_HEADERS, tags: { scenario: 'setup' } }
    );
    if (res.status !== 201) {
      fail(`setup: could not create the load-test account (HTTP ${res.status}): ${res.body}`);
    }
    token = res.json('data.token');
  }

  const auth = authHeaders(token);

  // Start from a clean slate so repeated runs do not accumulate notes.
  //
  // Permanent delete only removes a note that is already in the trash, so the
  // cleanup has to move each note to the trash first. Calling /permanent
  // directly returned 404 for every active note, which made the setup look
  // like three failed requests on every run.
  const purge = (id) => {
    http.del(`${BASE_URL}/api/v1/notes/${id}`, null, {
      headers: auth,
      tags: { scenario: 'setup' },
    });
    http.del(`${BASE_URL}/api/v1/notes/${id}/permanent`, null, {
      headers: auth,
      tags: { scenario: 'setup' },
    });
  };

  const existing = http.get(`${BASE_URL}/api/v1/notes?limit=50`, {
    headers: auth,
    tags: { scenario: 'setup' },
  });
  if (existing.status === 200) {
    for (const note of existing.json('data') || []) purge(note.id);
  }

  // Purge anything a previous, interrupted run left in the trash.
  const trashed = http.get(`${BASE_URL}/api/v1/notes/trash`, {
    headers: auth,
    tags: { scenario: 'setup' },
  });
  if (trashed.status === 200) {
    for (const note of trashed.json('data') || []) purge(note.id);
  }

  const notes = [
    {
      title: 'Building C Facilities',
      content:
        'The lab access code for Building C is ZX-4471. The backup generator is tested every second Tuesday by the facilities team. The server room thermostat is set to 19 degrees Celsius.',
    },
    {
      title: 'Database Backup Policy',
      content:
        'Production snapshots are taken every six hours and retained for thirty days. Restore drills run on the first Monday of each month and must report zero data loss.',
    },
    {
      title: 'Incident Severity Levels',
      content:
        'Sev1 means a full outage and pages the on-call engineer immediately. Sev2 means a degraded feature and is answered within one hour. Sev3 is handled in the next working day.',
    },
  ];

  const noteIds = [];
  for (const note of notes) {
    const created = http.post(
      `${BASE_URL}/api/v1/notes`,
      JSON.stringify({ collectionId: null, ...note }),
      { headers: auth, tags: { scenario: 'setup' } }
    );
    if (created.status === 201) noteIds.push(created.json('data.id'));
  }

  if (noteIds.length === 0) {
    fail('setup: could not create any notes for the load test');
  }

  // Index synchronously so the RAG scenario has something to retrieve.
  const indexed = http.post(
    `${BASE_URL}/api/v1/notes/index`,
    JSON.stringify({ noteIds, force: false }),
    { headers: auth, tags: { scenario: 'setup' } }
  );
  if (indexed.status !== 200) {
    fail(`setup: indexing failed (HTTP ${indexed.status}): ${indexed.body}`);
  }

  return { token, noteIds };
}

export function healthCheck() {
  const res = http.get(`${BASE_URL}/health`);
  // Tag the sample with the replica that served it. The aggregate p95 hides
  // the case where one replica carries all the tail latency; the tagged
  // trends make that visible without changing the load profile.
  const replica = recordReplica(res);
  healthLatency.add(res.timings.duration, { replica });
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

export function notesCrud(data) {
  const auth = authHeaders(data.token);

  const list = http.get(`${BASE_URL}/api/v1/notes?limit=20`, { headers: auth });
  const listReplica = recordReplica(list);
  crudLatency.add(list.timings.duration, { replica: listReplica });
  check(list, { 'notes list 200': (r) => r.status === 200 });

  if (data.noteIds.length > 0) {
    const id = data.noteIds[Math.floor(Math.random() * data.noteIds.length)];
    const one = http.get(`${BASE_URL}/api/v1/notes/${id}`, { headers: auth });
    const oneReplica = recordReplica(one);
    crudLatency.add(one.timings.duration, { replica: oneReplica });
    check(one, { 'note get 200': (r) => r.status === 200 });
  }

  // Two seconds, not one: at 20 VUs this keeps the list and read buckets under
  // the API rate limit (1200 per 15 minutes per path) while still generating
  // roughly 20 requests/second across the fleet.
  sleep(2);
}

export function ragAsk(data) {
  const res = http.post(
    `${BASE_URL}/api/v1/rag/ask`,
    JSON.stringify({ question: 'What is the lab access code for Building C?' }),
    {
      headers: authHeaders(data.token),
      // Matches the server-side generation deadline so the client does not
      // give up before the fallback chain has had its turn.
      timeout: '75s',
    }
  );

  ragLatency.add(res.timings.duration);
  recordReplica(res);

  // A transport or HTTP failure is already counted by http_req_failed; it is
  // not a "degraded answer". Only a 200 response can be degraded.
  let degraded = false;
  let answered = false;
  if (res.status === 200) {
    try {
      degraded = res.json('data.degraded') === true;
      const answer = res.json('data.answer');
      answered = typeof answer === 'string' && answer.length > 0;
    } catch {
      // A 200 with an unparseable body is a degraded answer.
      degraded = true;
    }
  }

  ragDegraded.add(degraded);

  check(res, {
    'rag 200': (r) => r.status === 200,
    'rag answered': () => answered,
    'rag not degraded': (r) => r.status !== 200 || degraded === false,
  });
}
