import fs from "node:fs";
import path from "node:path";
import logger from "../utils/logger.ts";
import type { RuntimeOverrides } from "../types/run.ts";
import { CapabilityRegistry } from "./CapabilityRegistry.ts";
import { DynamicModelResolver } from "./DynamicModelResolver.ts";

export interface ModelConstraints {
  max_output_tokens?: number;
  provider_by_model?: Record<string, string>;
  default_model: string;
  allowed_models: string[];
  allowed_providers: string[];
  temperature_range?: [number, number];
  /** Optional reasoning effort passthrough ("low" | "medium" | "high", ...). Providers without support ignore it. */
  reasoning_effort?: string;
}

/** Reasoning effort levels accepted across OpenAI/Anthropic/vLLM providers. */
const REASONING_EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface ToolPolicy {
  mode: "STRICT_WHITELIST" | "DENYLIST";
  whitelist: string[];
  denylist?: string[];
  require_signed_capability?: boolean;
}

export interface BudgetLimits {
  max_tokens: number;
  max_tool_calls: number;
  max_retries?: number;
  max_duration_ms: number;
  /** Deadline slice held back for the final answer pass; absent means the legacy 30% cap. */
  final_reserve_ms?: number;
  max_concurrent_workers?: number;
}

export interface ProfilePlugins {
  context_contributors?: string[];
  verifiers?: string[];
  worker_plugins?: string[];
}

export interface ObservabilityPolicy {
  telemetry_level?: "OFF" | "METRICS_ONLY" | "FULL_SPANS";
  redact_keys?: string[];
  sample_rate?: number;
}

export interface AgentProfile {
  profile_id: string;
  version: string;
  contract_version?: string;
  role: string;
  workflow_type: "structured_completion" | "interactive_agent" | "application_workflow";
  description?: string;
  system_prompt: string;
  model_constraints: ModelConstraints;
  tool_policy: ToolPolicy;
  allowed_global_capabilities?: string[];
  allowed_local_tools?: string[];
  budget_limits: BudgetLimits;
  plugins?: ProfilePlugins;
  local_tool_policy?: Record<string, { effect: "read" | "write" | "destructive"; requires_confirmation?: boolean }>;
  retention_class: "EPHEMERAL" | "AUDITED_SESSION" | "PERMANENT_RECORD";
  observability_policy?: ObservabilityPolicy;

  // Backwards compatibility getters/properties
  id?: string;
  systemPrompt?: string;
  defaultModel?: string;
  baseTools?: string[];
}

export class ProfileRegistry {
  private static profiles: Map<string, AgentProfile> = new Map();
  private static initialized = false;

  private static assertRequiredProfileFields(data: any): void {
    if (!data || typeof data !== "object") {
      throw new Error("Profile manifest must be a non-null object");
    }

    const requiredFields = [
      "profile_id",
      "version",
      "role",
      "workflow_type",
      "system_prompt",
      "model_constraints",
      "budget_limits",
      "retention_class",
    ];

    for (const field of requiredFields) {
      if (data[field] === undefined || data[field] === null) {
        throw new Error(`Profile manifest missing required field: ${field}`);
      }
    }

    if (!/^[a-z0-9-]+$/.test(data.profile_id)) {
      throw new Error(
        `Invalid profile_id '${data.profile_id}': must match pattern ^[a-z0-9-]+$`,
      );
    }

    if (!/^\d+\.\d+\.\d+$/.test(data.version)) {
      throw new Error(
        `Invalid version '${data.version}': must follow semantic versioning X.Y.Z`,
      );
    }

    const validWorkflows = [
      "structured_completion",
      "interactive_agent",
      "application_workflow",
    ];
    if (!validWorkflows.includes(data.workflow_type)) {
      throw new Error(`Invalid workflow_type '${data.workflow_type}'`);
    }

    if (data.contract_version) {
      const match = /^(\d+)\./.exec(data.contract_version);
      if (!match || match[1] !== "1") {
        throw new Error(
          `Profile manifest '${data.profile_id}' specifies incompatible contract major version '${data.contract_version}'. Supported major: 1`,
        );
      }
    }
  }

