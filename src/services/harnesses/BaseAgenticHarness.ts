import { expandMessagesForFunctionCall } from "../../utils/FunctionCallingUtilities.ts";
import { roundMilliseconds } from "@rodrigo-barraza/utilities-library";
import {
  mergeUsage,
  createUsageAccumulator,
  calculateTextCost,
  estimateTokens,
  getTotalInputTokens,
  withTotalInputTokens,
} from "../../utils/CostCalculator.ts";
import { calculateTokensPerSec } from "../../utils/math.ts";
import { getPricing, TYPES } from "../../config.ts";
import { stripToolCallMarkup } from "../../utils/StreamChunkDispatcher.ts";
import ContextWindowManager from "../../utils/ContextWindowManager.ts";
import ContextBudgetTracker from "./ContextBudgetTracker.ts";
import type { ProviderInputBaseline } from "../compact/ContextBudgets.ts";
import {
  parseContextOverflowError,
  reducedMaxTokensForOverflow,
  streamWithRetries,
  withIdleTimeout,
} from "../../utils/ProviderStreamResilience.ts";
import { STREAM_IDLE_TIMEOUT_MILLISECONDS } from "../../constants/StreamResilience.ts";
import {
  DEFAULT_MAX_INPUT_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  OUTPUT_TOKEN_CLAMP_FIXED_HEADROOM_TOKENS,
  MINIMUM_CLAMPED_OUTPUT_TOKENS,
  MINIMUM_VIABLE_OUTPUT_TOKENS,
} from "../../constants/TokenBudgetDefaults.ts";
import ConversationGenerationTracker from "../ConversationGenerationTracker.ts";
import RequestLogger from "../RequestLogger.ts";
import FileService from "../FileService.ts";
import MongoWrapper from "../../wrappers/MongoWrapper.ts";
import { MONGO_DB_NAME } from "../../../config.ts";
import { COLLECTIONS, FILE_CATEGORIES } from "../../constants.ts";
import {
  finalizeTextGeneration,
  type FinalizerContext,
} from "./lifecycle/Finalizer.ts";
import logger from "../../utils/logger.ts";
import { errorMessage } from "@rodrigo-barraza/utilities-library";
import {
  SERVER_SENT_EVENT_TYPES,
  STATUS_MESSAGES,
  TOOL_NAMES,
  CORE_AGENTIC_TOOLS as CORE_AGENTIC_TOOLS_LIST,
  CORE_ORCHESTRATOR_TOOLS as CORE_ORCHESTRATOR_TOOLS_LIST,
} from "@rodrigo-barraza/utilities-library/taxonomy";
import { Span } from "../../platform/trace/Span.ts";
import { sessionStateContextBlock, sessionStateHash } from "../SessionState.ts";
import { TraceExporter } from "../../platform/trace/TraceExporter.ts";
import { TraceContext } from "../../platform/trace/TraceContext.ts";
import crypto from "node:crypto";

import ToolContext from "../ToolContext.ts";


import WebhookEventBus from "../WebhookEventBus.ts";
import ToolOrchestratorService from "../ToolOrchestratorService.ts";
import AgenticToolResolver from "../AgenticToolResolver.ts";
import { ToolDocFormatter } from "../system-prompt/ToolDocFormatter.ts";
import { getToolPolicyAddendum } from "../personas/utils.ts";
import PromptLocaleService from "../PromptLocaleService.ts";
import { normalizeRoleAlternation } from "../RoleAlternation.ts";
import { syncTurnTranscript, collectTurnMessages } from "./lifecycle/TurnTranscript.ts";
import type AgenticLoopState from "../AgenticLoopState.ts";
import type AgentHooks from "../AgentHooks.ts";
import type { ChatMessage, TokenUsage } from "../../types/admin.ts";
import type { MessagePayload, ToolCallPayload } from "../conversation/types.ts";
import type {
  AgenticContext,
  AgenticOptions,
  ResolvedTools,
  PassState,
  ChunkAction,
  ConversationMessage,
  StreamChunk,
  ToolCall,
} from "./types.ts";

/**
 * Snapshot of an orchestrator sub-agent for persistence.
 * Captures the essential identifiers and metadata for each spawned sub-agent.
 */
interface SubAgentSnapshot {
  agentId: string;
  [key: string]: unknown;
}

/**
 * BaseAgenticHarness — abstract base class that defines the contract
 * for agentic loop execution strategies ("harnesses").
 *
 * Subclasses implement `run()` with their specific control flow
 * (standard tool loop, ReAct, plan-then-execute, etc.) while
 * inheriting shared infrastructure:
 *
 *   - Stream chunk routing (`processStreamChunk`)
 *   - Stream consumption (`consumeStream` — full pass with chunk routing)
 *   - Progress emission (`emitGenerationProgress`, `maybeEmitProgress`)
 *   - Iteration logging (`logIteration`)
 *   - Context window enforcement (`enforceContextWindow`)
 *   - LLM stream creation (`createProviderStream`)
 *   - Finalization (`finalize` — cost, persistence, done event)
 */
export default class BaseAgenticHarness {
  /** Harness identifier — subclasses MUST override. */
  static id = "base";
  static label = "Base (abstract)";
  static description = "Abstract base harness — do not use directly.";

  protected context: AgenticContext;
  protected state: AgenticLoopState;
  protected tools: ResolvedTools;
  protected trackerConversationId: string;
  protected _activeModelSpan: Span | null = null;
  /** Per-stream pass abort controllers (stall watchdog aborts the provider request). */
  private passAborts = new WeakMap<object, AbortController>();
  /** Lazily created context budget tracker (calibrated output clamp). */
  private budgetTracker: ContextBudgetTracker | null = null;
  /** chars/4 estimate of the messages for the most recent clamp (calibration input). */
  private lastEstimatedMessageTokens = 0;
  /** Latest provider-reported input, paired with the chars/4 messages it carried. */
  private providerInputBaseline: ProviderInputBaseline | null = null;

  constructor(
    context: AgenticContext,
    state: AgenticLoopState,
    tools: ResolvedTools,
  ) {
    // Runtime (/v1/runs) callers may omit requestId; iteration log rows are
    // keyed `${requestId}-${iteration}` on a unique index, so "undefined-1"
    // collided across runs and the rows were dropped.
    if (!context.requestId) context.requestId = crypto.randomUUID();
    this.context = context;
    this.state = state;
    this.tools = tools;
    this.trackerConversationId = (context.parentAgentConversationId ||
      context.agentConversationId ||
      "") as string;
  }

