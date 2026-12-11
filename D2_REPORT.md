# Deliverable 2 Report: NoteMind RAG, AI Pipeline & Containerization

**Project:** NoteMind  
**Deliverable:** 2 — Retrieval-Augmented Generation (RAG), Multimodal AI Ingestion & Production Containerization  
**Status:** Complete  
**Revised:** 11 December 2026 — Section 3A carries the final live vector-retrieval proof from the Worker and both replicas; the earlier 2 December correction remains as history.

---

## 1. Architectural Decisions

1. **Provider Chain with Instant Failover**
   - **Primary Embeddings:** Google Gemini (`gemini-embedding-2`, 768 dimensions) with asymmetric task prompts (`task: question answering | query: ...`).
   - **Primary Generation:** Groq (`qwen/qwen3.8-27b`) in the deployed environment, with Google Gemini (`gemini-3.8-flash` and `gemini-3.5-flash-lite`) as the fallback chain.
   - **Why Groq is first:** Gemini rejects Render's Singapore egress with `FAILED_PRECONDITION: User location is not supported for the API use`, so a Gemini-first chain could never answer from the live deployment. Groq answers from the same region. The order is configuration (`AI_GEN_PRIMARY`), not a code fork.
   - **Groq output cap:** `AI_GROQ_MAX_OUTPUT_TOKENS=900`. Groq's free tier rejected the RAG default of 4096 output tokens with HTTP 429; the cap is a provider limit, not a limit on the answer's usefulness.
   - **Keyword retrieval fallback:** if the query embedding fails, retrieval falls back to the keyword scorer over the user's notes (tag, title and content matches) and generation still runs over those notes. The response carries `retrieval: "keyword"` and `degraded: false`, so the user still gets a model answer rather than pasted note text.
   - **Decision:** Rather than relying on a single vendor or failing hard on quota limits, NoteMind implements an automatic fallback cascade with request-level deadlines. If the primary model encounters rate limits (HTTP 429) or transient 503 high-demand errors, the engine hops to the fast fallback model or Gemini without interrupting the user.

2. **Real-time Answer Streaming via Server-Sent Events (SSE)**
   - **Decision:** Implemented `POST /api/v1/rag/ask/stream` using SSE (`text/event-stream`).
   - **Protocol:**
     - `meta`: Immediately dispatches retrieved context count and query metadata.
     - `delta`: Streams LLM text deltas token-by-token for natural typing latency.
     - `restart`: If a provider stalls mid-stream and failover kicks in, the client resets buffer cleanly.
     - `done`: Final structured payload including full markdown answer, cited note sources, and degradation status (`degraded: false`).
   - Standard non-streaming `POST /api/v1/rag/ask` is preserved for programmatic batch callers.

3. **Background Auto-Indexing on Write & Self-Healing**
   - **Decision:** Asynchronous auto-indexing on note creation and updates (`POST /api/v1/notes`, `PUT /api/v1/notes/:id`).
   - **Design:** Creating or editing a note immediately returns HTTP 201/200 so the UI remains instantaneous (<50ms). A background task chunks and embeds the content without blocking user input.
   - **Self-Healing:** When the note list is fetched, any unindexed note is automatically scheduled for indexing in the background. The manual `POST /api/v1/notes/index` endpoint remains available for bulk admin re-indexing.

4. **Two-Tier Document Ingestion & Scanned OCR**
   - **Digital PDFs & Documents:** Extracted via fast text stream parsers (`pdf-parse`, `mammoth`).
   - **Scanned PDFs & Images:** Converted to high-DPI page buffers via `@napi-rs/canvas` / `pdf-to-img` and processed through Tesseract OCR (`tesseract.js`) with per-page deadlines.

5. **Production Docker Containerization & Multi-Stage Architecture**
   - **Multi-Stage Build (`Dockerfile`):**
     - `build` stage: Compiles backend TypeScript and drops `devDependencies` via `npm prune --omit=dev`.
     - `client-build` stage: Builds optimized production React bundle via Vite.
     - `runtime` stage: Minimal `node:24-bookworm-slim` container installing necessary shared system libraries (`libstdc++6`, `fontconfig`, `fonts-dejavu-core`) for native canvas and PDF OCR processing.
   - **Security Hardening:** Enforces non-root container execution (`USER node`) and restricted secrets directory permissions (`chmod 700 /app/secrets`).
   - **Automated Secret Lifecycle:** Custom entrypoint script (`docker/entrypoint.sh`) validates `JWT_SECRET` and generates/persists a 48-byte cryptographically secure fallback secret if omitted.
   - **Compose Orchestration (`compose.yaml`):** Two-service stack containing PostgreSQL 16 with `pgvector` (`pgvector/pgvector:pg16`) and the full-stack app. Includes declarative healthchecks (`pg_isready` and Node HTTP `/health` probe), volume persistence (`postgres_data`, `app_secrets`, `ai_cache`, `backups`), and graceful shutdown (`stop_grace_period: 30s`).

