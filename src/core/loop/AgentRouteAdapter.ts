/**
 * AgentRouteAdapter (Option B): bridges `POST /agent` onto `CoreLoop` (`runCoreLoop`)
 * with an instant `LAS_AGENT_LOOP=legacy` rollback switch.
 *
 * Unifies `/v1/runs` and `/agent` onto the same hardened `CoreLoop` engine
 * (`H1–H10`), enforces the `vllm-trading-bot` learning boundary (`B4`), and
 * disables thinking on final synthesis turns (`B25`).
 */
import type { ChatMessage } from "../../types/ProviderTypes.ts";
import type { ChatMessage as AdminChatMessage } from "../../types/admin.ts";
import type { StreamChunk } from "../../types/provider.ts";
import type { ConversationMessage } from "../../services/harnesses/types.ts";
import type { TokenUsage } from "../../types/admin.ts";
import { normalizeRoleAlternation } from "../../services/RoleAlternation.ts";
import { expandMessagesForFunctionCall } from "../../utils/FunctionCallingUtilities.ts";
import {
  sessionStateContextBlock,
  type SessionState,
} from "../../services/SessionState.ts";
import {
  parseContextOverflowError,
  reducedMaxTokensForOverflow,
} from "../../utils/ProviderStreamResilience.ts";
import {
  OUTPUT_TOKEN_CLAMP_FIXED_HEADROOM_TOKENS,
  MINIMUM_CLAMPED_OUTPUT_TOKENS,
} from "../../constants/TokenBudgetDefaults.ts";
import ToolOrchestratorService from "../../services/ToolOrchestratorService.ts";
import { getPricing, TYPES } from "../../config.ts";
import {
  mergeUsage,
  createUsageAccumulator,
  calculateTextCost,
  withTotalInputTokens,
} from "../../utils/CostCalculator.ts";
import {
  SERVER_SENT_EVENT_TYPES,
} from "@rodrigo-barraza/utilities-library/taxonomy";
import { runCoreLoop } from "./CoreLoop.ts";
import { Span } from "../../platform/trace/Span.ts";
import { TraceContext } from "../../platform/trace/TraceContext.ts";
import { TraceExporter } from "../../platform/trace/TraceExporter.ts";
import { HarnessInstrumenter } from "../../platform/trace/HarnessInstrumenter.ts";
import type {
  SideEffectClass,
  SpanStatus,
} from "../../platform/contracts/telemetry.ts";
import {
  buildCoreLoopHooks,
  shouldSkipTradingLearning,
} from "./RunsAdapter.ts";
import type {
  CoreFinalizeReason,
  CoreLoopEvent,
  CoreLoopHooks,
  CoreLoopResult,
  CoreModel,
  CoreModelRequest,
  CoreTool,
  CoreToolContext,
  StopGateDecision,
} from "./types.ts";