  /** Execute the agentic loop. Subclasses MUST override. */
  async run(): Promise<{ messages: ConversationMessage[] }> {
    throw new Error(
      `${this.constructor.name}.run() is abstract — subclasses must override.`,
    );
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  DYNAMIC TOOL SET MUTATION
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  private static readonly CORE_AGENTIC_SET = new Set<string>(
    CORE_AGENTIC_TOOLS_LIST,
  );
  private static readonly CORE_ORCHESTRATOR_SET = new Set<string>(
    CORE_ORCHESTRATOR_TOOLS_LIST,
  );

  private static readonly toolDocFormatter = new ToolDocFormatter();

  /** Static + MCP tool schemas with MCP bookkeeping fields stripped. */
  static buildDynamicCatalog(): Array<{ name: string; [key: string]: unknown }> {
    return [
      ...ToolOrchestratorService.getToolSchemas(),
      ...ToolOrchestratorService.getMCPToolSchemas().map((mcpTool) => {
        const { _mcpServer, _mcpOriginalName, ...schema } =
          mcpTool as unknown as Record<string, unknown>;
        return schema as { name: string; [key: string]: unknown };
      }),
    ] as Array<{ name: string; [key: string]: unknown }>;
  }

  /** Select the tools active for a dynamically-resolved tool set. */
  static filterToolsForSet<T extends { name: string }>(
    catalog: T[],
    dynamicEnabledSet: ReadonlySet<string>,
    isSubAgent: boolean,
    hasNativeThinking: boolean,
  ): T[] {
    return catalog.filter((tool) => {
      if (hasNativeThinking && tool.name === TOOL_NAMES.THINK) return false;
      return (
        dynamicEnabledSet.has(tool.name) ||
        tool.name.startsWith("mcp__") ||
        BaseAgenticHarness.CORE_AGENTIC_SET.has(tool.name) ||
        (!isSubAgent && BaseAgenticHarness.CORE_ORCHESTRATOR_SET.has(tool.name))
      );
    });
  }

  /** Non-core tools present now but absent from the previous set. */
  static computeNewlyAddedTools<T extends { name: string }>(
    filteredTools: T[],
    previousToolNames: ReadonlySet<string>,
  ): T[] {
    return filteredTools.filter(
      (tool) =>
        !previousToolNames.has(tool.name) &&
        !BaseAgenticHarness.CORE_AGENTIC_SET.has(tool.name) &&
        !BaseAgenticHarness.CORE_ORCHESTRATOR_SET.has(tool.name),
    );
  }

  /** Push a `<tool-update>` documentation system message for new tools. */
  static injectToolDocsAddendum(
    currentMessages: ConversationMessage[],
    newToolNames: string[],
    activeLocale: string,
  ): void {
    const addendumDocumentation =
      BaseAgenticHarness.toolDocFormatter.buildToolDescriptions(
        newToolNames,
        undefined,
        undefined,
        newToolNames,
        undefined,
        undefined,
        activeLocale,
      );
    if (!addendumDocumentation) return;

    const toolNamesList = newToolNames.join(", ");
    const policyAddendum = getToolPolicyAddendum(newToolNames, activeLocale);
    const headerText = PromptLocaleService.get(
      activeLocale,
      "harness.toolSetUpdated.header",
      { count: String(newToolNames.length), toolNames: toolNamesList },
    );
    const availableText = PromptLocaleService.get(
      activeLocale,
      "harness.toolSetUpdated.availableDocumentation",
    );
    const guidelinesHeader = PromptLocaleService.get(
      activeLocale,
      "harness.toolSetUpdated.usageGuidelines",
    );

    currentMessages.push({
      role: "system",
      content:
        `<tool-update>\n` +
        `${headerText}\n\n` +
        `${availableText}\n\n` +
        addendumDocumentation +
        (policyAddendum
          ? `\n\n${guidelinesHeader}\n\n${policyAddendum}`
          : "") +
        `\n</tool-update>`,
    });

    logger.info(
      `[BaseAgenticHarness] Injected documentation addendum for ${newToolNames.length} newly activated tools: [${toolNamesList}]` +
        (policyAddendum ? ` (with policy guidance)` : ""),
    );
  }

  /**
   * Check ToolContext for a dirty flag set by enable_tools / disable_tools.
   * If set, re-filter `this.tools` from the full schema catalog using the
   * dynamic enabled set stored in ToolContext.
   *
   * When tools are added, injects a documentation addendum into
   * currentMessages so the model receives human-readable descriptions
   * and parameter docs for dynamically activated tools (the initial
   * system prompt is only assembled on iteration 1 and never rebuilt).
   *
   * Returns true if the tool set was mutated.
   */
  checkAndApplyToolSetChanges(
    currentMessages?: ConversationMessage[],
  ): boolean {
    const conversationId = this.context.agentConversationId;
    const toolContextStore = ToolContext.getStore(conversationId);
    if (!toolContextStore.get("toolSetDirty")) return false;

    toolContextStore.delete("toolSetDirty");

    const dynamicEnabledArray = toolContextStore.get("dynamicEnabledTools") as
      | string[]
      | null;
    if (!Array.isArray(dynamicEnabledArray)) return false;

    const dynamicEnabledSet = new Set(dynamicEnabledArray);

    const previousToolNames = new Set(
      (this.tools.finalTools as Array<{ name: string }>).map(
        (tool) => tool.name,
      ),
    );

    const isSubAgent = !!this.context.parentAgentConversationId;

    // When the model has native thinking, the think tool is redundant —
    // re-apply the same exclusion that AgenticToolResolver.resolve() does
    // during initial resolution, so dynamic tool set mutations don't
    // accidentally re-introduce it.
    const hasNativeThinking = AgenticToolResolver.detectNativeThinking(
      this.context.modelDefinition || undefined,
      this.context.providerName,
      this.context.resolvedModel,
      this.context.options?.thinkingEnabled as boolean | undefined,
    );

    const filteredTools = BaseAgenticHarness.filterToolsForSet(
      BaseAgenticHarness.buildDynamicCatalog(),
      dynamicEnabledSet,
      isSubAgent,
      hasNativeThinking,
    ) as unknown as ResolvedTools["finalTools"];

    this.tools = {
      finalTools: filteredTools,
      resolvedEnabledTools: dynamicEnabledArray,
    };

    this.context.emit({
      type: SERVER_SENT_EVENT_TYPES.STATUS,
      message: STATUS_MESSAGES.TOOL_SET_CHANGED,
      enabledCount: filteredTools.length,
      dynamicTools: dynamicEnabledArray,
    });

    const newlyAddedToolSchemas = BaseAgenticHarness.computeNewlyAddedTools(
      filteredTools as unknown as Array<{ name: string }>,
      previousToolNames,
    );

    if (currentMessages && newlyAddedToolSchemas.length > 0) {
      const activeLocale =
        (this.context.options?.locale as string | undefined) ||
        PromptLocaleService.getDefaultLocale();
      BaseAgenticHarness.injectToolDocsAddendum(
        currentMessages,
        newlyAddedToolSchemas.map((tool) => tool.name),
        activeLocale,
      );
    }

    logger.info(
      `[BaseAgenticHarness] Tool set mutated: ${filteredTools.length} tools active (${dynamicEnabledArray.length} dynamic)`,
    );

    return true;
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  SHARED INFRASTRUCTURE — used by all harness subclasses
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  // ── Progress emission ────────────────────────────────────

  /** Emit a generation_progress status event with current session stats. */
  emitGenerationProgress(): void {
    const { emit } = this.context;
    const state = this.state;
    const stats = ConversationGenerationTracker.getConversationStats(
      this.trackerConversationId,
    );
    if (stats.activeRequests > 0 || stats.totalOutputTokens > 0) {
      state.hwmOutputTokens = Math.max(
        state.hwmOutputTokens,
        stats.totalOutputTokens,
      );
      state.hwmInputTokens = Math.max(
        state.hwmInputTokens,
        stats.totalInputTokens,
      );
      state.hwmTotalTokens = Math.max(state.hwmTotalTokens, stats.totalTokens);
      state.hwmOutputCharacters = Math.max(
        state.hwmOutputCharacters,
        state.overallOutputCharacters,
      );
      emit({
        type: SERVER_SENT_EVENT_TYPES.STATUS,
        message: STATUS_MESSAGES.GENERATION_PROGRESS,
        tokPerSec: stats.tokPerSec,
        activeRequests: stats.activeRequests,
        outputTokens: state.hwmOutputTokens,
        inputTokens: state.hwmInputTokens,
        totalTokens: state.hwmTotalTokens,
        outputCharacters: state.hwmOutputCharacters,
        avgTtft: stats.avgTtft,
      });
    }
    state.lastProgressEmitTime = performance.now();
    state.chunksSinceLastProgress = 0;
  }

  /** Check if it's time to emit a progress event. */
  maybeEmitProgress(): void {
    const state = this.state;
    state.chunksSinceLastProgress++;
    const timeSinceLast = performance.now() - state.lastProgressEmitTime;
    if (
      state.chunksSinceLastProgress >= state.PROGRESS_CHUNK_INTERVAL ||
      timeSinceLast >= state.PROGRESS_TIME_INTERVAL_MS
    ) {
      this.emitGenerationProgress();
    }
  }

  /**
   * Emit a usage_update SSE event with the cumulative usage snapshot
   * and the server-computed estimatedCost (using CostCalculator).
   *
   * This is the authoritative intermediate cost during streaming —
   * the client should prefer this over any local recalculation.
   */
  emitUsageUpdate(): void {
    const { emit } = this.context;
    const state = this.state;
    const usage = { ...state.overallUsage, requests: state.iterations };
    const pricing = getPricing(TYPES.TEXT, TYPES.TEXT)[
      this.context.resolvedModel
    ];
    const estimatedCost = calculateTextCost(usage, pricing);

    emit({
      type: SERVER_SENT_EVENT_TYPES.USAGE_UPDATE,
      usage: withTotalInputTokens(usage),
      estimatedCost,
    });
  }

  // ── Context window enforcement ───────────────────────────

  /** Enforce token budget on messages before sending to provider. */
  enforceContextWindow(
    messages: ConversationMessage[],
    toolCount: number,
  ): ConversationMessage[] {
    const { modelDefinition, options = {}, emit } = this.context;
    const preEnforceCount = messages.length;
    // Record the turn's messages by their verbatim originals BEFORE any
    // layer shrinks the view (ported from prism-service TurnTranscript) —
    // recency protection now reaches into the current turn, and the
    // persistence slice would lose what the shrink replaced.
    syncTurnTranscript(this.context, this.state, messages);
    // The fixed overhead (system prompt + tool schemas) the request carries
    // besides the messages, and the latest reported input — so the truncation
    // budget is measured in the same units as the compaction trigger
    // (ContextBudgets) instead of messages-only chars/4.
    const tracker = this.ensureBudgetTracker();
    const { systemPromptTokens, toolSchemaTokens } =
      ContextBudgetTracker.estimateFixedOverhead(
        (options.systemPrompt as string | undefined) || "",
        this.tools.finalTools,
      );
    const contextResult = ContextWindowManager.enforce(
      messages as ChatMessage[],
      {
        maxInputTokens: modelDefinition?.maxInputTokens || DEFAULT_MAX_INPUT_TOKENS,
        maxOutputTokens: options.maxTokens || DEFAULT_MAX_OUTPUT_TOKENS,
        toolCount,
        locale: options?.locale as string | undefined,
        fixedOverheadTokens: systemPromptTokens + toolSchemaTokens,
        providerInputBaseline: this.providerInputBaseline,
        calibrationRatio: tracker?.getCalibrationRatio() ?? null,
      },
    );
    if (contextResult.truncated) {
      emit({
        type: SERVER_SENT_EVENT_TYPES.STATUS,
        message: STATUS_MESSAGES.CONTEXT_TRUNCATED,
        strategy: contextResult.strategy,
        estimatedTokens: contextResult.estimatedTokens,
      });
      // Recalculate originalMessageCount so finalize() slices correctly
      // against the post-truncation array, not the pre-truncation one.
      // Without this, the slice index points to the wrong position and
      // captures synthetic [CONTEXT NOTE] markers for DB persistence.
      const droppedCount = preEnforceCount - contextResult.messages.length;
      if (droppedCount > 0) {
        this.state.originalMessageCount = Math.max(
          0,
          this.state.originalMessageCount - droppedCount,
        );
      }
      return contextResult.messages as unknown as ConversationMessage[];
    }
    return messages;
  }

  // ── Provider stream creation ──────────────────────────────

  /**
   * Estimate total input tokens for an array of messages.
   * Uses the same ~4 chars/token heuristic as ContextWindowManager.
   */
  private estimateInputTokens(messages: ConversationMessage[]): number {
    let totalTokens = 0;
    for (const message of messages) {
      const content =
        typeof message.content === "string"
          ? message.content
          : message.content
            ? JSON.stringify(message.content)
            : "";
      totalTokens += estimateTokens(content);
      if ((message as ChatMessage).thinking) {
        totalTokens += estimateTokens((message as ChatMessage).thinking as string);
      }
      const toolCalls =
        (message as ChatMessage).toolCalls || (message as ChatMessage).tool_calls;
      if (toolCalls) {
        totalTokens += estimateTokens(JSON.stringify(toolCalls));
      }
      if ((message as ChatMessage).images && Array.isArray((message as ChatMessage).images)) {
        totalTokens += ((message as ChatMessage).images as unknown[]).length * 1000;
      }
    }
    return totalTokens;
  }

  /**
   * The model's context window: the static catalog entry when it has one,
   * else the length discovered from the serving endpoint
   * (`options._loadedContextLength`, written by the provider's
   * `discoverContextWindow`). Null when neither is known — the clamp and
   * exhaustion guard stay inert, as on cloud models without a catalog entry.
   */
  private resolveContextWindow(): number | null {
    return (
      this.context.modelDefinition?.maxInputTokens ||
      (this.context.options?._loadedContextLength as number | undefined) ||
      null
    );
  }

  /**
   * Lazily create or update the ContextBudgetTracker.
   *
   * The context window isn't always available at construction time:
   *   - Cloud providers: known statically from modelDefinition
   *   - Self-hosted cached (vLLM 2nd+ req): cached discovery
   *   - Self-hosted cold (vLLM 1st req): discovered mid-turn by the provider
   */
  private ensureBudgetTracker(): ContextBudgetTracker | null {
    const contextWindow = this.resolveContextWindow();
    if (!contextWindow) return null;

    if (!this.budgetTracker) {
      this.budgetTracker = new ContextBudgetTracker(
        this.context.emit,
        contextWindow,
      );
    } else {
      this.budgetTracker.updateContextWindow(contextWindow);
    }
    return this.budgetTracker;
  }

  /**
   * Dynamically clamp maxTokens so that input + output never exceeds
   * the model's context window. This is the industry-standard approach
   * (used by OpenAI SDKs, Cursor, Claude Code) to prevent 400 errors
   * from context overflow on models with finite context windows.
   *
   * Accounts for the FULL provider input budget (ported from
   * prism-service): the conversation messages, the system prompt
   * (passed as a first-class parameter, NOT in messages) and the
   * serialized tool schemas — all calibrated against the previous
   * call's real reported input.
   *
   * Returns the clamped maxTokens value. If no clamping is needed,
   * returns the original value unchanged.
   */
  private clampOutputTokens(
    messages: ConversationMessage[],
    requestedMaxTokens: number | undefined,
  ): number | undefined {
    const contextWindow = this.resolveContextWindow();
    if (!contextWindow || !requestedMaxTokens) return requestedMaxTokens;

    const tracker = this.ensureBudgetTracker();

    // 1. Conversation messages (raw heuristic, before calibration)
    const estimatedMessageTokens = this.estimateInputTokens(messages);
    this.lastEstimatedMessageTokens = estimatedMessageTokens;

    // 2. System prompt (sent as systemInstruction, invisible to messages)
    const systemPromptText =
      (this.context.options?.systemPrompt as string | undefined) || "";

    // 3. Tool schemas (serialized function definitions in the payload)
    const toolSchemas = this.tools.finalTools;

    if (tracker) {
      const { clampedMaxTokens, adjustedInput } =
        tracker.computeAndEmitEstimate(
          estimatedMessageTokens,
          systemPromptText,
          toolSchemas,
          requestedMaxTokens,
        );

      if (clampedMaxTokens !== requestedMaxTokens) {
        logger.warn(
          `[OutputTokenClamp] CLAMPING maxTokens ${requestedMaxTokens} → ${clampedMaxTokens}. ` +
            `Without clamp: ${adjustedInput + requestedMaxTokens} > ${contextWindow}.`,
        );
      }

      return clampedMaxTokens;
    }

    // Unreachable: ensureBudgetTracker always returns a tracker when
    // contextWindow is non-null (checked at method entry). This return
    // satisfies TypeScript's control flow analysis.
    return requestedMaxTokens;
  }

  /**
   * Create an LLM text stream from the provider.
   * Handles liveAPI fallback, message expansion, and dynamic output
   * token clamping to prevent context window overflow.
   *
   * Returns `null` when the pre-flight context exhaustion guard (ported
   * from prism-service) determines that context pressure has clamped the
   * output budget below MINIMUM_VIABLE_OUTPUT_TOKENS — sending such a
   * request would only produce a mid-tool-call truncation. A
   * `context_exhausted` status event is emitted before returning null.
   */
  private _emitContextExhaustedAndSpan(clampedMaxTokens: number): null {
    const { providerName, resolvedModel, modelDefinition } = this.context;
    const contextWindow = modelDefinition?.maxInputTokens || 0;
    logger.warn(
      `[ContextExhaustionGuard] Output budget ${clampedMaxTokens} < ${MINIMUM_VIABLE_OUTPUT_TOKENS} threshold — context window (${contextWindow}) exhausted. Skipping provider call instead of sending a doomed request.`,
    );
    this.context.emit({
      type: SERVER_SENT_EVENT_TYPES.STATUS,
      message: "context_exhausted",
      availableOutputTokens: clampedMaxTokens,
      contextWindow,
    });
    const activeCtx = TraceContext.get();
    const exhaustedSpan = new Span({
      trace_id:
        activeCtx?.trace_id ||
        (this.context as any).rootSpan?.trace_id ||
        this.context.traceId ||
        crypto.randomUUID().replaceAll("-", "").slice(0, 32),
      parent_span_id: activeCtx?.current_span_id || (this.context as any).rootSpan?.span_id || null,
      run_id: activeCtx?.run_id || (this.context as any).runId || this.context.agentConversationId || "run_gen",
      name: `llm.generate:${resolvedModel}`,
      kind: "model_call",
      attributes: {
        model: resolvedModel,
        provider: providerName,
        error: "context_exhausted",
      },
    });
    exhaustedSpan.end("ERROR", "context_exhausted");
    TraceExporter.getGlobalInstance().enqueueSpan(exhaustedSpan.toJSON());
    return null;
  }

  private _startModelCallSpan(passOptions: AgenticOptions, sessionState: unknown): void {
    const { providerName, resolvedModel } = this.context;
    const activeCtx = TraceContext.get();
    const parentSpan = (this.context as any).rootSpan;
    const modelSpan = new Span({
      trace_id:
        activeCtx?.trace_id ||
        parentSpan?.trace_id ||
        this.context.traceId ||
        crypto.randomUUID().replaceAll("-", "").slice(0, 32),
      parent_span_id: activeCtx?.current_span_id || parentSpan?.span_id || null,
      run_id: activeCtx?.run_id || (this.context as any).runId || this.context.agentConversationId || "run_gen",
      name: `llm.generate:${resolvedModel}`,
      kind: "model_call",
      attributes: {
        model: resolvedModel,
        provider: providerName,
        ...(sessionState ? { session_state_hash: sessionStateHash(sessionState as any) } : {}),
        ...(typeof passOptions.reasoningEffort === "string" && {
          reasoning_effort: passOptions.reasoningEffort,
        }),
      },
    });
    this._activeModelSpan = modelSpan;
  }

  async createProviderStream(
    messages: ConversationMessage[],
    passOptions: AgenticOptions,
  ): Promise<AsyncIterable<unknown> | null> {
    const { provider, providerName, resolvedModel, modelDefinition, signal } = this.context;

    if (provider.discoverContextWindow) {
      await provider.discoverContextWindow(resolvedModel, this.context.options);
    }

    if (this.context.runtimeToolExecutor) {
      const perCallCap = this.context.options.maxTokens;
      const limit =
        (this.context.canonicalBudget as { limit?: number } | undefined)?.limit ?? perCallCap ?? 0;
      const effectiveCap = passOptions.maxTokens ?? perCallCap;
      const consumed = this.state.overallUsage.inputTokens + this.state.overallUsage.outputTokens;
      const remaining = limit - consumed;
      if (effectiveCap === 0 || remaining <= 0) {
        throw Object.assign(new Error("Canonical token budget exhausted"), { code: "TOKEN_BUDGET_EXHAUSTED" });
      }
      passOptions = { ...passOptions, maxTokens: Math.min(effectiveCap ?? remaining, remaining) };
    }

    const clampedMaxTokens = this.clampOutputTokens(messages, passOptions.maxTokens);
    if (
      passOptions.maxTokens &&
      clampedMaxTokens !== undefined &&
      clampedMaxTokens !== passOptions.maxTokens &&
      clampedMaxTokens < MINIMUM_VIABLE_OUTPUT_TOKENS
    ) {
      return this._emitContextExhaustedAndSpan(clampedMaxTokens);
    }

    const clampedPassOptions =
      clampedMaxTokens !== passOptions.maxTokens ? { ...passOptions, maxTokens: clampedMaxTokens } : passOptions;

    const normalizedMessages = normalizeRoleAlternation(messages);
    const expandedMessages = expandMessagesForFunctionCall(normalizedMessages.messages as ChatMessage[], {
      filterDeleted: false,
    });

    const sessionState = this.context.sessionState;
    if (sessionState) {
      expandedMessages.push({
        role: "user",
        content: sessionStateContextBlock(sessionState),
      });
    }

    this._startModelCallSpan(passOptions, sessionState);

    const passAbort = new AbortController();
    const providerOptions = {
      ...clampedPassOptions,
      signal: signal ? AbortSignal.any([signal, passAbort.signal]) : passAbort.signal,
    };

    const createStream = () =>
      modelDefinition?.liveAPI && provider.generateTextStreamLive
        ? provider.generateTextStreamLive(expandedMessages, resolvedModel, providerOptions)
        : provider.generateTextStream(expandedMessages, resolvedModel, providerOptions);

    const recoverFromContextOverflow = (error: unknown): boolean => {
      const overflow = parseContextOverflowError(error);
      if (!overflow) return false;
      const reducedMaxTokens = reducedMaxTokensForOverflow(
        providerOptions.maxTokens,
        overflow,
        MINIMUM_CLAMPED_OUTPUT_TOKENS,
        OUTPUT_TOKEN_CLAMP_FIXED_HEADROOM_TOKENS,
      );
      if (reducedMaxTokens === null) return false;
      logger.warn(
        `[ContextOverflowRecovery] ${providerName} rejected the request (window=${overflow.contextWindow}, reported input≥${overflow.inputTokens ?? "?"}). Retrying with maxTokens ${providerOptions.maxTokens} → ${reducedMaxTokens}.`,
      );
      providerOptions.maxTokens = reducedMaxTokens;
      return true;
    };

    const stream = streamWithRetries(createStream, {
      signal,
      label: providerName,
      tryRecoverFromError: recoverFromContextOverflow,
    });
    this.passAborts.set(stream, passAbort);
    return stream;
  }

  // ── Stream consumption ────────────────────────────────────

  /**
   * Resolve the span for this model call, clearing the pending one.
   */
  private _resolveModelSpan(): Span {
    const activeCtx = TraceContext.get();
    const parentSpan = (this.context as any).rootSpan;
    const modelSpan = this._activeModelSpan || new Span({
      trace_id: activeCtx?.trace_id || parentSpan?.trace_id || this.context.traceId || crypto.randomUUID().replaceAll("-", "").slice(0, 32),
      parent_span_id: activeCtx?.current_span_id || parentSpan?.span_id || null,
      run_id: activeCtx?.run_id || (this.context as any).runId || this.context.agentConversationId || "run_gen",
      name: `llm.generate:${this.context.resolvedModel}`,
      kind: "model_call",
      attributes: {
        model: this.context.resolvedModel,
        provider: this.context.providerName,
      },
    });
    this._activeModelSpan = null;
    return modelSpan;
  }

  /** Attach token usage to the model span when the pass reported it. */
  private _recordModelSpanUsage(modelSpan: Span, pass: PassState): void {
    if (pass.usageReported) {
      modelSpan.setAttributes({
        tokens_input: pass.usage.inputTokens,
        tokens_output: pass.usage.outputTokens,
        tokens_cache: pass.usage.cacheReadInputTokens,
        total_tokens: (pass.usage.totalTokens ?? ((pass.usage.inputTokens || 0) + (pass.usage.outputTokens || 0))),
      });
    }
  }

  /**
   * Consume an LLM stream, routing each chunk through `processStreamChunk`.
   * Handles abort signals and stream teardown.
   *
   * Accepts `null` (from the context exhaustion guard in
   * `createProviderStream`) as a no-op — the pass ends with empty output
   * and each harness's empty-output/exhaustion handling takes over.
   */
  public async consumeStream(
    stream: AsyncIterable<unknown> | null,
    pass: PassState,
    allowedToolNames: Set<string>,
  ): Promise<void> {
    if (stream === null) return;
    const modelSpan = this._resolveModelSpan();

    // Stall watchdog (ported from prism-service): a provider that produces
    // no chunk for STREAM_IDLE_TIMEOUT_MILLISECONDS aborts the pass instead
    // of hanging the turn until the housekeeping sweep.
    const passAbort = this.passAborts.get(stream as object) ?? null;
    const watchedStream = withIdleTimeout(
      stream,
      STREAM_IDLE_TIMEOUT_MILLISECONDS,
      this.context.providerName,
      () => passAbort?.abort(),
    );

    try {
      for await (const chunk of watchedStream) {
        const result = await this.processStreamChunk(
          chunk,
          pass,
          allowedToolNames,
        );
        if (result.action === "break") {
          const returnable = watchedStream as AsyncGenerator<unknown>;
          if (typeof returnable.return === "function")
            returnable.return(undefined);
          break;
        }
      }
      this._recordModelSpanUsage(modelSpan, pass);
      modelSpan.end("OK");
      TraceExporter.getGlobalInstance().enqueueSpan(modelSpan.toJSON());
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (this.context.signal?.aborted) {
        modelSpan.setAttributes({
          cancelled: true,
          cancel_category: "CLIENT",
        });
        modelSpan.end("UNSET", errMsg);
      } else {
        modelSpan.end("ERROR", errMsg);
      }
      TraceExporter.getGlobalInstance().enqueueSpan(modelSpan.toJSON());
      throw err;
    }
  }

  // ── Session tracking helpers ──────────────────────────────

  /** Register a request with ConversationGenerationTracker. */
  registerTrackerRequest(passRequestId: string): void {
    const {
      providerName,
      resolvedModel,
      parentAgentConversationId,
      agentConversationId,
    } = this.context;
    const resolvedParent = parentAgentConversationId;
    const resolvedAgent = agentConversationId;
    ConversationGenerationTracker.register(this.trackerConversationId, passRequestId, {
      provider: providerName,
      model: resolvedModel,
      source: resolvedParent ? "sub-agent" : "orchestrator",
      subAgentId: resolvedParent ? (resolvedAgent as string) : null,
    });
  }

  // ── Stream chunk processing ───────────────────────────────

  /**
   * Process a single stream chunk — routes to the appropriate handler.
   * Returns an action descriptor for the caller:
   *   `continue` — chunk was consumed, keep iterating
   *   `toolCall` — a tool call was detected
   *   `skip`     — chunk was filtered/dropped
   *   `break`    — abort signal received
   */
  private _handleUsageStreamChunk(streamChunk: StreamChunk, pass: PassState): ChunkAction {
    const state = this.state;
    const usageChunk = streamChunk.usage as TokenUsage | undefined;
    pass.usageReported = usageChunk !== undefined && Object.values(usageChunk).some((value) => typeof value === "number");
    mergeUsage(state.overallUsage, usageChunk);
    mergeUsage(pass.usage, usageChunk);
    if (usageChunk) {
      const realInput = getTotalInputTokens(usageChunk);
      if (realInput > 0) {
        this.providerInputBaseline = {
          inputTokens: realInput,
          messageTokens: this.lastEstimatedMessageTokens,
        };
        this.budgetTracker?.recordRealUsage(usageChunk, this.lastEstimatedMessageTokens);
      }
    }
    const rawUsage = streamChunk.usage as Record<string, number> | undefined;
    if (pass.requestId) {
      const reportedInput = usageChunk?.inputTokens || rawUsage?.promptTokens || 0;
      const reportedOutput = usageChunk?.outputTokens || 0;
      const trackerUpdate: Record<string, number> = {};
      if (reportedInput > 0) trackerUpdate.inputTokens = reportedInput;
      if (reportedOutput > 0) trackerUpdate.outputTokens = reportedOutput;
      if (usageChunk?.tokensPerSec != null && usageChunk.tokensPerSec > 0) {
        trackerUpdate.providerTokPerSec = usageChunk.tokensPerSec;
      }
      if (Object.keys(trackerUpdate).length > 0) {
        ConversationGenerationTracker.update(pass.requestId, trackerUpdate);
      }
    }
    return { action: "continue" };
  }

  private _handleThinkingStreamChunk(streamChunk: StreamChunk, pass: PassState): ChunkAction {
    const state = this.state;
    const { emit } = this.context;
    const content = streamChunk.content || "";
    this._recordFirstToken(pass);
    this._recordTiming(pass);
    state.streamedThinking += content;
    pass.streamedThinking += content;
    if (state.displayThinkingFragments.length === 0 || state.lastDisplaySegType !== "thinking") {
      logger.debug(
        `[Harness:Thinking] NEW thinking segment on iteration ${state.iterations}, fragments=${state.displayThinkingFragments.length}, lastSegType=${state.lastDisplaySegType}, contentLen=${content.length}ch`,
      );
    }
    if (state.lastDisplaySegType !== "thinking") {
      state.displaySegments.push({
        type: SERVER_SENT_EVENT_TYPES.THINKING,
        fragmentIndex: state.displayThinkingFragments.length,
      });
      state.displayThinkingFragments.push("");
      state.lastDisplaySegType = "thinking";
    }
    state.displayThinkingFragments[state.displayThinkingFragments.length - 1] += content;
    state.overallOutputCharacters += content.length;
    if (pass.requestId) {
      ConversationGenerationTracker.recordChunkTiming(pass.requestId, content.length);
    }
    emit({
      type: SERVER_SENT_EVENT_TYPES.THINKING,
      content,
      outputCharacters: state.overallOutputCharacters,
    });
    this.maybeEmitProgress();
    return { action: "continue" };
  }

  private _emitWebhookToolCallStarted(
    toolName: string,
    toolCallId: string,
    toolArgs: Record<string, unknown>,
  ): void {
    WebhookEventBus.emit("request.tool_call.started", {
      requestId: this.context.requestId || null,
      toolName,
      toolEmoji: ToolOrchestratorService.getToolEmoji(toolName),
      toolCallId,
      toolArgs,
      agent: this.context.agent || null,
      conversationId: this.context.conversationId || null,
      agentConversationId: this.context.agentConversationId || null,
      project: this.context.project,
      username: this.context.username,
      provider: this.context.providerName,
      model: this.context.resolvedModel,
      iteration: this.state.iterations,
    });
  }

  private _updateCompletedNativeToolCall(
    streamChunk: StreamChunk,
    toolName: string,
    toolCallId: string,
  ): void {
    const existing = this.state.streamedToolCalls.find((toolCall) =>
      streamChunk.id ? toolCall.id === streamChunk.id : toolCall.name === streamChunk.name,
    );
    if (existing) {
      existing.result = streamChunk.result;
      existing.status = streamChunk.status;
      if (streamChunk.args && Object.keys(streamChunk.args).length > 0) {
        existing.args = streamChunk.args;
      }
    }
    WebhookEventBus.emit("request.tool_call.completed", {
      requestId: this.context.requestId || null,
      toolName,
      toolEmoji: ToolOrchestratorService.getToolEmoji(toolName),
      toolCallId,
      toolResult: streamChunk.result || null,
      durationMs: null,
      status: streamChunk.status,
      agent: this.context.agent || null,
      conversationId: this.context.conversationId || null,
      agentConversationId: this.context.agentConversationId || null,
      project: this.context.project,
      username: this.context.username,
      provider: this.context.providerName,
      model: this.context.resolvedModel,
    });
  }

  private _handleNativeToolCallChunk(streamChunk: StreamChunk): ChunkAction {
    const state = this.state;
    const { emit } = this.context;
    const toolName = streamChunk.name || "";
    const toolCallId = streamChunk.id || `ntc-${state.streamedToolCalls.length}`;
    const toolArgs = streamChunk.args || {};

    if (streamChunk.status === "calling") {
      state.streamedToolCalls.push({
        id: toolCallId,
        name: toolName,
        args: toolArgs,
      });
      this._trackToolDisplaySegment(toolCallId);
      this._emitWebhookToolCallStarted(toolName, toolCallId, toolArgs);
    } else if (streamChunk.status === "done" || streamChunk.status === "error") {
      this._updateCompletedNativeToolCall(streamChunk, toolName, toolCallId);
    }
    emit({
      type: SERVER_SENT_EVENT_TYPES.TOOL_CALL,
      id: streamChunk.id || null,
      name: streamChunk.name,
      args: toolArgs,
      result: streamChunk.result || undefined,
      status: streamChunk.status || "calling",
    });
    return { action: "continue" };
  }

  private _checkAndAutoloadToolPermission(
    toolName: string,
    allowedToolNames: Set<string>,
  ): boolean {
    if (allowedToolNames.has(toolName)) return false;
    if (this.tools.finalTools.some((t) => t.name === toolName)) {
      logger.info(`[AgenticLoop] Auto-loading registered tool "${toolName}" called directly by LLM`);
      this.state.loadedTools.add(toolName);
      allowedToolNames.add(toolName);
      return false;
    }
    logger.warn(
      `[AgenticLoop] Unauthorized tool call "${toolName}" — not in schema: [${[...allowedToolNames].join(", ")}]`,
    );
    return true;
  }

  private _buildToolCallObjectFromChunk(
    streamChunk: StreamChunk,
    standardToolCallId: string,
    toolName: string,
    isUnauthorized: boolean,
  ): ToolCall {
    const rawArgs = typeof streamChunk.rawArgs === "string" ? streamChunk.rawArgs : undefined;
    return {
      id: standardToolCallId,
      responsesItemId: streamChunk.responsesItemId || undefined,
      name: toolName,
      args: streamChunk.args || {},
      thoughtSignature: streamChunk.thoughtSignature || undefined,
      reasoningItem: streamChunk.reasoningItem || undefined,
      ...(streamChunk.argsParseError === true && {
        _argsParseError: true,
        _rawArgs: rawArgs,
      }),
      isUnauthorized,
    };
  }

  private _handleToolCallStreamChunk(
    streamChunk: StreamChunk,
    pass: PassState,
    allowedToolNames: Set<string>,
  ): ChunkAction {
    if (streamChunk.name) {
      const resolvedName = this._resolveToolName(streamChunk.name);
      if (resolvedName && resolvedName !== streamChunk.name) {
        logger.info(`[AgenticLoop] Resolved raw tool call "${streamChunk.name}" to canonical "${resolvedName}"`);
        streamChunk.name = resolvedName;
      }
    }
    this._recordFirstToken(pass);
    this._recordTiming(pass);
    const toolArgs = streamChunk.args || {};
    if (pass.requestId) {
      ConversationGenerationTracker.recordChunkTiming(
        pass.requestId,
        JSON.stringify(toolArgs).length,
      );
    }
    this.maybeEmitProgress();

    if (streamChunk.native) {
      return this._handleNativeToolCallChunk(streamChunk);
    }

    const toolName = streamChunk.name || "";
    const isUnauthorized = this._checkAndAutoloadToolPermission(toolName, allowedToolNames);
    const standardToolCallId = streamChunk.id || `toolCall-${this.state.streamedToolCalls.length}`;
    const toolCall = this._buildToolCallObjectFromChunk(
      streamChunk,
      standardToolCallId,
      toolName,
      isUnauthorized,
    );
    pass.pendingToolCalls.push(toolCall);
    this.state.streamedToolCalls.push({ ...toolCall });
    this._trackToolDisplaySegment(standardToolCallId);
    this.context.emit({
      type: SERVER_SENT_EVENT_TYPES.TOOL_EXECUTION,
      tool: { name: toolName, args: toolArgs, id: standardToolCallId },
      status: "calling",
    });
    this._emitWebhookToolCallStarted(toolName, standardToolCallId, toolArgs);
    return { action: "toolCall", toolCall };
  }

  private _handlePassthroughStreamChunk(streamChunk: StreamChunk): ChunkAction | null {
    const { emit } = this.context;
    const state = this.state;
    if (streamChunk?.type === "executableCode") {
      emit({ type: "executableCode", code: streamChunk.code, language: streamChunk.language });
      return { action: "continue" };
    }
    if (streamChunk?.type === "codeExecutionResult") {
      emit({ type: "codeExecutionResult", output: streamChunk.output, outcome: streamChunk.outcome });
      return { action: "continue" };
    }
    if (streamChunk?.type === "webSearchResult") {
      emit({ type: "webSearchResult", results: streamChunk.results });
      return { action: "continue" };
    }
    if (streamChunk?.type === "audio") {
      emit({ type: SERVER_SENT_EVENT_TYPES.AUDIO, data: streamChunk.data, mimeType: streamChunk.mimeType });
      if (streamChunk.data) state.streamedAudioChunks.push(streamChunk.data);
      if (streamChunk.mimeType) {
        const rateMatch = streamChunk.mimeType.match(/rate=(\d+)/);
        if (rateMatch) state.audioSampleRate = parseInt(rateMatch[1], 10);
      }
      return { action: "continue" };
    }
    if (streamChunk?.type === "status") {
      const { type: _type, ...statusRest } = streamChunk;
      emit({ type: SERVER_SENT_EVENT_TYPES.STATUS, ...statusRest });
      return { action: "continue" };
    }
    return null;
  }

  private _handleTextStreamChunk(chunk: unknown, pass: PassState): ChunkAction {
    const state = this.state;
    const { emit } = this.context;
    this._recordFirstToken(pass);
    this._recordTiming(pass);
    const rawChunkString = typeof chunk === "string" ? chunk : "";
    state.overallOutputCharacters += rawChunkString.length;
    pass.outputCharacters += rawChunkString.length;
    pass.streamedText += rawChunkString;
    const cleanedPassText = stripToolCallMarkup(pass.streamedText);
    const chunkString = cleanedPassText.slice((pass.finalStreamedText || "").length);
    pass.finalStreamedText = cleanedPassText;
    state.finalStreamedText = cleanedPassText;
    if (state.planModeActive) state.planModeText += chunkString;
    if (state.lastDisplaySegType !== "text") {
      state.displaySegments.push({
        type: SERVER_SENT_EVENT_TYPES.TEXT,
        fragmentIndex: state.displayTextFragments.length,
      });
      state.displayTextFragments.push("");
      state.lastDisplaySegType = "text";
    }
    state.displayTextFragments[state.displayTextFragments.length - 1] += chunkString;
    if (pass.requestId) {
      ConversationGenerationTracker.recordChunkTiming(pass.requestId, rawChunkString.length);
    }
    if (chunkString) {
      emit({
        type: SERVER_SENT_EVENT_TYPES.CHUNK,
        content: chunkString,
        outputCharacters: state.overallOutputCharacters,
      });
    }
    this.maybeEmitProgress();
    return { action: "continue" };
  }

  /** Handle a toolCallStart chunk: record timing and announce the tool. */
  private _handleToolCallStartChunk(
    streamChunk: StreamChunk,
    pass: PassState,
  ): ChunkAction {
    const { emit } = this.context;
    this._recordFirstToken(pass);
    this._recordTiming(pass);
    emit({
      type: SERVER_SENT_EVENT_TYPES.TOOL_EXECUTION,
      tool: { name: streamChunk.name || "", args: {}, id: streamChunk.id || "" },
      status: "streaming",
    });
    this.maybeEmitProgress();
    return { action: "continue" };
  }

  /** Handle a toolCallDelta chunk: record timing and character progress. */
  private _handleToolCallDeltaChunk(
    streamChunk: StreamChunk,
    pass: PassState,
  ): ChunkAction {
    const state = this.state;
    this._recordFirstToken(pass);
    this._recordTiming(pass);
    state.overallOutputCharacters += streamChunk.characters as number;
    if (pass.requestId) {
      ConversationGenerationTracker.recordChunkTiming(pass.requestId, streamChunk.characters as number);
    }
    this.maybeEmitProgress();
    return { action: "continue" };
  }

  /** Handle rateLimits/stopReason/thinking_signature chunks; null otherwise. */
  private _handleSimpleStreamChunk(
    streamChunk: StreamChunk,
    pass: PassState,
  ): ChunkAction | null {
    const state = this.state;
    if (streamChunk?.type === "rateLimits") {
      state.lastRateLimits = streamChunk.rateLimits || null;
      return { action: "continue" };
    }
    if (streamChunk?.type === "stopReason") {
      pass.stopReason = (streamChunk.stopReason as string) || undefined;
      return { action: "continue" };
    }
    if (streamChunk?.type === "thinking_signature") {
      pass.thinkingSignature = streamChunk.signature || "";
      return { action: "continue" };
    }
    return null;
  }

  processStreamChunk(
    chunk: unknown,
    pass: PassState,
    allowedToolNames: Set<string>,
  ): ChunkAction | Promise<ChunkAction> {
    const { signal } = this.context;
    const streamChunk = chunk as StreamChunk;

    if (signal?.aborted) return { action: "break" };
    if (streamChunk?.type === "usage") return this._handleUsageStreamChunk(streamChunk, pass);

    const simpleChunkAction = this._handleSimpleStreamChunk(streamChunk, pass);
    if (simpleChunkAction) return simpleChunkAction;

    if (streamChunk?.type === "thinking") return this._handleThinkingStreamChunk(streamChunk, pass);
    if (streamChunk?.type === "toolCallStart") {
      return this._handleToolCallStartChunk(streamChunk, pass);
    }
    if (streamChunk?.type === "toolCallDelta") {
      return this._handleToolCallDeltaChunk(streamChunk, pass);
    }
    if (streamChunk?.type === "toolCall") {
      return this._handleToolCallStreamChunk(streamChunk, pass, allowedToolNames);
    }
    if (streamChunk?.type === "image") return this._handleImageChunk(streamChunk, pass);

    const passthrough = this._handlePassthroughStreamChunk(streamChunk);
    if (passthrough) return passthrough;

    return this._handleTextStreamChunk(chunk, pass);
  }

  private _extractPassSamplingParams(opts: Record<string, unknown> | undefined) {
    return {
      temperature: (opts?.temperature as number) ?? null,
      maxTokens: (opts?.maxTokens as number) ?? null,
      topP: (opts?.topP as number) ?? null,
      topK: (opts?.topK as number) ?? null,
      frequencyPenalty: (opts?.frequencyPenalty as number) ?? null,
      presencePenalty: (opts?.presencePenalty as number) ?? null,
      stopSequences: (opts?.stopSequences as string[]) ?? null,
    };
  }

  private _extractPassTokenUsageMetrics(usage: PassState["usage"]) {
    return {
      inputTokens: Number(usage.inputTokens) || 0,
      outputTokens: Number(usage.outputTokens) || 0,
      cacheReadInputTokens: Number(usage.cacheReadInputTokens) || 0,
      cacheCreationInputTokens: Number(usage.cacheCreationInputTokens) || 0,
      reasoningOutputTokens: Number(usage.reasoningOutputTokens) || 0,
    };
  }

  private _buildIterationFullLogPayload(
    pass: PassState,
    currentMessages: ConversationMessage[],
    passEstimatedCost: number | null,
    passTokensPerSec: number | null,
    passGenerationSec: number | null,
    passTotalSec: number,
  ): import("../RequestLogger.ts").LogParams {
    const {
      resolvedModel,
      providerName,
      project,
      username,
      agent,
      conversationId,
      agentConversationId,
      parentAgentConversationId,
      traceId,
    } = this.context;
    const state = this.state;
    const uniqueToolNames = [...new Set(pass.pendingToolCalls.map((toolCall) => toolCall.name))];
    const opts = pass.options as Record<string, unknown> | undefined;

    return {
      requestId: `${this.context.requestId}-${state.iterations}`,
      endpoint: "/agent",
      operation: "agent:iteration",
      project,
      username,
      clientIp: this.context.clientIp,
      agent: agent || null,
      provider: providerName,
      model: resolvedModel,
      conversationId,
      agentConversationId,
      parentAgentConversationId: parentAgentConversationId || null,
      traceId: traceId || null,
      toolsUsed: pass.pendingToolCalls.length > 0,
      toolDisplayNames: uniqueToolNames,
      toolApiNames: uniqueToolNames,
      success: true,
      ...this._extractPassTokenUsageMetrics(pass.usage),
      estimatedCost: passEstimatedCost,
      tokensPerSec: passTokensPerSec,
      ...this._extractPassSamplingParams(opts),
      messageCount: currentMessages?.length ?? 0,
      inputCharacters: this._sumInputCharacters(currentMessages),
      outputCharacters: pass.outputCharacters,
      timeToGeneration: pass.firstTokenTime ? roundMilliseconds((pass.firstTokenTime - pass.start) / 1000) : null,
      generationTime: passGenerationSec !== null ? roundMilliseconds(passGenerationSec) : null,
      totalTime: roundMilliseconds(passTotalSec),
      requestPayload: {
        messages: (currentMessages || []).map((message) => ({
          role: (message as Record<string, unknown>).role,
          content: (message as Record<string, unknown>).content,
        })),
        agenticIteration: state.iterations,
      },
      responsePayload: this._buildIterationResponsePayload(pass),
    };
  }

  private _sumInputCharacters(currentMessages: ConversationMessage[] | undefined): number {
    if (!currentMessages) return 0;
    return currentMessages.reduce(
      (sum, message) => sum + (typeof message.content === "string" ? message.content.length : 0),
      0,
    );
  }

  private _buildIterationResponsePayload(pass: PassState) {
    return {
      text: pass.streamedText || null,
      thinking: pass.streamedThinking || null,
      ...(pass.streamedImages.length > 0 ? { images: pass.streamedImages } : {}),
      toolCalls:
        pass.pendingToolCalls.length > 0
          ? pass.pendingToolCalls.map((toolCall) => ({
              name: toolCall.name,
              id: toolCall.id,
              args: toolCall.args,
            }))
          : null,
      usage: pass.usage,
    };
  }

  /** Log a single iteration to the request log. */
  logIteration(pass: PassState, currentMessages: ConversationMessage[]): void {
    const {
      resolvedModel,
      providerName,
      project,
      username,
      agent,
      conversationId,
      agentConversationId,
      parentAgentConversationId,
      traceId,
    } = this.context;
    const state = this.state;
    const pricing = getPricing(TYPES.TEXT, TYPES.TEXT)[resolvedModel];

    const passTotalSec = (performance.now() - pass.start) / 1000;
    const passGenerationSec =
      pass.firstTokenTime && pass.generationEnd ? (pass.generationEnd - pass.firstTokenTime) / 1000 : null;
    const passTokensPerSec = calculateTokensPerSec(pass.usage.outputTokens, passGenerationSec);
    const passEstimatedCost = calculateTextCost(pass.usage, pricing);

    const legacyPayload = {
      requestId: `${this.context.requestId}-${state.iterations}`,
      endpoint: "/agent",
      operation: "agent:iteration",
      project,
      username,
      clientIp: this.context.clientIp,
      agent: agent || null,
      provider: providerName,
      model: resolvedModel,
      conversationId,
      agentConversationId,
      parentAgentConversationId: parentAgentConversationId || null,
      traceId: traceId || null,
      success: true,
      usage: pass.usage,
      estimatedCost: passEstimatedCost,
      tokensPerSec: passTokensPerSec,
      timeToGenerationSec: pass.firstTokenTime ? (pass.firstTokenTime - pass.start) / 1000 : null,
      generationSec: passGenerationSec,
      totalSec: passTotalSec,
      options: pass.options,
      messages: currentMessages as MessagePayload[],
      text: pass.streamedText,
      thinking: pass.streamedThinking,
      images: pass.streamedImages,
      toolCalls: pass.pendingToolCalls as ToolCallPayload[],
      outputCharacters: pass.outputCharacters,
      agenticIteration: state.iterations,
    };

    const fullPayload = this._buildIterationFullLogPayload(
      pass,
      currentMessages,
      passEstimatedCost,
      passTokensPerSec,
      passGenerationSec,
      passTotalSec,
    );

    pass.pendingRequestDocumentIdPromise
      .then((pendingRequestDocumentId) => {
        if (pendingRequestDocumentId) {
          RequestLogger.completePending(pendingRequestDocumentId, fullPayload).catch((error: unknown) =>
            logger.error(`[AgenticLoopService] Failed to complete pending request: ${errorMessage(error)}`),
          );
        } else {
          RequestLogger.logChatGeneration(legacyPayload).catch((error: unknown) =>
            logger.error(`[AgenticLoopService] Failed to log intermediate request: ${errorMessage(error)}`),
          );
        }
      })
      .catch((error: unknown) => {
        logger.error(`[BaseAgenticHarness] Error resolving pendingRequestDocumentIdPromise: ${errorMessage(error)}`);
        RequestLogger.logChatGeneration(legacyPayload).catch((loggingError: unknown) =>
          logger.error(
            `[AgenticLoopService] Failed to log intermediate request on fallback: ${errorMessage(loggingError)}`,
          ),
        );
      });
  }

  // ── Per-iteration pass state factory ──────────────────────

  /** Create a fresh per-iteration pass state object. */
  createPassState(passOptions: AgenticOptions): PassState {
    const {
      resolvedModel,
      providerName,
      project,
      username,
      agent,
      conversationId,
      agentConversationId,
      parentAgentConversationId,
      traceId,
      requestId,
    } = this.context;

    const pendingPromise = RequestLogger.insertPending({
      requestId: `${requestId}-${this.state.iterations}`,
      endpoint: "/agent",
      operation: "agent:iteration",
      project,
      username,
      clientIp: this.context.clientIp,
      agent: agent || null,
      harness: (passOptions?.harness as string) || null,
      provider: providerName,
      model: resolvedModel,
      conversationId,
      traceId: traceId || null,
      agentConversationId: agentConversationId || null,
      parentAgentConversationId: parentAgentConversationId || null,
      agenticIteration: this.state.iterations,
    }).catch((error: unknown) => {
      logger.error(`[BaseAgenticHarness] Failed to insert pending request: ${errorMessage(error)}`);
      return null;
    });

    const passState: PassState = {
      streamedText: "",
      finalStreamedText: "",
      streamedThinking: "",
      thinkingSignature: "",
      pendingToolCalls: [],
      streamedImages: [],
      start: performance.now(),
      firstTokenTime: null,
      generationEnd: null,
      outputCharacters: 0,
      usage: createUsageAccumulator(),
      options: passOptions,
      requestId: null, // set after tracker registration
      pendingRequestDocumentIdPromise: pendingPromise,
    };

    return passState;
  }

  // ── Finalization ──────────────────────────────────────────

  /**
   * Shared finalization logic — cost calculation, persistence,
   * done event, sub-agent snapshot persistence, and afterResponse hooks.
   *
   * Lifted from ReActHarness so all harnesses share the same
   * finalization path without copy-paste.
   */
  protected async finalize(
    currentMessages: ConversationMessage[],
    hooks: AgentHooks,
  ): Promise<void> {
    const context = this.context;
    const state = this.state;

    if (context.signal?.aborted) {
      state.conversationOutcome = "aborted";
    }

    const { agentConversationId, conversationId, project, username } = context;
    const requestStart = context.requestStart ?? performance.now();

    const now = performance.now();
    state.overallUsage.requests = state.iterations;

    const { cleanSegments, cleanTextFragments, cleanThinkingFragments } =
      state.getCleanDisplayData();

    // If the last message of the original context was already persisted (e.g. background timer reminder or scheduled task),
    // we slice from originalMessageCount so we don't append it again. Otherwise, we slice from
    // originalMessageCount - 1 to capture the user's triggering message for this turn.
    const newTurnMessages = collectTurnMessages(
      context,
      state,
      currentMessages,
    ) as unknown as typeof newTurnMessages;

    logger.info(
      `[AgenticLoop] finalize: conversation=${agentConversationId} conversationId=${conversationId} project=${project} ` +
        `originalMsgCount=${state.originalMessageCount} currentMsgs=${currentMessages.length} ` +
        `newTurnMsgs=${newTurnMessages.length} ` +
        `roles=[${newTurnMessages.map((conversationMessage) => conversationMessage.role).join(",")}] ` +
        `text=${(state.finalStreamedText || "").length}chars`,
    );

    await finalizeTextGeneration(
      context as FinalizerContext,
      {
        text: state.finalStreamedText.trim(),
        thinking: state.streamedThinking.trim() || "",
        images: state.streamedImages,
        toolCalls: state.streamedToolCalls,
        audioChunks: state.streamedAudioChunks,
        audioSampleRate: state.audioSampleRate,
        usage: state.overallUsage,
        outputCharacters: state.overallOutputCharacters,
        timeToGenerationSec: state.overallFirstTokenTime
          ? (state.overallFirstTokenTime - requestStart) / 1000
          : null,
        generationSec:
          state.overallFirstTokenTime && state.overallGenerationEnd
            ? (state.overallGenerationEnd - state.overallFirstTokenTime) / 1000
            : null,
        totalSec: (now - requestStart) / 1000,
        rateLimits: state.lastRateLimits,
        contentSegments: cleanSegments,
        textFragments: cleanTextFragments,
        thinkingFragments: cleanThinkingFragments,
        resolvedEnabledTools: this.tools.resolvedEnabledTools,
      },
      newTurnMessages as MessagePayload[],
    );

    // Persist sub-agent snapshots for orchestrator conversations
    if (
      state.streamedToolCalls.some(
        (toolCall) => toolCall.name === TOOL_NAMES.CREATE_SUBAGENT,
      ) &&
      conversationId
    ) {
      try {
        const { default: OrchestratorService } =
          await import("../OrchestratorService.js");
        const activeSubAgentsList = OrchestratorService.listAllDescendantSubAgents(
          conversationId,
        );
        if (activeSubAgentsList.length > 0) {
          const collection = MongoWrapper.getCollection(
            MONGO_DB_NAME,
            COLLECTIONS.AGENT_CONVERSATIONS,
          );
          const agentSessionDocument = await collection.findOne(
            { id: conversationId, project, username },
            { projection: { subAgents: 1 } },
          );
          const existingSubAgentsList = agentSessionDocument?.subAgents || [];
          const mergedSubAgentsMap = new Map<string, SubAgentSnapshot>();
          for (const subAgent of existingSubAgentsList) {
            mergedSubAgentsMap.set(subAgent.agentId, subAgent);
          }
          for (const subAgent of activeSubAgentsList) {
            mergedSubAgentsMap.set(subAgent.agentId, subAgent);
          }
          const finalSubAgentsList = Array.from(mergedSubAgentsMap.values());
          await collection.updateOne(
            { id: conversationId, project, username },
            {
              $set: {
                subAgents: finalSubAgentsList,
                subAgentsUpdatedAt: new Date().toISOString(),
              },
            },
          );
          logger.info(
            `[AgenticLoop] Persisted ${finalSubAgentsList.length} sub-agent(s) to conversation ${conversationId}`,
          );
        }
      } catch (error: unknown) {
        logger.error(
          `[AgenticLoop] Failed to persist sub-agents: ${errorMessage(error)}`,
        );
      }
    }

    // afterResponse hook (fire-and-forget)
    hooks
      .run("afterResponse", context, {
        text: state.finalStreamedText,
        thinking: state.streamedThinking,
        toolCalls: state.streamedToolCalls,
        messages: currentMessages,
        conversationOutcome: state.conversationOutcome,
      })
      .catch((error: unknown) =>
        logger.error(
          `[AgenticLoopService] afterResponse hooks failed: ${errorMessage(error)}`,
        ),
      );

    // Append the final assistant message so that the in-memory messages array
    // returned to the Orchestrator/caller includes the final text response.
    currentMessages.push({
      role: "assistant",
      content: state.finalStreamedText.trim(),
      ...(state.streamedThinking.trim() && {
        thinking: state.streamedThinking.trim(),
      }),
      ...(state.streamedImages.length > 0 && { images: state.streamedImages }),
      ...(state.streamedToolCalls.length > 0 && {
        toolCalls: state.streamedToolCalls.map((toolCall) => ({
          id: toolCall.id || null,
          responsesItemId: toolCall.responsesItemId || undefined,
          name: toolCall.name,
          args: toolCall.args,
          thoughtSignature: toolCall.thoughtSignature || undefined,
          reasoningItem: toolCall.reasoningItem || undefined,
          result: toolCall.result,
        })),
      }),
    });
  }

  // ── Private helpers ───────────────────────────────────────

  private _recordFirstToken(pass: PassState): void {
    const state = this.state;
    if (!state.overallFirstTokenTime)
      state.overallFirstTokenTime = performance.now();
    if (!pass.firstTokenTime) {
      pass.firstTokenTime = performance.now();
      const ttftSec = (pass.firstTokenTime - pass.start) / 1000;
      if (pass.requestId)
        ConversationGenerationTracker.update(pass.requestId, { ttft: ttftSec });
      this.context.emit({
        type: SERVER_SENT_EVENT_TYPES.STATUS,
        message: STATUS_MESSAGES.GENERATION_STARTED,
        timeToFirstToken: ttftSec,
      });
    }
  }

  private _recordTiming(pass: PassState): void {
    this.state.overallGenerationEnd = performance.now();
    pass.generationEnd = performance.now();
  }

  private _trackToolDisplaySegment(toolCallId: string): void {
    const state = this.state;
    const lastSeg = state.displaySegments[state.displaySegments.length - 1];
    if (state.lastDisplaySegType === "tools" && lastSeg?.type === "tools") {
      lastSeg.toolIds.push(toolCallId);
    } else {
      state.displaySegments.push({ type: "tools", toolIds: [toolCallId] });
      state.lastDisplaySegType = "tools";
    }
  }

  private _resolveToolName(toolName: string): string | undefined {
    // 1. Direct match
    if (this.tools.finalTools.some((t) => t.name === toolName)) {
      return toolName;
    }

    const cleanName = toolName.toLowerCase().replace(/^(mcp__[a-zA-Z0-9_-]+__)/, "");

    // 2. Exact match after stripping MCP prefixes
    for (const t of this.tools.finalTools) {
      const cleanT = t.name.toLowerCase().replace(/^(mcp__[a-zA-Z0-9_-]+__)/, "");
      if (cleanT === cleanName) {
        return t.name;
      }
    }

    // 3. Match without "get_" or "post_" prefixes
    const cleanWithoutGet = cleanName.replace(/^(get_|post_|execute_)/, "");
    for (const t of this.tools.finalTools) {
      const cleanT = t.name.toLowerCase().replace(/^(mcp__[a-zA-Z0-9_-]+__)/, "").replace(/^(get_|post_|execute_)/, "");
      if (cleanT === cleanWithoutGet) {
        return t.name;
      }
    }

    return undefined;
  }

  private async _handleImageChunk(
    chunk: StreamChunk,
    pass: PassState,
  ): Promise<ChunkAction> {
    const { emit, project, username } = this.context;
    const state = this.state;
    let minioRef: string | null = null;
    if (chunk.data) {
      try {
        const mimeType = chunk.mimeType || "image/png";
        const dataUrl = `data:${mimeType};base64,${chunk.data}`;
        const { ref } = await FileService.uploadFile(
          dataUrl,
          FILE_CATEGORIES.GENERATIONS,
          project,
          username,
        );
        minioRef = ref;
      } catch (error: unknown) {
        logger.error(`MinIO upload failed: ${errorMessage(error)}`);
      }
      const imgRef =
        minioRef ||
        `data:${chunk.mimeType || "image/png"};base64,${chunk.data}`;
      state.streamedImages.push(imgRef);
      pass.streamedImages.push(imgRef);
    }
    emit({
      type: SERVER_SENT_EVENT_TYPES.IMAGE,
      ...(minioRef ? {} : { data: chunk.data }),
      mimeType: chunk.mimeType,
      minioRef,
    });
    return { action: "continue" };
  }
}