  private static validateProfileModelConstraints(model_constraints: any): void {
    const maxOut = model_constraints.max_output_tokens;
    if (maxOut !== undefined && (!Number.isInteger(maxOut) || maxOut < 0)) {
      throw new Error("Invalid per-call output limit");
    }

    if (model_constraints.reasoning_effort !== undefined) {
      if (typeof model_constraints.reasoning_effort !== "string") {
        throw new Error("Invalid reasoning_effort: must be a string");
      }
      if (
        !REASONING_EFFORT_LEVELS.includes(model_constraints.reasoning_effort)
      ) {
        throw new Error(
          `Invalid reasoning_effort '${model_constraints.reasoning_effort}': must be one of ${REASONING_EFFORT_LEVELS.join(", ")}`,
        );
      }
    }

    if (
      !model_constraints.default_model ||
      !Array.isArray(model_constraints.allowed_models) ||
      !Array.isArray(model_constraints.allowed_providers)
    ) {
      throw new Error(
        "Invalid model_constraints: default_model and allowed arrays required",
      );
    }

    if (
      !model_constraints.allowed_models.includes(
        model_constraints.default_model,
      )
    ) {
      throw new Error(
        `default_model '${model_constraints.default_model}' must be in allowed_models: [${model_constraints.allowed_models.join(", ")}]`,
      );
    }

    if (model_constraints.provider_by_model) {
      for (const [model, provider] of Object.entries(
        model_constraints.provider_by_model,
      )) {
        const modelAllowed = model_constraints.allowed_models.includes(model);
        const providerAllowed =
          model_constraints.allowed_providers.includes(provider);
        if (!modelAllowed || !providerAllowed) {
          throw new Error("Model route outside profile policy");
        }
      }
    }
  }

  private static resolveAndValidateToolPolicy(data: any): void {
    if (!data.tool_policy) {
      if (data.allowed_global_capabilities || data.allowed_local_tools) {
        data.tool_policy = {
          mode: "STRICT_WHITELIST",
          whitelist: [
            ...(data.allowed_global_capabilities || []),
            ...(data.allowed_local_tools || []),
          ],
        };
      } else {
        throw new Error(
          "Profile manifest missing required field: tool_policy",
        );
      }
    }

    const { tool_policy } = data;
    if (!["STRICT_WHITELIST", "DENYLIST"].includes(tool_policy.mode)) {
      throw new Error(`Invalid tool_policy.mode: ${tool_policy.mode}`);
    }

    if (!Array.isArray(tool_policy.whitelist)) {
      throw new Error("tool_policy.whitelist must be an array");
    }

    if (data.allowed_local_tools) {
      this.validateAllowedLocalToolsList(data.allowed_local_tools);
    }
  }

  private static validateAllowedLocalToolsList(allowedLocalTools: unknown): void {
    if (!Array.isArray(allowedLocalTools)) {
      throw new Error("allowed_local_tools must be an array");
    }
    for (const localTool of allowedLocalTools) {
      if (typeof localTool !== "string") {
        throw new Error("Each entry in allowed_local_tools must be a string");
      }
      if (localTool.startsWith("global.")) {
        throw new Error(
          `Local tool '${localTool}' cannot declare global namespace`,
        );
      }
      if (!/^[a-z0-9_-]+\.[a-z0-9_.]+(@\d+(\.\d+)?)?$/.test(localTool)) {
        throw new Error(
          `Invalid local tool declaration '${localTool}': must match pattern <app>.<domain>.<action>`,
        );
      }
    }
  }