export interface AgentRouteAdapterContext {
  project?: string | null;
  username?: string | null;
  agent?: string | null;
  conversationId?: string | null;
  agentConversationId?: string | null;
  runId?: string | null;
  traceId?: string | null;
  workspaceRoot?: string | null;
  skipMemoryExtraction?: boolean;
  skipWorkflowExtraction?: boolean;
  options: {
    maxIterations?: number;
    maxTokens?: number;
    temperature?: number;
    reasoningEffort?: string;
    systemPrompt?: string;
    compactionBudgetTokens?: number;
    harness?: string;
    thoughtStructure?: string;
    planFirst?: boolean;
    [key: string]: unknown;
  };
  messages: ChatMessage[];
  provider: {
    generateTextStream?(
      messages: ChatMessage[],
      model: string,
      options: Record<string, unknown>,
    ): AsyncIterable<StreamChunk>;
    generateText?(
      messages: ChatMessage[],
      model: string,
      options: Record<string, unknown>,
    ): Promise<{
      text?: string;
      thinking?: string;
      toolCalls?: Array<{
        id?: string;
        name: string;
        args?: Record<string, unknown>;
      }>;
      usage?: Record<string, number>;
    }>;
  };
  providerName?: string;
  resolvedModel: string;
  signal: AbortSignal;
  runtimeTools: {
    finalTools: Array<{
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    }>;
  };
  runtimeToolExecutor?(
    call: { id: string; name: string; args: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<unknown>;
  finalizeRequested?: { reason?: string } | null;
  finalizeSignal?: AbortSignal;
  finalPassTimeoutMs?: number;
  timeoutSignalFor?: (toolName: string, ms: number) => AbortSignal;
  canonicalBudget?: { allowFinalPass(): void };
  emit(event: { type: string; [key: string]: unknown }): void;
  sessionState?: SessionState;
  hooks?: CoreLoopHooks;
  getSteeringMessages?: () => Promise<ChatMessage[]> | ChatMessage[];
  getFollowUpMessages?: () => Promise<ChatMessage[]> | ChatMessage[];
  beforeFinish?: (ctx: {
    text: string;
    messages: readonly ChatMessage[];
    toolsCalled: ReadonlySet<string>;
    attempt: number;
  }) => Promise<StopGateDecision> | StopGateDecision;
  maxStopGateRetries?: number;
  /** Optional post-response hook (e.g. MemoryExtractor / WorkflowMemoryService); skipped when B4 applies. */
  afterResponseHook?: (payload: {
    text: string;
    messages: ChatMessage[];
    toolCalls: Array<{
      id: string;
      name: string;
      args: Record<string, unknown>;
      result: string;
    }>;
  }) => Promise<void> | void;
}

/**
 * Rollback switch for `POST /agent`:
 * - Returns `false` when `LAS_AGENT_LOOP=legacy`
 * - Returns `true` when `LAS_AGENT_LOOP=coreloop`
 * - When `options.isTrading` is provided, defaults to `true` for trading (`vllm-trading-bot`)
 *   and `false` for non-trading unless `LAS_AGENT_LOOP=coreloop`
 * - Defaults to `true` for standard single-agent ReAct turns when `options` is omitted
 */
export function shouldUseCoreLoopForAgent(
  env: Record<string, string | undefined> = process.env,
  options?: {
    harness?: string;
    thoughtStructure?: string;
    planFirst?: boolean;
    isTrading?: boolean;
    unattended?: boolean;
  },
): boolean {
  const mode = (env.LAS_AGENT_LOOP || "").trim().toLowerCase();
  if (mode === "legacy") return false;
  if (mode === "coreloop") return true;

  if (options?.planFirst === true) return false;
  if (
    options?.thoughtStructure === "tree_of_thoughts" ||
    options?.thoughtStructure === "graph_of_thoughts"
  ) {
    return false;
  }
  if (options?.harness && options.harness !== "standard") {
    return false;
  }
  if (options && options.isTrading !== undefined) {
    return options.isTrading === true;
  }
  return true;
}

const resolveMaxSteps = (maxIterations: number | undefined): number =>
  maxIterations ? Math.min(100, Math.max(1, maxIterations)) : 25;

const shouldFinalizeOf =
  (context: AgentRouteAdapterContext): (() => CoreFinalizeReason | null) =>
  () =>
    context.finalizeRequested
      ? context.finalizeRequested.reason === "DEADLINE_SOFT"
        ? "DEADLINE_SOFT"
        : "TOKEN_BUDGET"
      : null;

/**
 * Ensures the initial `role: "user"` message (whose SHA-256 digest is pinned by
 * `TradingLearningBoundary`) is never followed by another non-system `role: "user"`
 * message that `normalizeRoleAlternation` would `.join("\n\n")` into it.
 */
export function protectInitialUserBriefFromMerge(
  messages: ConversationMessage[],
): ConversationMessage[] {
  const firstUserIdx = messages.findIndex((m) => m.role === "user");
  if (firstUserIdx === -1) return messages;

  let nextNonSystemIdx = -1;
  for (let i = firstUserIdx + 1; i < messages.length; i++) {
    if (messages[i]?.role !== "system") {
      nextNonSystemIdx = i;
      break;
    }
  }

  if (nextNonSystemIdx !== -1 && messages[nextNonSystemIdx]?.role === "user") {
    return [
      ...messages.slice(0, firstUserIdx + 1),
      { role: "assistant", content: "(continuing)" } as ConversationMessage,
      ...messages.slice(firstUserIdx + 1),
    ];
  }
  return messages;
}

function buildCoreModelNumericOptions(
  options: AgentRouteAdapterContext["options"],
): Record<string, unknown> {
  const numericFields = [
    "temperature",
    "topP",
    "topK",
    "minP",
    "repeatPenalty",
    "seed",
    "presencePenalty",
    "frequencyPenalty",
  ] as const;
  const result: Record<string, unknown> = {};
  for (const key of numericFields) {
    if (typeof options[key] === "number") {
      result[key] = options[key];
    }
  }
  return result;
}

function buildCoreModelBaseOptions(
  options: AgentRouteAdapterContext["options"],
): Record<string, unknown> {
  const baseOptions = buildCoreModelNumericOptions(options);
  if (typeof options.systemPrompt === "string" && options.systemPrompt) {
    baseOptions.systemPrompt = options.systemPrompt;
  }
  if (typeof options.reasoningEffort === "string") {
    baseOptions.reasoningEffort = options.reasoningEffort;
  }
  if (typeof options.thinkingEnabled === "boolean") {
    baseOptions.thinkingEnabled = options.thinkingEnabled;
  }
  if (Array.isArray(options.stopSequences)) {
    baseOptions.stopSequences = options.stopSequences;
  }
  return baseOptions;
}

function prepareExpandedMessagesForCoreModel(
  request: CoreModelRequest,
  context: AgentRouteAdapterContext,
): ChatMessage[] {
  const internalMessages: ConversationMessage[] =
    request.messages as unknown as ConversationMessage[];
  const guardedMessages = protectInitialUserBriefFromMerge(internalMessages);
  const normalized = normalizeRoleAlternation(guardedMessages);
  const expandedMessages = expandMessagesForFunctionCall(
    normalized.messages as unknown as AdminChatMessage[],
    { filterDeleted: false },
  );
  const expanded: ChatMessage[] = expandedMessages as unknown as ChatMessage[];

  if (context.sessionState) {
    if (expanded[expanded.length - 1]?.role === "user") {
      expanded.push({
        role: "assistant",
        content: "(continuing)",
      });
    }
    expanded.push({
      role: "user",
      content: sessionStateContextBlock(context.sessionState),
    });
  }
  return expanded;
}

function* yieldNonStreamingResponseChunks(
  response: Awaited<ReturnType<NonNullable<AgentRouteAdapterContext["provider"]["generateText"]>>>,
  onContentYielded: () => void,
): Generator<StreamChunk> {
  if (response.thinking) {
    onContentYielded();
    yield { type: "thinking", content: response.thinking };
  }
  if (response.text) {
    onContentYielded();
    yield response.text;
  }
  if (Array.isArray(response.toolCalls)) {
    for (const tc of response.toolCalls) {
      onContentYielded();
      yield {
        type: "toolCall",
        id: tc.id ?? null,
        name: tc.name,
        args: tc.args ?? {},
      };
    }
  }
  if (response.usage) {
    yield {
      type: "usage",
      usage: {
        inputTokens: response.usage.inputTokens ?? 0,
        outputTokens: response.usage.outputTokens ?? 0,
      },
    };
  }
}

interface ModelSpanUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  totalTokens: number;
  sawUsage: boolean;
  sawCache: boolean;
}

function recordUsageIntoTotals(
  totals: ModelSpanUsageTotals,
  usage: Record<string, unknown> | undefined,
): void {
  if (!usage) return;
  const fields: Array<["inputTokens" | "outputTokens" | "totalTokens", string]> = [
    ["inputTokens", "inputTokens"],
    ["outputTokens", "outputTokens"],
    ["totalTokens", "totalTokens"],
  ];
  for (const [targetKey, sourceKey] of fields) {
    const val = usage[sourceKey];
    if (typeof val === "number") {
      totals[targetKey] += val;
      totals.sawUsage = true;
    }
  }
  const cacheVal =
    typeof usage.cacheReadInputTokens === "number"
      ? usage.cacheReadInputTokens
      : typeof usage.cacheTokens === "number"
        ? usage.cacheTokens
        : undefined;
  if (cacheVal !== undefined) {
    totals.cacheTokens += cacheVal;
    totals.sawCache = true;
    totals.sawUsage = true;
  }
}

function createCoreModelAttemptSpan(
  context: AgentRouteAdapterContext,
  attempt: number,
) {
  const activeCtx = TraceContext.get();
  const runId =
    activeCtx?.run_id ||
    context.runId ||
    context.agentConversationId ||
    "unassigned_run";
  const parentSpanId =
    activeCtx?.currentSpan?.span_id ?? activeCtx?.current_span_id ?? null;
  const modelSpan = new Span({
    trace_id: activeCtx?.trace_id || context.traceId || undefined,
    parent_span_id: parentSpanId,
    run_id: runId,
    name: `llm.generate:${context.resolvedModel}`,
    kind: "model_call",
    attributes: {
      model: context.resolvedModel,
      provider: context.providerName || "unknown",
      attempt,
    },
  });
  const usageTotals: ModelSpanUsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheTokens: 0,
    totalTokens: 0,
    sawUsage: false,
    sawCache: false,
  };
  let finished = false;
  const finish = (
    status: SpanStatus,
    message?: string,
    extraAttrs?: Record<string, unknown>,
  ): void => {
    if (finished) return;
    finished = true;
    if (usageTotals.sawUsage) {
      modelSpan.setAttributes({
        tokens_input: usageTotals.inputTokens,
        tokens_output: usageTotals.outputTokens,
        total_tokens:
          usageTotals.totalTokens > 0
            ? usageTotals.totalTokens
            : usageTotals.inputTokens + usageTotals.outputTokens,
        ...(usageTotals.sawCache ? { tokens_cache: usageTotals.cacheTokens } : {}),
      });
    }
    if (extraAttrs) {
      modelSpan.setAttributes(extraAttrs);
    }
    modelSpan.end(status, message);
    TraceExporter.getGlobalInstance().enqueueSpan(modelSpan.toJSON());
  };
  return {
    modelSpan,
    traceId: modelSpan.trace_id,
    runId,
    usageTotals,
    finish,
    isFinished: () => finished,
  };
}

