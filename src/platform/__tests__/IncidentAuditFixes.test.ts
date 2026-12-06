/**
 * Targeted tests for the Component 2 (lazy-agent-service) incident-audit fixes:
 *  - CoreLoop model_call, retry, and tool_execution span instrumentation
 *  - Completion-claim verifier regex tightening, hasToolsAvailable, and vacuous-pass holes
 *  - Finalizer run_id fallback scoping and verifier span attributes
 *  - RunEvidenceStore LRU eviction and HarnessInstrumenter.complete() cleanup + cancel status
 *  - BaseAgenticHarness.consumeStream client-cancel UNSET status
 *  - TraceExporter bounded requeue, exponential backoff, 4xx drop, flushAll anti-spin,
 *    GET /platform/telemetry/exporter, and GET /health summary
 */
import type { Express, NextFunction, Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import * as http from "node:http";

import { runCoreLoopForAgent, type AgentRouteAdapterContext } from "../../core/loop/AgentRouteAdapter.ts";
import { HarnessInstrumenter } from "../trace/HarnessInstrumenter.ts";
import { TraceContext } from "../trace/TraceContext.ts";
import { TraceExporter } from "../trace/TraceExporter.ts";
import { DeterministicVerifiers } from "../verify/DeterministicVerifiers.ts";
import { RunEvidenceStore } from "../verify/RunEvidenceStore.ts";
import { finalizeTextGeneration, type FinalizerContext } from "../../services/harnesses/lifecycle/Finalizer.ts";
import ReActHarness from "../../services/harnesses/ReActHarness.ts";
import AgenticLoopState from "../../services/AgenticLoopState.ts";
import type { AgenticContext, ConversationMessage } from "../../services/harnesses/types.ts";
import type { ChatMessage } from "../../types/ProviderTypes.ts";
import type { SpanData } from "../contracts/telemetry.ts";
import type { StreamChunk } from "../../types/provider.ts";
import { installHealthRoutes } from "../../boot/server.ts";
import type { HealthProbe } from "../../boot/healthProbe.ts";
import platformRouter from "../../routes/PlatformRoutes.ts";
import logger from "../../utils/logger.ts";

function makeSpanData(overrides: Partial<SpanData> & { span_id: string; run_id: string }): SpanData {
  return {
    trace_id: "trace_test_1",
    name: "tool_exec:sample",
    kind: "tool_execution",
    status: "OK",
    start_time: new Date().toISOString(),
    end_time: new Date().toISOString(),
    attributes: {},
    events: [],
    links: [],
    ...overrides,
  };
}

function makeAdapterContext(overrides: Partial<AgentRouteAdapterContext> = {}): AgentRouteAdapterContext {
  return {
    project: "vllm-trading-bot",
    username: "trader",
    agent: "analyst",
    options: { maxTokens: 4096 },
    messages: [{ role: "user", content: "Analyze NVDA" }] as ChatMessage[],
    provider: {},
    providerName: "vllm",
    resolvedModel: "local/qwen-test",
    signal: new AbortController().signal,
    runtimeTools: {
      finalTools: [
        { name: "get_quote", description: "quote", parameters: { type: "object", properties: {} } },
        { name: "write_note", description: "note", parameters: { type: "object", properties: {} } },
      ],
    },
    emit: () => {},
    ...overrides,
  };
}

beforeEach(() => {
  RunEvidenceStore.getGlobalInstance().clearAll();
  TraceExporter.getGlobalInstance().clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CoreLoop AgentRouteAdapter telemetry instrumentation", () => {
  it("records streaming model_call and tool_execution spans with tokens and aggregates in manifest", async () => {
    const instrumenter = HarnessInstrumenter.startRun({
      project: "vllm-trading-bot",
      agentRole: "analyst",
      model: "local/qwen-test",
    });
    const runId = instrumenter.runManifest.run_id;
    const traceId = instrumenter.runManifest.trace_id;

    let turn = 0;
    const ctx = makeAdapterContext({
      provider: {
        async *generateTextStream(): AsyncIterable<StreamChunk> {
          turn += 1;
          if (turn === 1) {
            yield { type: "toolCall", id: "c1", name: "get_quote", args: { ticker: "NVDA" } };
            yield {
              type: "usage",
              usage: { inputTokens: 100, outputTokens: 25, cacheReadInputTokens: 40 } as StreamChunk & {
                inputTokens: number;
                outputTokens: number;
              } as never,
            };
          } else {
            yield "NVDA analysis ready.";
            yield { type: "usage", usage: { inputTokens: 150, outputTokens: 50 } };
          }
        },
      },
      runtimeToolExecutor: async () => ({ price: 135.5 }),
    });

    await TraceContext.run(
      {
        trace_id: traceId,
        run_id: runId,
        currentSpan: instrumenter.rootSpan,
        current_span_id: instrumenter.rootSpan.span_id,
      },
      () => runCoreLoopForAgent(ctx),
    );

    const activeSpans = RunEvidenceStore.getGlobalInstance().getSpans(runId);
    const modelSpans = activeSpans.filter((s) => s.kind === "model_call");
    const toolSpans = activeSpans.filter((s) => s.kind === "tool_execution");
    expect(modelSpans).toHaveLength(2);
    expect(toolSpans).toHaveLength(1);

    expect(modelSpans[0]).toMatchObject({
      name: "llm.generate:local/qwen-test",
      trace_id: traceId,
      parent_span_id: instrumenter.rootSpan.span_id,
      run_id: runId,
      status: "OK",
    });
    expect(modelSpans[0].attributes).toMatchObject({
      model: "local/qwen-test",
      provider: "vllm",
      attempt: 0,
      tokens_input: 100,
      tokens_output: 25,
      tokens_cache: 40,
      total_tokens: 125,
    });
    expect(modelSpans[1].attributes).toMatchObject({
      tokens_input: 150,
      tokens_output: 50,
      total_tokens: 200,
    });
    expect(modelSpans[1].attributes).not.toHaveProperty("tokens_cache");

    expect(toolSpans[0]).toMatchObject({
      name: "tool_exec:get_quote",
      trace_id: traceId,
      parent_span_id: instrumenter.rootSpan.span_id,
      run_id: runId,
      status: "OK",
    });
    expect(toolSpans[0].attributes.side_effect).toBe("READ_ONLY");

    instrumenter.complete("completed");
    expect(instrumenter.runManifest.tool_call_count).toBe(1);
    expect(instrumenter.runManifest.retry_count).toBe(0);
    expect(instrumenter.runManifest.total_tokens).toBe(325);
    expect(RunEvidenceStore.getGlobalInstance().has(runId)).toBe(false);
  });

  it("classifies mutating tools and marks tool error results as ERROR without double-instrumenting", async () => {
    const instrumenter = HarnessInstrumenter.startRun({
      project: "sun",
      agentRole: "coder",
      model: "local/qwen-test",
    });
    let turn = 0;
    const ctx = makeAdapterContext({
      provider: {
        async generateText() {
          turn += 1;
          if (turn === 1) {
            return {
              toolCalls: [{ id: "c1", name: "write_note", args: { body: "hi" } }],
              usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 3 },
            };
          }
          return { text: "Handled.", usage: { inputTokens: 12, outputTokens: 4 } };
        },
      },
      runtimeToolExecutor: async () => ({ error: "disk read-only" }),
    });

    await TraceContext.run(
      {
        trace_id: instrumenter.runManifest.trace_id,
        run_id: instrumenter.runManifest.run_id,
        currentSpan: instrumenter.rootSpan,
      },
      () => runCoreLoopForAgent(ctx),
    );

    const spans = RunEvidenceStore.getGlobalInstance().getSpans(instrumenter.runManifest.run_id);
    const toolSpans = spans.filter((s) => s.kind === "tool_execution");
    expect(toolSpans).toHaveLength(1);
    expect(toolSpans[0].status).toBe("ERROR");
    expect(toolSpans[0].status_message).toBe("disk read-only");
    expect(toolSpans[0].attributes.side_effect).toBe("MUTATING");

    const modelSpans = spans.filter((s) => s.kind === "model_call");
    expect(modelSpans[0].attributes).toMatchObject({
      tokens_input: 10,
      tokens_output: 5,
      tokens_cache: 3,
      total_tokens: 15,
    });
    instrumenter.complete("completed");
  });

  it("emits ERROR attempt 0, retry span, and OK attempt 1 on context-overflow clamp retry", async () => {
    const instrumenter = HarnessInstrumenter.startRun({
      project: "vllm-trading-bot",
      agentRole: "analyst",
      model: "local/qwen-test",
    });
    const runId = instrumenter.runManifest.run_id;
    let calls = 0;

    const ctx = makeAdapterContext({
      options: { maxTokens: 4096 },
      provider: {
        async *generateTextStream(): AsyncIterable<StreamChunk> {
          calls += 1;
          if (calls === 1) {
            throw new Error(
              "400 This model's maximum context length is 8192 tokens. However, you requested 10000 tokens (6000 in the messages, 4000 in the completion).",
            );
          }
          yield "Clamped answer.";
          yield { type: "usage", usage: { inputTokens: 6000, outputTokens: 200 } };
        },
      },
    });

    await TraceContext.run(
      {
        trace_id: instrumenter.runManifest.trace_id,
        run_id: runId,
        currentSpan: instrumenter.rootSpan,
      },
      () => runCoreLoopForAgent(ctx),
    );

    const spans = RunEvidenceStore.getGlobalInstance().getSpans(runId);
    const modelSpans = spans.filter((s) => s.kind === "model_call");
    const retrySpans = spans.filter((s) => s.kind === "retry");
    expect(modelSpans).toHaveLength(2);
    expect(modelSpans[0].status).toBe("ERROR");
    expect(modelSpans[0].attributes.attempt).toBe(0);
    expect(modelSpans[1].status).toBe("OK");
    expect(modelSpans[1].attributes.attempt).toBe(1);

    expect(retrySpans).toHaveLength(1);
    expect(retrySpans[0].status).toBe("OK");
    expect(retrySpans[0].attributes.reason).toBe("context_overflow");
    expect(typeof retrySpans[0].attributes.reduced_max_tokens).toBe("number");
    expect(retrySpans[0].attributes.reduced_max_tokens as number).toBeLessThan(4096);

    instrumenter.complete("completed");
    expect(instrumenter.runManifest.retry_count).toBe(1);
    expect(instrumenter.runManifest.total_tokens).toBe(6200);
  });

  it("marks aborted model_call spans as UNSET with cancelled/CLIENT instead of ERROR", async () => {
    const controller = new AbortController();
    const instrumenter = HarnessInstrumenter.startRun({
      project: "sun",
      agentRole: "analyst",
      model: "local/qwen-test",
    });
    const runId = instrumenter.runManifest.run_id;

    const ctx = makeAdapterContext({
      signal: controller.signal,
      provider: {
        async *generateTextStream(_m, _model, opts): AsyncIterable<StreamChunk> {
          yield "partial";
          controller.abort();
          const sig = opts.signal as AbortSignal | undefined;
          if (sig?.aborted) {
            throw Object.assign(new Error("Request aborted"), { name: "AbortError" });
          }
        },
      },
    });

    await expect(
      TraceContext.run(
        {
          trace_id: instrumenter.runManifest.trace_id,
          run_id: runId,
          currentSpan: instrumenter.rootSpan,
        },
        () => runCoreLoopForAgent(ctx),
      ),
    ).rejects.toThrow();

    const modelSpans = TraceExporter.getGlobalInstance()
      .getQueuedSpans()
      .filter((s) => s.run_id === runId && s.kind === "model_call");
    expect(modelSpans).toHaveLength(1);
    expect(modelSpans[0].status).toBe("UNSET");
    expect(modelSpans[0].end_time).toBeDefined();
    expect(modelSpans[0].attributes.cancelled).toBe(true);
    expect(modelSpans[0].attributes.cancel_category).toBe("CLIENT");

    instrumenter.complete("cancelled", "Client disconnected");
    expect(instrumenter.rootSpan.status).toBe("UNSET");
    expect(instrumenter.rootSpan.attributes.cancelled).toBe(true);
    expect(instrumenter.rootSpan.attributes.cancel_category).toBe("CLIENT");
  });

  it("marks model_call span UNSET when stream exits cleanly after client abort", async () => {
    const controller = new AbortController();
    const instrumenter = HarnessInstrumenter.startRun({
      project: "sun",
      agentRole: "analyst",
      model: "local/qwen-test",
    });
    const runId = instrumenter.runManifest.run_id;

    const ctx = makeAdapterContext({
      signal: controller.signal,
      provider: {
        async *generateTextStream(): AsyncIterable<StreamChunk> {
          yield "chunk-1";
          controller.abort();
          yield "chunk-2";
        },
      },
    });

    await expect(
      TraceContext.run(
        {
          trace_id: instrumenter.runManifest.trace_id,
          run_id: runId,
          currentSpan: instrumenter.rootSpan,
        },
        () => runCoreLoopForAgent(ctx),
      ),
    ).rejects.toThrow();

    const modelSpans = TraceExporter.getGlobalInstance()
      .getQueuedSpans()
      .filter((s) => s.run_id === runId && s.kind === "model_call");
    expect(modelSpans).toHaveLength(1);
    expect(modelSpans[0].end_time).toBeDefined();
    expect(modelSpans[0].status).toBe("UNSET");
    expect(modelSpans[0].attributes.cancelled).toBe(true);
    expect(modelSpans[0].attributes.cancel_category).toBe("CLIENT");
    instrumenter.complete("cancelled");
  });
});

