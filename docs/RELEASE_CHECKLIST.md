# Release Checklist — LogicForge

Status: hardening complete; platform deployed (Vercel serverless, Docker, Render
Blueprint). Each item references the evidence that satisfies it.

## Verification

- [x] All supported gate truth tables pass reference tests (223 unit tests, `tests/unit/`)
- [x] Golden combinational circuits reproduce committed tables (5 fixtures, 100× determinism)
- [x] Golden sequential circuits reproduce committed waveforms (3 fixtures, 100× determinism)
- [x] Sequential clock/state semantics tested (INC/DEC boundary rules, async, four-valued)
- [x] Verification engine: exhaustive invariants with scope labels (FSM firings, comb vectors)
- [x] Signature test: faulty traffic FSM → reproducible counterexample (test_signature_verification.py)
- [x] Fault injection + repair: seeded fault detected, repair re-verified (test_signature_phase4.py)
- [x] Optimization: objective improves, truth table preserved (test_signature_phase5.py)
- [x] Interrupts: NMI/INTR/IF masking, deterministic schedule (test_interrupts.py)
- [x] 8086 subset: golden programs + flag vectors (test_golden_cpu.py)
- [x] Co-simulation: port latency + X propagation (test_cosim.py)
- [x] Explanations: evidence citations, deterministic (test_explain.py, test_signature_phase9.py)
- [x] 984 tests passing, 92% coverage (CI gate ≥90%)
- [x] ruff check + ruff format clean
- [x] mypy --strict clean across all 12 engine packages + API
- [x] Web production build (tsc + vite) passes
- [x] 10 Playwright E2E tests over the real UI (CI job)
- [x] Remote CI (GitHub Actions): ruff + format + mypy + pytest+cov + web build + pip-audit + Docker smoke

## Determinism

- [x] Combinational: 100× byte-identical trace replay per golden fixture
- [x] Sequential: 100× byte-identical trace replay per golden fixture
- [x] Explanations: deterministic (same evidence → same output, pinned by test)
- [x] All engines: no clocks, no randomness, no wall-time dependencies

## Deployment

- [x] Dockerfile.full: single-origin image (built UI + API in one uvicorn process)
- [x] docker-compose.yml: one service, health check on `/api/health`
- [x] Docker image smoke-tested in CI (health + UI over HTTP)
- [x] .dockerignore: excludes .venv, node_modules, .git, PRIVATE_CONTEXT.md
- [x] Vercel serverless config (api/index.py + vercel.json) — live deployment
- [x] Render Blueprint (render.yaml) — one-click public deployment
- [x] Optional bearer-token write auth (`LOGICFORGE_AUTH_TOKEN`)
- [x] SQLite persistence (projects, versions, runs) with online backup endpoint

## Known limitations (see docs/LIMITATIONS.md for the full list)

- Single optional bearer token, not multi-user auth or multi-tenancy
- SQLite is single-node; serverless deploys are ephemeral across cold starts
- No Docker image published to a registry (local build only)
- Explanation engine's grounded layer is rule-based; generative AI is BYOK and labeled

## Post-release backlog

1. Sequential component palette in the circuit editor
2. Performance benchmarks (1000-gate circuit, per the master prompt budget)

## Curriculum phases (C-series)

- [x] C1 — numsys engine (bases, complements, BCD/Excess-3/Gray, step traces)
- [x] C2 — boolean engine (parser, SOP/POS, theorems, NAND/NOR transform)
- [x] C3 — K-map + Quine-McCluskey minimization with don't-cares
- [x] C4 — combinational library (full adder, binary→Gray, parity, 4:1 mux)
- [x] C5 — sequential curriculum (characteristic/excitation tables, detectors)
- [x] C6 — 8086 timing model, expanded mnemonics, addressing modes
- [x] C7 — 8259 PIC engine: ICW/OCW state machine, priority/rotation, EOI family,
      scheduled delivery traces, PIC→8086 end-to-end integration, `POST /api/8086/pic`
- [x] C10 — curriculum layer: 6 lessons, 7 engine-graded exercises
      (numsys/boolean/kmap/sequential/cpu8086/pic), deterministic grader with
      evidence + scope labels, `/api/curriculum/*` endpoints