function emitOverflowRetrySpan(
  context: AgentRouteAdapterContext,
  traceId: string,
  parentSpanId: string,
  runId: string,
  nextAttempt: number,
  reducedMaxTokens: number,
): void {
  const retrySpan = new Span({
    trace_id: traceId,
    parent_span_id: parentSpanId,
    run_id: runId,
    name: `llm.retry:${context.resolvedModel}`,
    kind: "retry",
    attributes: {
      model: context.resolvedModel,
      provider: context.providerName || "unknown",
      attempt: nextAttempt,
      reason: "context_overflow",
      reduced_max_tokens: reducedMaxTokens,
    },
  });
  retrySpan.end("OK");
  TraceExporter.getGlobalInstance().enqueueSpan(retrySpan.toJSON());
}

function recordStreamChunkUsage(
  totals: ModelSpanUsageTotals,
  chunk: StreamChunk,
): void {
  if (typeof chunk === "object" && chunk !== null && chunk.type === "usage") {
    recordUsageIntoTotals(
      totals,
      chunk.usage as unknown as Record<string, unknown>,
    );
  }
}

function endModelSpanOnExit(
  finish: (status: SpanStatus, message?: string, extraAttrs?: Record<string, unknown>) => void,
  aborted: boolean,
): void {
  if (aborted) {
    finish("UNSET", "Stream cancelled by client", {
      cancelled: true,
      cancel_category: "CLIENT",
    });
  } else {
    finish("OK");
  }
}

