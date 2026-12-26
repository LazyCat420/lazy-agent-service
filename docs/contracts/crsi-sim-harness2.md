# Self-Improvement Memory (SIM) & Harness2 Interlock Contract

## Scope

Implements problem-indexed Self-Improvement Memory (`SimStore`), per-`(agent_name, modelFamily)` opening tool stacks (`TradingToolStacks`), and `PromotionController`-gated `/vllm-shim` interlocks (`TradingToolProtocol` + `VllmShimService`) across local DeepSeek endpoints (`gold-spark` / `goldspark` `10.0.0.141:8001`, `dell2` / `dellbox1` `10.0.0.37:8888`, `dell1` / `dellbox2` `10.0.0.131:8888`).

(`CrossModelCrsiService` and `POST /harness2/crsi/selftest` were retired in favor of the linear trading harness in `linear-trading-desk-v1.md`.)

## Hard Invariants

1. **100% Local Inference:** Every model slug is resolved dynamically at call time via `GET /v1/models` (`discoverPoolModel` / `pickPoolModel` and live shim model discovery). Zero cloud models enter product or trading inference.
2. **Shadow-Capped Live Safety:** Unpromoted per-family stacks and candidate interlocks never alter live `/vllm-shim` traffic (`allowUnpromotedFamily: false` on live turns; promotion remains shadow-capped).
3. **Canonical Tool Schema Sync (`M10`):** `schedule_research` in `tool_schemas/trading/research-scheduling.json` declares `non_earnings` (`boolean`) in lockstep with `trading-service/app/tools/research_tools.py`.
4. **Unverified SIM attempts stay unverified:** an adopted attempt recorded without an outcome evaluator is stored with `verified: false` and `passed: null`, and SIM prompts render it as `UNVERIFIED`, never as a pass.
5. **Bounded runs:** `POST /harness2/run` answers 409 when the run's own domain already has an active run, else 429 when `HARNESS2_MAX_ACTIVE_RUNS` (default 1) runs are active across all domains; a run past `HARNESS2_RUN_TIMEOUT_MS` (default 90 min) is aborted and recorded `timed-out`. A run whose result is not `ok` or `cancelled` is recorded `failed` (the detail stays in `result.status`); a run past the deadline is `timed-out` whatever its result. Both env values must be positive integers; anything else uses the default (there is no "unlimited").