6. **PostgreSQL 16 + pgvector Database Architecture & Cloud Compatibility**
   - **Runtime Database:** Shifted from embedded prototype storage to a production PostgreSQL 16 connection pool (`pg.Pool`) with parameterized query execution.
   - **Advisory Lock Migrations:** Automated migration runner uses PostgreSQL advisory locks (`pg_advisory_lock`) to coordinate safe concurrent startups and records checksummed migrations in `schema_migrations`.
   - **Managed / Cloud Provider Support:** Fully compatible with both local Dockerized PostgreSQL and managed cloud PostgreSQL instances (e.g., Supabase with `pgvector 0.8.2` and transaction/session pooling).

---

## 2. Key Engineering Trade-offs

| Decision | Alternative Considered | Why Chosen | Trade-off Made |
|---|---|---|---|
| **SSE Streaming** | Long-polling or single-shot JSON | Lower perceived latency; user sees thoughts formulate in real time. | Higher connection handling complexity; SSE requires custom chunk parsing on the client. |
| **Async Auto-Indexing** | Synchronous embedding on note save | Zero latency impact on note typing and autosave. | Very brief window (<1-2s) where newly typed note is being embedded; mitigated by optimistic UI and list-fetch self-healing. |
| **PostgreSQL 16 + pgvector** | Embedded PGlite or external standalone vector DBs (Pinecone/Weaviate) | Unified relational data and vector storage with ACID transactional integrity, full SQL query capabilities, and zero vendor lock-in. | Requires running a PostgreSQL server/container or managed cloud instance rather than pure in-memory execution. |
| **Multi-Stage Containerization** | Single-stage monolithic container or native hosting | Drastically reduces final image size, eliminates build tools and dev dependencies from production runtime, and guarantees reproducible environments. | Slightly longer initial build time during client and TypeScript compilation phases. |
| **Chunking Strategy (1800 chars / 250 overlap)** | Fixed small chunking (e.g. 500 chars) or whole-document | Balances semantic context window with retrieval precision; aligns on paragraph & sentence boundaries with a 120-char min merge threshold. | Larger chunk embeddings capture broader context but require deduplication across multi-chunk matches in cited sources. |

---

## 3. Live Testing Verification

### A. Live Model Generation (`degraded: false`)

**What was wrong (2 December 2026).** The deployed API returned the extractive
fallback — retrieved note text, not a model answer — with `degraded: true`, and
a live call took **97,649 ms**. The Render logs showed why:

```
06:00:44  gemini.generateContent: request failed (503), retrying in 940ms  [attempt 1/3]
06:01:14  gemini.generateContent: request failed (503), retrying in 1550ms [attempt 2/3]
06:02:15  [ai] generation provider "gemini" (gemini-3.8-flash) failed: 504 DEADLINE_EXCEEDED
06:02:15  POST /api/v1/rag/ask 200 durationMs=97265
```

`gemini-3.8-flash` was returning 503 "high demand", and each failed attempt held
the request for 30–60 s. Three attempts per model consumed about 91 s before the
chain reached `gemini-3.5-flash-lite`, which answered in under a second. When
that budget crossed the 120 s deadline, the controller served
`buildExtractiveAnswer(...)` and set `degraded: true` — the pasted note text the
reviewer saw.

**Fix (commit `6f04814`).** One attempt per model — the provider chain is the
retry — with a 20 s per-attempt timeout, a 70 s chain deadline, and a five-minute
cooldown for a model that fails with 5xx, 429 or a timeout. The non-streaming
path now honours the cooldown as well; previously only the streaming path did.

**Verified against the live API after that deploy.**

| Call | Latency | `degraded` | Answer length |
|---|---|---|---|
| 1 | 7,125 ms | `false` | 293 chars |
| 2 | 6,136 ms | `false` | 430 chars |

Both responses were synthesised Markdown answers grounded in the retrieved
note, not note text. The response body contains `question`, `answer`,
`retrievedNotes`, `sources` and `degraded`. There is **no** `provider` field;
the earlier version of this report showed one that the API never returned.

```json
{
  "success": true,
  "data": {
    "question": "What is the lab access code for Building C?",
    "answer": "Here is the lab access code for Building C based on your notes: ...",
    "retrievedNotes": [ ... ],
    "sources": [ ... ],
    "degraded": false
  }
}
```