function endModelSpanOnAbortOrError(
  finish: (status: SpanStatus, message?: string, extraAttrs?: Record<string, unknown>) => void,
  aborted: boolean,
  message: string,
): void {
  if (aborted) {
    finish("UNSET", message, { cancelled: true, cancel_category: "CLIENT" });
  } else {
    finish("ERROR", message);
  }
}

async function* streamCoreModelWithRetry(
  context: AgentRouteAdapterContext,
  baseOptions: Record<string, unknown>,
  request: CoreModelRequest,
): AsyncGenerator<StreamChunk> {
  if (request.finalPass) context.canonicalBudget?.allowFinalPass();
  const isAborted = () => Boolean(request.signal?.aborted);
  let maxTokens = context.options.maxTokens;
  for (let attempt = 0; ; attempt++) {
    const expanded = prepareExpandedMessagesForCoreModel(request, context);
    const providerCallOptions: Record<string, unknown> = {
      ...baseOptions,
      maxTokens,
      tools: request.tools,
      toolChoice: request.toolChoice,
      ...(request.finalPass ? { thinkingEnabled: false } : {}),
      signal: request.signal,
    };

    const spanHandle = createCoreModelAttemptSpan(context, attempt);
    let yielded = false;
    try {
      if (typeof context.provider.generateTextStream === "function") {
        const stream = context.provider.generateTextStream(
          expanded,
          context.resolvedModel,
          providerCallOptions,
        );
        for await (const chunk of stream) {
          recordStreamChunkUsage(spanHandle.usageTotals, chunk);
          yielded = true;
          yield chunk;
        }
        endModelSpanOnExit(spanHandle.finish, isAborted());
        return;
      }

      if (typeof context.provider.generateText === "function") {
        const response = await context.provider.generateText(
          expanded,
          context.resolvedModel,
          providerCallOptions,
        );
        recordUsageIntoTotals(spanHandle.usageTotals, response.usage);
        yield* yieldNonStreamingResponseChunks(response, () => {
          yielded = true;
        });
        endModelSpanOnExit(spanHandle.finish, isAborted());
        return;
      }

      throw new Error(
        "Provider supports neither generateTextStream nor generateText",
      );
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      endModelSpanOnAbortOrError(spanHandle.finish, isAborted(), errMsg);
      const reduced =
        attempt === 0 && !yielded
          ? resolveOverflowReducedTokens(maxTokens, error)
          : null;
      if (reduced !== null) {
        emitOverflowRetrySpan(
          context,
          spanHandle.traceId,
          spanHandle.modelSpan.span_id,
          spanHandle.runId,
          attempt + 1,
          reduced,
        );
        maxTokens = reduced;
        continue;
      }
      throw error;
    } finally {
      if (!spanHandle.isFinished()) {
        endModelSpanOnExit(spanHandle.finish, isAborted());
      }
    }
  }
}