  /**
   * Validate that an object conforms to AgentProfile schema
   */
  static validateProfileSchema(data: any): AgentProfile {
    this.assertRequiredProfileFields(data);
    this.resolveAndValidateToolPolicy(data);
    this.validateProfileModelConstraints(data.model_constraints);

    const { tool_policy, budget_limits } = data;

    if (
      typeof budget_limits.max_tokens !== "number" ||
      typeof budget_limits.max_tool_calls !== "number" ||
      typeof budget_limits.max_duration_ms !== "number"
    ) {
      throw new Error(
        "budget_limits requires numeric max_tokens, max_tool_calls, and max_duration_ms",
      );
    }

    const finalReserveMs = budget_limits.final_reserve_ms;
    if (finalReserveMs !== undefined) {
      if (
        typeof finalReserveMs !== "number" ||
        !Number.isInteger(finalReserveMs) ||
        finalReserveMs < 0 ||
        finalReserveMs > 600000
      ) {
        throw new Error(
          "budget_limits.final_reserve_ms must be an integer between 0 and 600000",
        );
      }
    }

    const toolsToValidate = Array.from(
      new Set([
        ...tool_policy.whitelist,
        ...(data.allowed_global_capabilities || []),
      ]),
    );

    const capValidation =
      CapabilityRegistry.validateProfileCapabilities(toolsToValidate);
    if (!capValidation.valid) {
      throw new Error(
        `Profile manifest '${data.profile_id}' grants nonexistent or unauthorized capability: ${capValidation.unauthorized.join(", ")}`,
      );
    }

    const profile: AgentProfile = {
      ...data,
      get id() {
        return this.profile_id;
      },
      get systemPrompt() {
        return this.system_prompt;
      },
      get defaultModel() {
        return this.model_constraints.default_model;
      },
      get baseTools() {
        return this.tool_policy.whitelist;
      },
    };

    return profile;
  }

  /**
   * Load profile manifests from disk (e.g. ./profiles)
   */
  static async loadProfilesFromDisk(directoryPath?: string): Promise<number> {
    const dir = directoryPath || path.resolve(process.cwd(), "profiles");
    let count = 0;

    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
      for (const file of files) {
        try {
          const raw = fs.readFileSync(path.join(dir, file), "utf-8");
          const parsed = JSON.parse(raw);
          const profile = this.validateProfileSchema(parsed);
          this.registerProfile(profile);
          count++;
          logger.info(`[ProfileRegistry] Loaded and validated profile: ${profile.profile_id}@${profile.version}`);
        } catch (err: any) {
          logger.error(`[ProfileRegistry] Failed loading profile from ${file}: ${err.message}`);
          throw err;
        }
      }
    }