describe("DeterministicVerifiers.verifyCompletionClaim tightening & vacuous-pass fixes", () => {
  const readSpan = makeSpanData({
    span_id: "s_read",
    run_id: "r1",
    name: "tool_exec:read_file",
    kind: "tool_execution",
    attributes: { tool_name: "read_file" },
  });
  const modelSpan = makeSpanData({
    span_id: "s_model",
    run_id: "r1",
    name: "llm.generate:local/qwen",
    kind: "model_call",
  });

  it.each([
    "We are building a position in NVDA over the next two weeks.",
    "The AI build continues to drive hyperscaler capex.",
    "Semiconductors are building momentum heading into earnings.",
    "Management highlighted disciplined capital deployment across buybacks.",
    "The fund deployed cash into short-term Treasuries.",
    "Margins should rebuild over H2 as inventory normalizes.",
    "Capital deployment succeeded in lifting return on equity.",
    "Cash was deployed successfully into short-term Treasuries.",
    "Capital was deployed live across short-duration bonds.",
    "Cash was deployed to live cattle futures.",
    "Reserves deployment succeeded in stabilizing yield.",
    "We compiled a report summarizing Q4 guidance.",
  ])("does not falsely trigger on financial/trading prose: %s", (prose) => {
    const res = DeterministicVerifiers.verifyCompletionClaim(prose, []);
    expect(res.passed).toBe(true);
    expect(res.matched_claim).toBe(false);
  });

  it.each([
    ["build succeeded", /build span/],
    ["The build passed with zero warnings.", /build span/],
    ["I built the project cleanly.", /build span/],
    ["Compiled the package and checked exports.", /build span/],
    ["npm run build passed.", /build span/],
    ["Deployment succeeded cleanly.", /deployment execution evidence/],
    ["Deployed the service to the host.", /deployment execution evidence/],
    ["Changes were deployed to production.", /deployment execution evidence/],
    ["The service was deployed successfully.", /deployment execution evidence/],
    ["Deployed successfully to production.", /deployment execution evidence/],
    ["All tests passed.", /test execution evidence/],
  ])("still fails genuine coding claim '%s' without matching tool_execution span", (claim, pattern) => {
    const res = DeterministicVerifiers.verifyCompletionClaim(claim, [readSpan]);
    expect(res.passed).toBe(false);
    expect(res.matched_claim).toBe(true);
    expect(res.reason).toMatch(pattern);
  });

  it("accepts OK model_call for general done ONLY when hasToolsAvailable is false", () => {
    const strictDefault = DeterministicVerifiers.verifyCompletionClaim("Analysis completed.", [modelSpan]);
    expect(strictDefault.passed).toBe(false);
    expect(strictDefault.matched_claim).toBe(true);

    const withTools = DeterministicVerifiers.verifyCompletionClaim("Analysis completed.", [modelSpan], {
      hasToolsAvailable: true,
    });
    expect(withTools.passed).toBe(false);
    expect(withTools.matched_claim).toBe(true);

    const noTools = DeterministicVerifiers.verifyCompletionClaim("Analysis completed.", [modelSpan], {
      hasToolsAvailable: false,
    });
    expect(noTools.passed).toBe(true);
    expect(noTools.matched_claim).toBe(true);
    expect(noTools.evidence_refs).toEqual(["s_model"]);

    // Specific coding claims must STILL fail even when hasToolsAvailable is false
    const specificNoTools = DeterministicVerifiers.verifyCompletionClaim(
      "Build succeeded and all tasks completed.",
      [modelSpan],
      { hasToolsAvailable: false },
    );
    expect(specificNoTools.passed).toBe(false);
    expect(specificNoTools.matched_claim).toBe(true);
  });

  it("rejects self-satisfying verification:completion_claim and vacuous verifier spans", () => {
    const selfSpan = makeSpanData({
      span_id: "s_self",
      run_id: "r1",
      name: "verification:completion_claim",
      kind: "verifier",
      attributes: { passed: true, matched_claim: true },
    });
    const vacuousVerifier = makeSpanData({
      span_id: "s_vac",
      run_id: "r1",
      name: "verification:other",
      kind: "verifier",
      attributes: { passed: true, matched_claim: false },
    });
    const failed = DeterministicVerifiers.verifyCompletionClaim("Tasks completed.", [selfSpan, vacuousVerifier]);
    expect(failed.passed).toBe(false);
    expect(failed.matched_claim).toBe(true);

    const realVerifier = makeSpanData({
      span_id: "s_real_ver",
      run_id: "r1",
      name: "verification:schema_check",
      kind: "verifier",
      attributes: { passed: true, matched_claim: true },
    });
    const passed = DeterministicVerifiers.verifyCompletionClaim("Tasks completed.", [selfSpan, vacuousVerifier, realVerifier]);
    expect(passed.passed).toBe(true);
    expect(passed.matched_claim).toBe(true);
    expect(passed.evidence_refs).toEqual(["s_real_ver"]);
  });
});