function resolveOverflowReducedTokens(
  maxTokens: number | undefined,
  error: unknown,
): number | null {
  const overflow = parseContextOverflowError(error);
  if (!overflow) return null;
  return reducedMaxTokensForOverflow(
    maxTokens,
    overflow,
    MINIMUM_CLAMPED_OUTPUT_TOKENS,
    OUTPUT_TOKEN_CLAMP_FIXED_HEADROOM_TOKENS,
  );
}

const coreModelForAgent = (context: AgentRouteAdapterContext): CoreModel => {
  const baseOptions = buildCoreModelBaseOptions(context.options);
  return (request: CoreModelRequest): AsyncIterable<StreamChunk> =>
    streamCoreModelWithRetry(context, baseOptions, request);
};

const classifyCoreToolSideEffect = (toolName: string): SideEffectClass =>
  /write|replace|create|save|delete|remove|drop|deploy|kill/i.test(toolName)
    ? "MUTATING"
    : "READ_ONLY";

const toCoreToolsForAgent = (
  context: AgentRouteAdapterContext,
): CoreTool[] =>
  context.runtimeTools.finalTools.map((schema) => ({
    name: schema.name,
    description: schema.description,
    parameters: schema.parameters,
    execute: async (
      args: Record<string, unknown>,
      toolContext: CoreToolContext,
    ) =>
      // None of the runtimeToolExecutor implementations in this repo wrap with
      // HarnessInstrumenter.traceToolExecution, so instrumenting here avoids
      // double-instrumentation while covering both profile-admitted and direct calls.
      HarnessInstrumenter.traceToolExecution(
        schema.name,
        args,
        undefined,
        classifyCoreToolSideEffect(schema.name),
        async () => {
          if (typeof context.runtimeToolExecutor === "function") {
            return context.runtimeToolExecutor(
              { id: toolContext.toolCallId, name: schema.name, args },
              toolContext.signal,
            );
          }
          return ToolOrchestratorService.executeTool(schema.name, args, {
            project: context.project || "default",
            username: context.username || "anonymous",
            agent: context.agent || null,
            agentConversationId: context.agentConversationId || "",
            conversationId: context.conversationId || undefined,
            traceId: context.traceId || null,
            signal: toolContext.signal,
            workspaceRoot: context.workspaceRoot || undefined,
          });
        },
      ),
  }));

export type AgentRouteCoreLoopInput = AgentRouteAdapterContext;
export interface AgentRouteCoreLoopOutput {
  messages: ChatMessage[];
  result: CoreLoopResult;
  learningSkipped: boolean;
  toolCalls: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
    result: string;
  }>;
  /** Cumulative token usage across all model calls (L1). */
  usage: Required<Omit<TokenUsage, "totalTokens">> & { requests: number };
}

