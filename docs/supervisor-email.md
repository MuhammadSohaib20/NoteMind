# Supervisor email — draft

Fill the bracketed fields, then send this once. It is the only email needed for the review
follow-up; the visit is requested in the same message.

**To:** [supervisor email]  
**Subject:** NoteMind D1–D3 delivery — live demo, evidence, and a visit request

Dear [Supervisor name],

I have completed the corrections from the Deliverable 2 review and the Deliverable 3 work. The
application is live at <https://notemind.sohaibzaheer1987.workers.dev>, and the formal report is
`REPORT.md` in the repository, tagged `v0.3-infra`:
<https://github.com/MuhammadSohaib20/NoteMind/blob/v0.3-infra/REPORT.md>.

The review points are addressed:

- **Ask My Notes now returns a real model answer.** Live calls against both replicas returned
  `degraded: false` in 1.74 s and 1.43 s, with a grounded answer ("ZX-4471") rather than pasted
  note text. The measured response and the Render log excerpts are in `D2_REPORT.md` §3A.
- **D3 load testing is real k6 2.4.0**, run from GitHub Actions with separate budgets.
  Baseline: 819 requests, 0 failed, health p95 353 ms, CRUD p95 366 ms, RAG p95 7.39 s, 0%
  degraded, split 404/402 across the two replicas. Failover with replica B suspended mid-run:
  461 requests, 0 failed, p95 532 ms, p99 837 ms, worst response 1.00 s.
- **Two replicas, a load balancer and monitoring are live.** `api-a` and `api-b` sit behind the
  Cloudflare Worker, and `/ops` shows both replicas with per-route latency and 5xx counts.
- **Immutable caching is live** for hashed assets (`/assets/*`,
  `Cache-Control: public, max-age=31536000, immutable`), while `index.html` revalidates.

The technical detail and the incident runbooks are in `SCALING_AND_INCIDENT_REPORT.md`. The
runs are linked there and in `docs/evidence/`:

- Baseline: <https://github.com/MuhammadSohaib20/NoteMind/actions/runs/46930263416>
- Failover: <https://github.com/MuhammadSohaib20/NoteMind/actions/runs/46931321490>
- CI on the delivery commit: <https://github.com/MuhammadSohaib20/NoteMind/actions/runs/46927888115>

Replica B is normally a standby to stay inside Render's free 750 instance-hours, but both
replicas will be running for the visit.

Could we schedule the visit? The walkthrough takes about 20 minutes. I can demonstrate the live
answer, the `/ops` dashboard, the cache headers and the load-test evidence, and answer questions
on the reports. I am available [visit slot 1] or [visit slot 2]; please tell me which suits you,
or suggest another time.

Kind regards,  
[Your name]  
[Student number]  
[Contact]