    this.initialized = true;
    return count;
  }

  /**
   * Load a profile by profile_id and optional version
   */
  static async loadProfile(profileId: string, version?: string): Promise<AgentProfile | null> {
    if (!this.initialized && this.profiles.size === 0) {
      await this.loadProfilesFromDisk();
    }

    if (version) {
      const key = `${profileId}@${version}`;
      if (this.profiles.has(key)) {
        return this.profiles.get(key)!;
      }
      return null;
    }

    // Exact id lookup
    if (this.profiles.has(profileId)) {
      return this.profiles.get(profileId)!;
    }

    // Version prefix search: find latest matching profileId or matching prefix (e.g. trading-analyst -> trading-analyst-v1)
    let latest: AgentProfile | null = null;
    for (const profile of this.profiles.values()) {
      if (profile.profile_id === profileId || profile.profile_id.startsWith(`${profileId}-`)) {
        if (!latest || profile.version > latest.version) {
          latest = profile;
        }
      }
    }

    return latest;
  }

  /**
   * Register a profile into registry
   */
  static registerProfile(profile: AgentProfile): void {
    const validated = this.validateProfileSchema(profile);
    this.profiles.set(validated.profile_id, validated);
    this.profiles.set(`${validated.profile_id}@${validated.version}`, validated);
  }

  private static assertNonNegativeIntegerBudgets(
    b: NonNullable<RuntimeOverrides["budget"]>,
  ): void {
    for (const value of Object.values(b)) {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new Error("Budgets must be nonnegative integers");
      }
    }
  }

  private static assertSingleBudgetCeiling(
    requested: number | undefined,
    limit: number,
    message: string,
  ): void {
    if (requested !== undefined && requested > limit) {
      throw new Error(message);
    }
  }

  private static validateBudgetOverrides(
    profile: AgentProfile,
    b: NonNullable<RuntimeOverrides["budget"]>,
  ): void {
    this.assertNonNegativeIntegerBudgets(b);
    const limits = profile.budget_limits;
    this.assertSingleBudgetCeiling(
      b.max_retries ?? b.maxRetries,
      limits.max_retries ?? 0,
      "Retry budget exceeds profile limit",
    );
    const maxTokens = b.max_tokens ?? b.maxTokens;
    this.assertSingleBudgetCeiling(
      maxTokens,
      limits.max_tokens,
      `Requested max_tokens (${maxTokens}) exceeds profile limit (${limits.max_tokens})`,
    );
    const maxToolCalls = b.max_tool_calls ?? b.maxToolCalls;
    this.assertSingleBudgetCeiling(
      maxToolCalls,
      limits.max_tool_calls,
      `Requested max_tool_calls (${maxToolCalls}) exceeds profile limit (${limits.max_tool_calls})`,
    );
    const maxDurationMs = b.max_duration_ms ?? b.maxDurationMs;
    this.assertSingleBudgetCeiling(
      maxDurationMs,
      limits.max_duration_ms,
      `Requested max_duration_ms (${maxDurationMs}) exceeds profile limit (${limits.max_duration_ms})`,
    );
  }

  private static validateToolOverrides(
    profile: AgentProfile,
    tools: NonNullable<RuntimeOverrides["tools"]>,
  ): void {
    if (profile.tool_policy.mode !== "STRICT_WHITELIST") return;
    for (const tool of tools) {
      const toolName = typeof tool === "string" ? tool : tool.name;
      if (!toolName) continue;
      const isAllowed = profile.tool_policy.whitelist.some(
        (registered) =>
          registered === toolName ||
          (!toolName.includes("@") && registered.split("@")[0] === toolName),
      );
      if (!isAllowed) {
        throw new Error(
          `Requested tool '${toolName}' is not allowed by profile '${profile.profile_id}' strict whitelist`,
        );
      }
    }
  }

  private static validateModelAndSamplingOverrides(
    profile: AgentProfile,
    overrides: RuntimeOverrides,
  ): void {
    const temperature = overrides.sampling_temperature;
    const range = profile.model_constraints.temperature_range;
    if (temperature !== undefined && range && (temperature < range[0] || temperature > range[1])) {
      throw new Error("Temperature outside profile limits");
    }
    if (
      overrides.provider &&
      !profile.model_constraints.allowed_providers.includes(String(overrides.provider))
    ) {
      throw new Error("Requested provider is outside profile policy");
    }

    if (overrides.reasoning_effort !== undefined) {
      if (
        typeof overrides.reasoning_effort !== "string" ||
        !REASONING_EFFORT_LEVELS.includes(overrides.reasoning_effort)
      ) {
        throw new Error(
          `Invalid reasoning_effort override '${String(overrides.reasoning_effort)}': must be one of ${REASONING_EFFORT_LEVELS.join(", ")}`,
        );
      }
    }

    if (
      overrides.model &&
      !profile.model_constraints.allowed_models.includes(overrides.model)
    ) {
      const targetProviders = overrides.provider
        ? [String(overrides.provider)]
        : profile.model_constraints.allowed_providers;
      const liveCheck = DynamicModelResolver.isModelAllowedForProfile(
        overrides.model,
        targetProviders,
        profile.role,
      );
      if (!liveCheck.allowed) {
        throw new Error(
          `Requested model '${overrides.model}' is not permitted by profile '${profile.profile_id}'. Allowed models: ${profile.model_constraints.allowed_models.join(", ")}`,
        );
      }
    }
  }

  /**
   * Validate runtime overrides against profile bounds
   */
  static validateOverrides(profile: AgentProfile, overrides?: RuntimeOverrides): void {
    if (!overrides) return;
    this.validateModelAndSamplingOverrides(profile, overrides);
    if (overrides.budget) {
      this.validateBudgetOverrides(profile, overrides.budget);
    }
    if (Array.isArray(overrides.tools)) {
      this.validateToolOverrides(profile, overrides.tools);
    }
  }

  static clear(): void {
    this.profiles.clear();
    this.initialized = false;
  }

  static getRegisteredProfileIds(): string[] {
    if (!this.initialized && this.profiles.size === 0) {
      try {
        const dir = path.resolve(process.cwd(), "profiles");
        if (fs.existsSync(dir)) {
          const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
          for (const file of files) {
            const raw = fs.readFileSync(path.join(dir, file), "utf-8");
            const parsed = JSON.parse(raw);
            const profile = this.validateProfileSchema(parsed);
            this.registerProfile(profile);
          }
        }
        this.initialized = true;
      } catch (err: any) {
        logger.error(`[ProfileRegistry] Failed loading profiles: ${err.message}`);
      }
    }
    return Array.from(new Set(Array.from(this.profiles.values()).map((p) => p.profile_id)));
  }
}