export async function runCoreLoopForAgent(
  context: AgentRouteAdapterContext,
): Promise<AgentRouteCoreLoopOutput> {
  const mergedHooks = buildCoreLoopHooks(
    context.messages,
    context.runtimeTools.finalTools,
    context.options.compactionBudgetTokens,
    context.hooks,
  );

  const executedToolCalls: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
    result: string;
  }> = [];

  // Cumulative token usage across all model calls in this run (L1).
  const usageAccumulator = createUsageAccumulator();
  let modelCalls = 0;

  const forwardAgentEvent = (event: CoreLoopEvent): void => {
    if (event.type === "model.start") {
      modelCalls += 1;
    } else if (event.type === "text.delta") {
      context.emit({ type: "chunk", content: event.text });
    } else if (event.type === "usage") {
      mergeUsage(usageAccumulator, event.usage);
      const usage = { ...usageAccumulator, requests: modelCalls };
      const pricing = getPricing(TYPES.TEXT, TYPES.TEXT)[
        context.resolvedModel
      ];
      const estimatedCost = calculateTextCost(usage, pricing);
      context.emit({
        type: SERVER_SENT_EVENT_TYPES.USAGE_UPDATE,
        usage: withTotalInputTokens(usage),
        estimatedCost,
      });
    } else if (event.type === "thinking.delta") {
      context.emit({ type: "thinking", content: event.text });
    } else if (event.type === "tool.start") {
      context.emit({
        type: "tool_execution",
        tool: {
          id: event.call.id,
          name: event.call.name,
          args: event.call.args,
        },
        status: "calling",
      });
    } else if (event.type === "tool.end") {
      executedToolCalls.push({
        id: event.call.id,
        name: event.call.name,
        args: event.call.args,
        result: event.result.content,
      });
      context.emit({
        type: "tool_execution",
        tool: {
          id: event.call.id,
          name: event.call.name,
          args: event.call.args,
          result: event.result.content,
          durationMs: event.result.durationMs,
        },
        status: event.result.isError ? "error" : "done",
      });
    } else if (event.type === "warning") {
      context.emit({
        type: "status",
        code: event.code,
        message: event.message,
      });
    } else if (event.type === "finalize") {
      context.emit({
        type: "status",
        code: "FINALIZE",
        reason: event.reason,
        message: "Answering with the information gathered so far.",
      });
    }
  };

  const generator = runCoreLoop({
    model: coreModelForAgent(context),
    tools: toCoreToolsForAgent(context),
    messages: context.messages,
    signal: context.signal,
    // Trading's signed tool context marks the run: ToolRunner then enforces the
    // per-run scrape_url limit and the stop-after-timeout/2-failures budget.
    tradingRun: context.project === "vllm-trading-bot",
    finalizeSignal: context.finalizeSignal,
    finalPassTimeoutMs: context.finalPassTimeoutMs,
    timeoutSignalFor: context.timeoutSignalFor,
    hooks: mergedHooks,
    getSteeringMessages: context.getSteeringMessages,
    getFollowUpMessages: context.getFollowUpMessages,
    beforeFinish: context.beforeFinish,
    maxStopGateRetries: context.maxStopGateRetries,
    maxSteps: resolveMaxSteps(context.options.maxIterations),
    shouldFinalize: shouldFinalizeOf(context),
  });

  for (;;) {
    const next = await generator.next();
    if (next.done === true) {
      const result: CoreLoopResult = next.value;
      if (result.status === "completed") {
        const learningSkipped = shouldSkipTradingLearning(context);
        if (!learningSkipped && typeof context.afterResponseHook === "function") {
          await context.afterResponseHook({
            text: result.text,
            messages: result.messages,
            toolCalls: executedToolCalls,
          });
        }
        return {
          messages: result.messages,
          result,
          learningSkipped,
          toolCalls: executedToolCalls,
          usage: { ...usageAccumulator, requests: modelCalls },
        };
      }
      if (result.status === "cancelled") {
        context.signal.throwIfAborted();
        throw Object.assign(new Error("Agent run cancelled"), {
          code: "RUN_CANCELLED",
        });
      }
      throw Object.assign(
        new Error(result.error?.message ?? "Agent run failed"),
        {
          code: result.error?.code ?? "PROVIDER_ERROR",
        },
      );
    }
    forwardAgentEvent(next.value);
  }
}

/**
 * Dispatcher helper for `POST /agent` that routes to `coreLoopRunner` by default
 * and falls back to `legacyRunner` when `LAS_AGENT_LOOP=legacy` (or when specialized
 * non-standard harness modes are requested).
 */
export async function dispatchAgentRouteWithRollback<T>(
  options: {
    env?: Record<string, string | undefined>;
    agentOptions?: {
      harness?: string;
      thoughtStructure?: string;
      planFirst?: boolean;
    };
    runCoreLoopPath: () => Promise<T>;
    runLegacyPath: () => Promise<T>;
  },
): Promise<{ pathUsed: "coreloop" | "legacy"; value: T }> {
  if (shouldUseCoreLoopForAgent(options.env ?? process.env, options.agentOptions)) {
    const value = await options.runCoreLoopPath();
    return { pathUsed: "coreloop", value };
  }
  const value = await options.runLegacyPath();
  return { pathUsed: "legacy", value };
}