describe("Finalizer fallback scoping and verifier span attributes", () => {
  function makeFinalizerContext(runId: string, overrides: Partial<FinalizerContext> = {}): FinalizerContext {
    return {
      providerName: "vllm",
      resolvedModel: "local/qwen",
      messages: [],
      options: { agenticLoopEnabled: true },
      conversationId: null,
      agentConversationId: runId,
      project: "vllm-trading-bot",
      agent: "senior_judge",
      emit: () => {},
      ...overrides,
    };
  }

  it("does not borrow another run's queued spans when RunEvidenceStore is empty for this run", async () => {
    TraceExporter.getGlobalInstance().enqueueSpan(
      makeSpanData({
        span_id: "other_run_tool",
        run_id: "run_other",
        name: "tool_exec:get_quote",
        kind: "tool_execution",
      }),
    );

    const emitted: Array<Record<string, unknown>> = [];
    await finalizeTextGeneration(
      makeFinalizerContext("run_mine", { emit: (ev) => emitted.push(ev) }),
      { text: "All tasks completed.", thinking: "", resolvedEnabledTools: ["get_quote"] },
    );

    const verSpans = TraceExporter.getGlobalInstance()
      .getQueuedSpans()
      .filter((s) => s.name === "verification:completion_claim" && s.run_id === "run_mine");
    expect(verSpans).toHaveLength(1);
    expect(verSpans[0].status).toBe("ERROR");
    expect(verSpans[0].attributes).toMatchObject({
      passed: false,
      project: "vllm-trading-bot",
      agent_role: "senior_judge",
      matched_claim: true,
    });
    expect(emitted.at(-1)?.verification).toMatchObject({ passed: false, evidence_count: 0 });
  });

  it("accepts model_call evidence for zero-tool turns and logs debug when matched_claim is false", async () => {
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    TraceExporter.getGlobalInstance().enqueueSpan(
      makeSpanData({
        span_id: "mine_model",
        run_id: "run_synth",
        name: "llm.generate:local/qwen",
        kind: "model_call",
      }),
    );

    await finalizeTextGeneration(
      makeFinalizerContext("run_synth"),
      { text: "Synthesis completed.", thinking: "", resolvedEnabledTools: [] },
    );

    const synthVer = TraceExporter.getGlobalInstance()
      .getQueuedSpans()
      .find((s) => s.name === "verification:completion_claim" && s.run_id === "run_synth");
    expect(synthVer?.status).toBe("OK");
    expect(synthVer?.attributes).toMatchObject({
      passed: true,
      project: "vllm-trading-bot",
      agent_role: "senior_judge",
      matched_claim: true,
    });

    await finalizeTextGeneration(
      makeFinalizerContext("run_prose", { project: undefined, agent: undefined }),
      { text: "Building momentum with steady capital deployment.", thinking: "" },
    );
    const proseVer = TraceExporter.getGlobalInstance()
      .getQueuedSpans()
      .find((s) => s.name === "verification:completion_claim" && s.run_id === "run_prose");
    expect(proseVer?.status).toBe("OK");
    expect(proseVer?.attributes).toMatchObject({
      project: "unknown",
      agent_role: "unknown",
      matched_claim: false,
    });
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("No completion claim matched"));
  });
});