**Second correction (commit `52dfbd3`): the deployment region.** The chain fix
above stopped one model from consuming the whole deadline, but it did not make
Gemini answer from Render. Gemini's generation API rejects the Singapore egress
with `FAILED_PRECONDITION: User location is not supported for the API use`, so a
Gemini-first chain could not produce a real answer in the deployed environment.
Groq (`qwen/qwen3.8-27b`) is now the first generation provider
(`AI_GEN_PRIMARY=groq`); Gemini remains the fallback for regions where it is
reachable. Groq's free tier also rejected the RAG default of 4096 output tokens
with HTTP 429, so the Groq request is capped at 900 tokens
(`AI_GROQ_MAX_OUTPUT_TOKENS=900`).

Query embeddings hit the same region restriction. Retrieval now falls back to
the keyword scorer when the embedding call fails; generation still runs over the
keyword-selected notes, so the user receives a real model answer rather than
pasted note text. The response reports which path ran in `retrieval`.

**Verified against both live replicas after `52dfbd3`:**

| Replica | Latency | `degraded` | `retrieval` | Answer |
|---|---|---|---|---|
| api-a | 1,743 ms | `false` | `keyword` | "the lab access code for Building C is **ZX-4471**" |
| api-b | 1,434 ms | `false` | `keyword` | same |

The answer is a synthesised Markdown response with a "Key Points" and "Sources"
section, not the note body. (The live response uses emoji headings; they are
omitted here because the Windows terminal used to capture the JSON mangles
them.)

**Final verification (11 December 2026).** The final check created a temporary note whose only
distinctive fact was `The launch code for Project Orion is ORION-1147`, indexed it, and asked
*"What is the launch code for Project Orion?"* through the Worker and then directly against each
replica. Every response was a synthesised answer with three cited sources, not the note body.

| Target | Latency | `degraded` | `retrieval` | Sources | Answer length | Contains `ORION-1147` |
|---|---:|---|---|---:|---:|---|
| Worker | 2,554 ms | `false` | `vector` | 3 | 179 chars | yes |
| api-a | 4,446 ms | `false` | `vector` | 3 | 179 chars | yes |
| api-b | 4,079 ms | `false` | `vector` | 3 | 166 chars | yes |

The answer began `According to your Live RAG verification 11 Dec notes, the launch code for
Project Orion is ORION-1147` and ended with a Sources section. The temporary note was deleted
after the test. Raw responses are committed as
`docs/evidence/live-rag-worker-2026-12-11.json`, `live-rag-api-a-2026-12-11.json` and
`live-rag-api-b-2026-12-11.json`.

The earlier 2 and 9 December checks exercised the keyword fallback (`ZX-4471`) and remain in
`docs/evidence/`. The final proof above used the normal vector path on all three targets.

### B. Typed Note RAG Demo
- Created a note titled *"Project Delta Launch Notes"* detailing specific dates, milestones, and tech stacks.
- Asked: *"What are the launch milestones for Project Delta?"*
- **Outcome:** Exact semantic retrieval matching chunk score > 0.82; answer synthesised accurately from note content with direct link to the note.

### C. Scanned PDF & OCR Extraction Demo
- Uploaded a scanned image-only PDF document (*receipt / scanned lecture note*).
- OCR background pipeline processed image frames, extracted text content into the note body, and triggered auto-indexing.
- Asked a specific factual question present only within the scanned image text.
- **Outcome:** Extracted text matched via vector similarity; model generated accurate grounded answer with `degraded: false`.

### D. Automated Integration & Regression Suite
- `npm test` on 11 December 2026: **7 suites, 60 tests, all passing** against a disposable PostgreSQL 16 + pgvector database (CI run `48246138443`).
- `npx tsc --noEmit`: clean.
- Covers RAG vector search, scoped note filtering, multi-user isolation, SSE streaming, generation failover, the replica identity/metrics endpoints, and keyset pagination on `(updated_at, id)` — including a forced `updated_at` tie that proves every note is returned exactly once.

### E. Containerization & Database Verification
- Validated complete container stack specification (`Dockerfile`, `compose.yaml`, `.dockerignore`, `docker/entrypoint.sh`).
- Verified database connectivity and vector operations against PostgreSQL with `pgvector 0.8.2`:
  - **Relational Integrity**: Foreign key constraints and cascade deletions confirmed operational.
  - **Vector Cosine Search (`<=>`)**: Verified sub-150ms execution on 100 realistic notes with 768-dimensional embeddings.
  - **Advisory Lock Migrations**: Applied all 4 Prisma migrations safely (`0_init`, `1_note_trash_and_previews`, `2_collection_colors`, `3_rag_real_embeddings`).
  - **Healthcheck Endpoint (`/health`)**: Confirmed HTTP 200 with `{ status: 'ok', database: 'ok' }`.

> Figures in subsection E come from the benchmark scripts under `scripts/`.
> Re-run `npm run benchmark:explain` and `npm run benchmark:nplusone` to reproduce
> them; they are not produced by the test suite.