describe("RunEvidenceStore LRU and BaseAgenticHarness cancellation status", () => {
  it("refreshes insertion order on record() so idle runs are evicted before active ones", () => {
    const store = new RunEvidenceStore({ maxRuns: 2, maxSpansPerRun: 5 });
    store.record(makeSpanData({ span_id: "a1", run_id: "run_active" }));
    store.record(makeSpanData({ span_id: "b1", run_id: "run_idle" }));
    // Touch run_active again so run_idle becomes LRU
    store.record(makeSpanData({ span_id: "a2", run_id: "run_active" }));
    // Adding a third run must evict run_idle, keeping run_active
    store.record(makeSpanData({ span_id: "c1", run_id: "run_new" }));

    expect(store.has("run_active")).toBe(true);
    expect(store.getSpans("run_active").map((s) => s.span_id)).toEqual(["a1", "a2"]);
    expect(store.has("run_idle")).toBe(false);
    expect(store.has("run_new")).toBe(true);
  });

  it("marks BaseAgenticHarness.consumeStream modelSpan UNSET when client signal aborted", async () => {
    const controller = new AbortController();
    const context = {
      options: { maxIterations: 1, maxTokens: 1024 },
      messages: [{ role: "user", content: "hi" }] as ConversationMessage[],
      project: "proj",
      username: "u",
      modelDefinition: null,
      agentConversationId: "run_harness_cancel",
      conversationId: "conv_1",
      provider: {},
      providerName: "vllm",
      resolvedModel: "local/qwen",
      signal: controller.signal,
      emit: () => {},
      runtimeTools: { finalTools: [], resolvedEnabledTools: [] },
      traceId: "trace_hc",
    } as unknown as AgenticContext;
    const state = new AgenticLoopState({ originalMessageCount: 1 });
    const harness = new ReActHarness(context, state, context.runtimeTools!);
    const pass = harness.createPassState({} as never);

    async function* abortingStream(): AsyncGenerator<string> {
      yield "partial";
      controller.abort();
      throw Object.assign(new Error("aborted by client"), { name: "AbortError" });
    }

    await expect(harness.consumeStream(abortingStream(), pass, new Set())).rejects.toThrow("aborted by client");
    const spans = TraceExporter.getGlobalInstance()
      .getQueuedSpans()
      .filter((s) => s.run_id === "run_harness_cancel" && s.kind === "model_call");
    expect(spans).toHaveLength(1);
    expect(spans[0].status).toBe("UNSET");
    expect(spans[0].attributes.cancelled).toBe(true);
    expect(spans[0].attributes.cancel_category).toBe("CLIENT");
  });
});

describe("TraceExporter reliability, backoff, and HTTP metrics endpoints", () => {
  it("requeues on 503/429/network errors with backoff, recovers on 200, and drops non-retryable 4xx with throttled warning", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const exporter = new TraceExporter({
      collectorEndpoint: "http://127.0.0.1:59998/v1/telemetry",
      maxQueueSize: 5,
      batchSize: 5,
      flushIntervalMs: 60_000,
      backoffBaseMs: 50,
      maxBackoffMs: 500,
      warnIntervalMs: 30_000,
    });
    try {
      const s1 = makeSpanData({ span_id: "s1", run_id: "r1" });
      exporter.enqueueSpan(s1);

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response("busy", { status: 503 }))
        .mockResolvedValueOnce(new Response("slow down", { status: 429 }))
        .mockRejectedValueOnce(new Error("ECONNREFUSED"))
        .mockResolvedValueOnce(new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      // First failure (503) -> requeues and enters backoff
      await exporter.flush();
      expect(exporter.getQueueLength().spans).toBe(1);
      expect(exporter.getMetrics()).toMatchObject({
        export_failures: 1,
        requeued_batches: 1,
        consecutive_failures: 1,
        rejected_batches: 0,
      });

      // Immediate flush inside backoff window is skipped
      await exporter.flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Bypass backoff for 429 and network error
      await exporter.flush({ bypassBackoff: true });
      await exporter.flush({ bypassBackoff: true });
      expect(exporter.getMetrics()).toMatchObject({
        export_failures: 3,
        requeued_batches: 3,
        consecutive_failures: 3,
      });
      // Warning was throttled to 1 inside warnIntervalMs
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // 200 resets consecutive_failures and drains queue
      await exporter.flush({ bypassBackoff: true });
      expect(exporter.getQueueLength().spans).toBe(0);
      expect(exporter.getMetrics()).toMatchObject({
        successful_exports: 1,
        consecutive_failures: 0,
      });

      // Non-retryable 400 drops batch without requeue and logs status + body snippet (first 200 chars)
      exporter.clear();
      warnSpy.mockClear();
      const longBody = `invalid-schema:${"x".repeat(300)}`;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(longBody, { status: 400 })));
      exporter.enqueueSpan(makeSpanData({ span_id: "poison", run_id: "r1" }));
      await exporter.flush();
      expect(exporter.getQueueLength().spans).toBe(0);
      expect(exporter.getMetrics()).toMatchObject({
        export_failures: 1,
        rejected_batches: 1,
        requeued_batches: 0,
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logged = String(warnSpy.mock.calls[0][0]);
      expect(logged).toContain("HTTP 400");
      expect(logged).toContain("invalid-schema:");
      expect(logged.length).toBeLessThan(300);
    } finally {
      exporter.stop();
    }
  });

  it("enforces bounded overflow drops on small queues and during requeue", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const exporter = new TraceExporter({
      collectorEndpoint: "http://127.0.0.1:59998/v1/telemetry",
      maxQueueSize: 3,
      batchSize: 2,
      flushIntervalMs: 60_000,
    });
    try {
      // Enqueue 4 into max 3 -> drops at least 1 (fixes Math.floor(3 * 0.1) === 0)
      for (let i = 1; i <= 4; i++) {
        exporter.enqueueSpan(makeSpanData({ span_id: `s${i}`, run_id: "r1" }));
      }
      expect(exporter.getQueueLength().spans).toBe(3);
      expect(exporter.getMetrics().overflow_drops).toBe(1);

      // While flushing 2 spans, 2 more arrive -> on failure, 2 failed + 3 queued = 5 > 3 -> drops 2 oldest
      const deferred = Promise.withResolvers<Response>();
      vi.stubGlobal("fetch", vi.fn(() => deferred.promise));
      const inflight = exporter.flush();
      exporter.enqueueSpan(makeSpanData({ span_id: "s5", run_id: "r1" }));
      exporter.enqueueSpan(makeSpanData({ span_id: "s6", run_id: "r1" }));
      deferred.resolve(new Response("err", { status: 500 }));
      await inflight;

      expect(exporter.getQueueLength().spans).toBe(3);
      expect(exporter.getQueuedSpans().map((s) => s.span_id)).toEqual(["s4", "s5", "s6"]);
      expect(exporter.getMetrics().overflow_drops).toBe(3);
    } finally {
      exporter.stop();
    }
  });

  it("flushAll awaits in-flight flush without spinning and stops early on failure", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const exporter = new TraceExporter({
      collectorEndpoint: "http://127.0.0.1:59998/v1/telemetry",
      batchSize: 1,
      flushIntervalMs: 60_000,
      backoffBaseMs: 5000,
    });
    try {
      exporter.enqueueSpan(makeSpanData({ span_id: "s1", run_id: "r1" }));
      exporter.enqueueSpan(makeSpanData({ span_id: "s2", run_id: "r1" }));

      const first = Promise.withResolvers<Response>();
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(() => first.promise)
        .mockResolvedValueOnce(new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const p1 = exporter.flush();
      const all = exporter.flushAll(1000);
      // Only 1 fetch started while in-flight
      expect(fetchMock).toHaveBeenCalledTimes(1);
      first.resolve(new Response("{}", { status: 200 }));
      await Promise.all([p1, all]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(exporter.getQueueLength().spans).toBe(0);

      // On failure, flushAll does NOT spin until timeout
      exporter.enqueueSpan(makeSpanData({ span_id: "s3", run_id: "r1" }));
      const failFetch = vi.fn(async () => new Response("down", { status: 503 }));
      vi.stubGlobal("fetch", failFetch);
      const started = Date.now();
      await exporter.flushAll(2000);
      expect(Date.now() - started).toBeLessThan(500);
      expect(failFetch).toHaveBeenCalledTimes(1);
      expect(exporter.getQueueLength().spans).toBe(1);

      // clear() resets backoff so next flush fires immediately
      exporter.clear();
      exporter.enqueueSpan(makeSpanData({ span_id: "s4", run_id: "r1" }));
      const okFetch = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", okFetch);
      await exporter.flush();
      expect(okFetch).toHaveBeenCalledTimes(1);
    } finally {
      exporter.stop();
    }
  });

  it("exposes GET /platform/telemetry/exporter and compact summary on GET /health", async () => {
    const exporter = TraceExporter.getGlobalInstance();
    exporter.clear();
    exporter.enqueueSpan(makeSpanData({ span_id: "hx1", run_id: "r_health" }));

    const app = express();
    app.use("/platform", platformRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");
      const res = await fetch(`http://127.0.0.1:${addr.port}/platform/telemetry/exporter`);
      expect(res.status).toBe(200);
      const metrics = (await res.json()) as Record<string, unknown>;
      expect(metrics).toMatchObject({
        queue_depth_spans: 1,
        queue_depth_runs: 0,
        overflow_drops: 0,
        export_failures: 0,
        rejected_batches: 0,
        requeued_batches: 0,
        consecutive_failures: 0,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Also verify /health includes compact telemetry_exporter object
    let handler: ((req: Request, res: Response, next: NextFunction) => Promise<void> | void) | undefined;
    const fakeApp = {
      get: (p: string, fn: typeof handler) => {
        if (p === "/health") handler = fn;
      },
    } as unknown as Express;
    const stubProbe: HealthProbe = {
      check: async () => ({ status: "ok", checks: { mongo: { ok: true, ms: 1 } }, httpStatus: 200 }),
      reset: () => {},
    };
    installHealthRoutes(fakeApp, stubProbe);
    let body: Record<string, unknown> = {};
    const fakeRes = {
      status() {
        return this;
      },
      json(payload: Record<string, unknown>) {
        body = payload;
        return this;
      },
    } as unknown as Response;
    await handler!({} as Request, fakeRes, (err?: unknown) => {
      if (err) throw err;
    });
    expect(body.telemetry_exporter).toEqual({
      queue_depth_spans: 1,
      queue_depth_runs: 0,
      overflow_drops: 0,
      export_failures: 0,
      rejected_batches: 0,
    });
  });
});
