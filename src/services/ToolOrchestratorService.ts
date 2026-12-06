import { readFileSync } from "node:fs";
import { resolve as pathResolve } from "node:path";
import { TOOLS_SERVICE_URL } from "../../config.ts";

import AgentPersonaRegistry from "./AgentPersonaRegistry.ts";
import logger from "../utils/logger.ts";
import { getErrorMessage } from "../utils/ErrorHelpers.ts";
import { ORCHESTRATOR_ONLY_TOOLS } from "./OrchestratorPrompt.ts";
import { filterResultsByDomain, webSearch, withSiteSearch } from "./WebSearchService.ts";
import { webExtract, webExtractAnswered } from "./WebExtractService.ts";
import { normalizeScrapeUrl } from "../utils/ScrapeUrl.ts";
import { unscrapableDomainOf, unscrapableRefusal } from "./UnscrapableDomains.ts";
import { compactFinnhubNews } from "./FinnhubNewsProjection.ts";
import { createAbortController } from "../utils/AbortController.ts";
import {
  DOMAINS,
  TOOL_NAMES,
  TOOL_INPUT_MODALITIES,
  TOPOLOGIES,
  DEFAULT_TOPOLOGY,
  isCoreDomain,
} from "@rodrigo-barraza/utilities-library/taxonomy";
import {
  TOOL_SCHEMA_FETCH_TIMEOUT_MS,
  TOOL_CONFIG_FETCH_TIMEOUT_MS,
  TOOL_WORKSPACE_UPDATE_TIMEOUT_MS,
  TOOL_WORKSPACE_VALIDATE_TIMEOUT_MS,
  TOOL_API_HEALTH_TIMEOUT_MS,
  FILE_CATEGORIES,
} from "../constants.ts";

import SettingsService from "./SettingsService.ts";
import PromptLocaleService from "./PromptLocaleService.ts";
import type { OrchestratorContext, TeamMember } from "../types/orchestrator.ts";
import type { PolicyRule } from "./PolicyEngine.ts";
import type { ConversationMessage } from "./harnesses/types.ts";

// ────────────────────────────────────────────────────────────
// Strict JSON Schema validation
// ────────────────────────────────────────────────────────────

/**
 * Validate that a tool's parameters schema is strict JSON Schema: a top-level
 * object type, every property listed in `required`, and additionalProperties
 * disabled. Returns a human-readable violation naming the tool, or null when
 * the schema is strict. Pure — exported for tests.
 */
export function validateStrictToolSchema(
  name: string,
  parameters: unknown,
): string | null {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    return `${name}: parameters must be a JSON Schema object`;
  }
  const schema = parameters as Record<string, unknown>;
  if (schema.type !== "object") {
    return `${name}: parameters.type must be "object"`;
  }
  if (schema.additionalProperties !== false) {
    return `${name}: parameters.additionalProperties must be false`;
  }
  const properties =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? Object.keys(schema.properties)
      : [];
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r): r is string => typeof r === "string")
    : [];
  // NOTE: DeepSeek's server-side strict mode also requires every property to
  // be listed in `required`. We deliberately do NOT enforce that here: the
  // real catalog is full of optional parameters, and forcing them into
  // `required` would change each tool's contract. The hallucination-prevention
  // property is `additionalProperties: false`; `required` stays as authored.
  const unknownRequired = required.filter((r) => !properties.includes(r));
  if (unknownRequired.length > 0) {
    return `${name}: required lists properties that do not exist (${unknownRequired.join(", ")})`;
  }
  return null;
}

/**
 * Tighten a tool schema toward the strict contract without changing its
 * meaning: disable additional properties and require exactly the properties
 * that already exist (optional parameters stay optional — forcing them into
 * `required` would change the tool's contract). Returns null when the result
 * is strict, else a violation string. Pure — exported for tests.
 */
export function tightenToolSchema(parameters: unknown): string | null {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    return "parameters must be a JSON Schema object";
  }
  const schema = parameters as Record<string, unknown>;
  if (schema.type !== "object") {
    return "parameters.type must be \"object\"";
  }
  schema.additionalProperties = false;
  // Repair `required` that lists properties which do not exist: intersect
  // with the actual properties instead of failing the tool — dropping a
  // working tool over a schema typo is worse than a tightened schema.
  if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
    const props = Object.keys(schema.properties);
    if (Array.isArray(schema.required)) {
      schema.required = schema.required.filter(
        (r: unknown): r is string => typeof r === "string" && props.includes(r),
      );
    }
  } else if (!schema.properties && Array.isArray(schema.required)) {
    // No properties declared: any `required` is meaningless — drop it rather
    // than fail the tool ("required lists properties that do not exist").
    delete schema.required;
  }
  return validateStrictToolSchema("", schema) === null ? null : "unrepairable schema";
}

/**
 * Boot-time gate: schemas are tightened to the strict contract
 * (additionalProperties:false; required stays as authored) and only dropped
 * when the shape is unrecoverable — loudly, naming the tool. Dropping a
 * working tool because its schema predates the strict convention would break
 * production tool availability.
 */
function filterStrictSchemas<T extends { name: string; parameters?: unknown }>(
  schemas: T[],
  source: string,
): T[] {
  return schemas.filter((schema) => {
    const violation = tightenToolSchema(schema.parameters);
    if (violation) {
      logger.error(
        `[ToolOrchestrator] Skipping tool with non-strict schema (${source}): ${schema.name}: ${violation}`,
      );
      return false;
    }
    return true;
  });
}

// ────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────

/** Endpoint metadata attached to full tool schemas from tools-api */
interface ToolEndpoint {
  path: string;
  method?: string;
  pathParams?: string[];
  queryParams?: string[];
  conditionalPath?: { param: string; template: string };
}

/** Full tool schema as returned by tools-api /admin/tool-schemas */
interface ToolSchemaFull {
  name: string;
  description?: string;
  parameters?: unknown;
  endpoint?: ToolEndpoint;
  domain?: string;
  dataSource?: string;
  [key: string]: unknown;
}

/** tools-api /admin/config response */
interface ToolsApiConfig {
  workspaceRoots?: string[];
  staticRoots?: string[];
  [key: string]: unknown;
}

/** Context passed through from the agentic loop to tool execution */
interface ToolExecutionContext {
  project?: string | null;
  username?: string | null;
  agent?: string | null;
  requestId?: string;
  traceId?: string | null;
  agentConversationId?: string | null;
  conversationId?: string | null;
  iteration?: number;
  workspaceRoot?: string | null;
  signal?: AbortSignal;
  messages?: Array<{ role: string; images?: string[]; [key: string]: unknown }>;
  _providerName?: string;
  _resolvedModel?: string;
  _emit?: ((event: { type: string; [key: string]: unknown }) => void) | null;
  _maxSubAgentIterations?: number;
  _minContextLength?: number;
  enabledTools?: string[];
  _topology?: string;
  _recursionDepth?: number;
  _maxRecursionDepth?: number;
  _thinkingEnabled?: boolean;
  _reasoningEffort?: string;
  _thinkingBudget?: number;
  /** The calling loop's tool policies, inherited by any sub-agent it spawns. */
  _policies?: PolicyRule[];
  clientIp?: string | null;
  _toolState?: unknown;
}

/** Worktree session state */
interface WorktreeState {
  originalRoot: string;
  worktreePath: string;
  branch?: string;
  [key: string]: unknown;
}

interface GenerateImageToolResult {
  image?: { data?: string; mimeType?: string; minioRef?: string };
  error?: string;
  [key: string]: unknown;
}

interface BrowserActionToolResult {
  screenshot?: string;
  screenshotRef?: string;
  mimeType?: string;
  error?: string;
  [key: string]: unknown;
}

// ────────────────────────────────────────────────────────────
// Schema Cache — fetched from tools-api at startup
// ────────────────────────────────────────────────────────────

/** @type {Array} Full tool schemas (with endpoint metadata) */
let cachedSchemas: ToolSchemaFull[] = [];

/** @type {Array} Clean schemas for LLM (without endpoint metadata) */
let cachedAISchemas: ToolSchemaFull[] = [];

/** @type {Array} Client-facing schemas (with domain/dataSource, without endpoint) */
let cachedClientSchemas: ToolSchemaFull[] = [];

/**
  * Per-locale caches for remote tool schemas.
 * The default locale populates cachedClientSchemas/cachedAISchemas directly.
 * Non-default locales (e.g. "caveman") are stored here so that
 * getClientToolSchemas(topology, "caveman") returns localized descriptions
 * from the tools-service instead of the default English schemas.
 */
const localizedClientSchemasCache = new Map<string, ToolSchemaFull[]>();
const localizedAISchemasCache = new Map<string, ToolSchemaFull[]>();
const attemptedLocales = new Set<string>();

/** @type {Map<string, ToolSchemaFull>} Tool name → full schema (for routing) */
const toolMap = new Map<string, ToolSchemaFull>();

/** @type {string[]} Allowed workspace root paths (fetched from tools-api) */
let cachedWorkspaceRoots: string[] = [];

/** @type {string[]} Static roots from config.js (immutable, for "pinned" UI) */
let cachedStaticRoots: string[] = [];

/** Namespace prefix for this service's own local tool catalog on /agent.
 *
 * **STILL EMITS THE OLD SPELLING ON PURPOSE.** This prefix is not minted here:
 * `/mcp/sse` advertises BARE tool names (re-verified 2026-08-07 against the
 * live server — `tools/list` returns 86 bare names), and consumers prepend
 * `mcp__<server-name>__` using `MCP_SERVER_NAME` (src/constants.ts). So the
 * accepted spelling changes when that constant changes, not when this one
 * does. Flipping this alone would break acceptance of the documented names.
 *
 * The previous revision cited `music_player_suggest_artists` as the observed
 * bare name. It is not in `tools/list` and has not been since c620151 dropped
 * the music_player schemas on 2026-07-12 — the claim was carried forward, not
 * re-measured. "Bare" still holds; the example was stale.
 *
 * Step one is therefore acceptance-only: `stripMcpPrefix` takes either
 * spelling, so the new name works the moment the registration moves, and
 * nothing on the wire changes today.
 */
const LOCAL_MCP_PREFIX = "mcp__lazy-agent-service__";

/** The name prism gives our tools (its MCP registration of this service since
 * 2026-08-07, see trading-service app/services/mcp_prefix.py). Trading's agents
 * are offered their tools under it on native /agent too, so the model sees the
 * same names on either loop. */
const TRADING_MCP_PREFIX = "mcp__lazy-agent-service__";
const TRADING_PROJECT = "vllm-trading-bot";

/** Cached trading catalog (owner_app "trading" in tool_schemas.json). */
let cachedTradingSchemas: Array<{
  name: string;
  description?: string;
  parameters?: unknown;
  domain?: string;
  _mcpServer?: string;
  _mcpOriginalName?: string;
}> | null = null;

/** Cached MCP-namespaced subset of tool_schemas.json (loaded once) */
let cachedLocalMcpSchemas: Array<{
  name: string;
  description?: string;
  parameters?: unknown;
  domain?: string;
  _mcpServer?: string;
  _mcpOriginalName?: string;
}> | null = null;

/** @type {boolean} Whether initial fetch has completed */
let initialized = false;
let lastFetchAttemptTime = 0;

/** Recursion guard for client-facing schema resolution */
let isResolvingClientSchemas = false;

/**
 * Active worktree sessions — keyed by agentConversationId.
 * When the main agent calls enter_worktree, its session's workspace root
 * is redirected to the worktree path. All file/git/shell tool calls
 * then operate in the worktree until exit_worktree is called.
 */
const activeWorktrees = new Map<string, WorktreeState>();

/**
 * Fetch tool schemas from tools-api and populate caches.
 * Called eagerly at module load — non-blocking, graceful fallback.
 * Always fetches default English schemas to populate default caches.
 */
async function fetchSchemas() {
  lastFetchAttemptTime = Date.now();
  try {
    const controller = createAbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      TOOL_SCHEMA_FETCH_TIMEOUT_MS,
    );

    const response = await fetch(`${TOOLS_SERVICE_URL}/admin/tool-schemas`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!response.ok) {
      logger.warn(
        `[ToolOrchestrator] Failed to fetch tool schemas: ${response.status} ${response.statusText}`,
      );
      return;
    }

    const schemas = filterStrictSchemas(
      (await response.json()) as ToolSchemaFull[],
      "tools-api",
    );

    if (!Array.isArray(schemas) || schemas.length === 0) {
      logger.warn(
        "[ToolOrchestrator] Tool schemas response was empty or invalid",
      );
      return;
    }

    cachedSchemas = schemas;

    // Client-facing schemas: keep domain/dataSource for UI grouping, strip only endpoint
    cachedClientSchemas = schemas.map(
      ({ endpoint: _endpoint, ...rest }) => rest,
    );

    // Strip endpoint, dataSource, and domain metadata for LLM consumption
    cachedAISchemas = schemas.map(
      ({
        endpoint: _endpoint,
        dataSource: _dataSource,
        domain: _domain,
        ...rest
      }) => rest,
    );

    // Build lookup map for executor
    toolMap.clear();
    for (const schema of schemas) {
      toolMap.set(schema.name, schema);
    }

    initialized = true;

    logger.info(
      `[ToolOrchestrator] Loaded ${schemas.length} tool schemas from tools-api`,
    );

    // Fetch workspace config from tools-api (single source of truth)
    try {
      const configResponse = await fetch(`${TOOLS_SERVICE_URL}/admin/config`, {
        signal: AbortSignal.timeout(TOOL_CONFIG_FETCH_TIMEOUT_MS),
      });
      if (configResponse.ok) {
        const config = (await configResponse.json()) as ToolsApiConfig;
        if (Array.isArray(config.workspaceRoots)) {
          cachedWorkspaceRoots = config.workspaceRoots;
          logger.info(
            `[ToolOrchestrator] Workspace roots: ${cachedWorkspaceRoots.join(", ")}`,
          );
        }
        if (Array.isArray(config.staticRoots)) {
          cachedStaticRoots = config.staticRoots;
        }
      }
    } catch (configError: unknown) {
      logger.warn(
        `[ToolOrchestrator] Could not fetch workspace config: ${getErrorMessage(configError)}`,
      );
    }
  } catch (error: unknown) {
    logger.warn(
      `[ToolOrchestrator] Could not reach tools-api for schemas: ${getErrorMessage(error)}`,
    );
  }
}

/**
 * Fetch localized remote tool schemas for a specific non-default locale.
 * Populates the per-locale caches so that getClientToolSchemas(topology, locale)
 * returns tool descriptions in the correct language.
 */
async function fetchSchemasForLocale(locale: string) {
  if (locale === "en" || localizedClientSchemasCache.has(locale) || attemptedLocales.has(locale)) return;
  attemptedLocales.add(locale);
  try {
    const localeParam = `?locale=${encodeURIComponent(locale)}`;
    const response = await fetch(
      `${TOOLS_SERVICE_URL}/admin/tool-schemas${localeParam}`,
      { signal: AbortSignal.timeout(TOOL_SCHEMA_FETCH_TIMEOUT_MS) },
    );
    if (!response.ok) {
      logger.warn(
        `[ToolOrchestrator] Failed to fetch locale "${locale}" schemas: ${response.status}`,
      );
      return;
    }
    const schemas = (await response.json()) as ToolSchemaFull[];
    if (!Array.isArray(schemas) || schemas.length === 0) return;

    localizedClientSchemasCache.set(
      locale,
      schemas.map(({ endpoint: _endpoint, ...rest }) => rest),
    );
    localizedAISchemasCache.set(
      locale,
      schemas.map(
        ({ endpoint: _endpoint, dataSource: _dataSource, domain: _domain, ...rest }) => rest,
      ),
    );
    logger.info(
      `[ToolOrchestrator] Loaded ${schemas.length} localized tool schemas for locale "${locale}"`,
    );
  } catch (error: unknown) {
    logger.warn(
      `[ToolOrchestrator] Could not fetch locale "${locale}" schemas: ${getErrorMessage(error)}`,
    );
  }
}

/**
 * Prefetch tool schemas for all known non-default locales.
 * Called after the initial fetchSchemas() completes so that
 * per-conversation locale requests are served from cache.
 */
async function prefetchAllLocaleSchemas() {
  const defaultLocale = PromptLocaleService.getDefaultLocale();
  const allLocales = PromptLocaleService.getAvailableLocales();
  const nonDefaultLocales = allLocales.filter(
    (localeName) => localeName !== defaultLocale,
  );
  if (nonDefaultLocales.length === 0) return;
  logger.info(
    `[ToolOrchestrator] Prefetching remote tool schemas for locale(s): ${nonDefaultLocales.join(", ")}`,
  );
  await Promise.allSettled(
    nonDefaultLocales.map((localeName) => fetchSchemasForLocale(localeName)),
  );
}

/** The default-locale fetch in flight, so ensureSchemas() can wait for it instead of reading an empty catalog. */
let schemaFetchInFlight: Promise<void> | null = null;
/**
 * Failure text for `scrape_url`. A malformed argument gets an actionable
 * retry hint: the old "Try again later or use another source" told the model
 * to either give up or repeat the same bad URL (68 calls in October 2026 came
 * back with a URL missing its scheme). The URL is echoed so the telemetry
 * row keeps the value that failed, not just its hash.
 */
function webExtractFailure(url: string, error: string): Record<string, unknown> {
  const malformed = /url is required/i.test(error) || /must start with http/i.test(error);
  const guidance = malformed
    ? "Call scrape_url again with a full https:// URL copied from search results; if you have none, call lazy_web_search first."
    : "Try another URL or source.";
  return {
    url,
    content: "",
    success: false,
    error: `Extraction did not run: ${error}. ${guidance}${url ? ` (url: ${url})` : ""}`,
  };
}

function startSchemaFetch(): Promise<void> {
  if (!schemaFetchInFlight) {
    const fetching: Promise<void> = fetchSchemas().finally(() => {
      if (schemaFetchInFlight === fetching) schemaFetchInFlight = null;
    });
    schemaFetchInFlight = fetching;
  }
  return schemaFetchInFlight;
}

// Kick off schema fetch eagerly at module load (non-blocking).
// If tools-api is unreachable, schemas stay empty until the first
// consumer calls ensureSchemas(), which fetches on-demand.
startSchemaFetch().then(() => prefetchAllLocaleSchemas());

// ────────────────────────────────────────────────────────────
// Generic URL Builder — uses endpoint metadata
// ────────────────────────────────────────────────────────────

function buildUrlFromEndpoint(
  endpoint: ToolEndpoint,
  args: Record<string, unknown> = {},
) {
  let path = endpoint.path;
  if (endpoint.conditionalPath) {
    const { param, template } = endpoint.conditionalPath;
    if (args[param]) {
      path = template;
    }
  }

  const dynamicParams = new Set<string>();
  const matchResult = path.match(/:[a-zA-Z_][a-zA-Z0-9_]*/g);
  if (matchResult) {
    for (const match of matchResult) {
      dynamicParams.add(match.slice(1));
    }
  }

  const pathParams = new Set([
    ...(endpoint.pathParams || []),
    ...dynamicParams,
  ]);
  for (const parameter of pathParams) {
    const parameterValue = args[parameter];
    if (parameterValue !== undefined && parameterValue !== null) {
      path = path.replace(
        `:${parameter}`,
        encodeURIComponent(String(parameterValue)),
      );
    }
  }

  const params = new URLSearchParams();

  const queryParams = endpoint.queryParams || [];
  for (const key of queryParams) {
    const value = args[key];
    if (value !== undefined && value !== null && value !== "") {
      params.set(key, String(value));
    }
  }

  if (args.fields) {
    const fieldsString = Array.isArray(args.fields)
      ? args.fields.join(",")
      : String(args.fields);
    params.set("fields", fieldsString);
  }

  const queryString = params.toString();
  return `${TOOLS_SERVICE_URL}${path}${queryString ? `?${queryString}` : ""}`;
}

export const ARG_REMAPS: Record<string, Record<string, string>> = {
  search_events: { query: "q" },
  search_products: { query: "q" },
};

/**
 * Classify a read_url failure into a stable error class plus the guidance the
 * model should follow. Classes mirror the telemetry grouping: bot_blocked
 * (401/403), not_found (404/410), server_error (5xx), timeout, network
 * (DNS/connection), other.
 */
export function classifyReadUrlError(errorText: string): {
  kind: string;
  guidance: string;
} {
  const text = errorText.toLowerCase();
  if (/\b(401|403)\b/.test(text)) {
    return {
      kind: "bot_blocked",
      guidance:
        "this site blocks automated fetchers. Do not retry this URL; try scrape_url or read_web_page, or use another source.",
    };
  }
  if (/\b(404|410)\b/.test(text)) {
    return {
      kind: "not_found",
      guidance:
        "the page does not exist at this address. Do not retry this URL; verify the address or use search_web to find a current source.",
    };
  }
  if (/\b5\d\d\b/.test(text) || /api returned 5/.test(text)) {
    return {
      kind: "server_error",
      guidance:
        "the origin server failed. You may retry once later, or use another source.",
    };
  }
  if (/timed?\s?out|timeout|etimedout|econnaborted/.test(text)) {
    return {
      kind: "timeout",
      guidance:
        "the fetch timed out. Retry once, or use another source.",
    };
  }
  if (/failed to reach api|econnrefused|enotfound|dns|getaddrinfo/.test(text)) {
    return {
      kind: "network",
      guidance:
        "the host could not be reached (DNS or connection failure). Check the URL or use another source.",
    };
  }
  return {
    kind: "other",
    guidance: "Use another source or try again later.",
  };
}

/** Apply the tool's legacy argument aliases (`ARG_REMAPS`) without mutating the caller's object. */
function resolveRemappedArgs(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const remaps = ARG_REMAPS[name as keyof typeof ARG_REMAPS];
  if (!remaps) return args;
  const resolvedArgs = { ...args };
  for (const [from, to] of Object.entries(remaps)) {
    if (resolvedArgs[from] !== undefined) {
      resolvedArgs[to] = resolvedArgs[from];
      delete resolvedArgs[from];
    }
  }
  return resolvedArgs;
}

/** Redirect file paths into the session's worktree and pin the tools-api override header. */
function applyWorktreePathOverrides(
  body: Record<string, unknown>,
  contextHeaders: Record<string, string>,
  worktreeState: WorktreeState,
): void {
  const rewritePath = (provider: unknown): unknown => {
    if (typeof provider !== "string") return provider;
    if (provider.startsWith(worktreeState.originalRoot)) {
      return (
        worktreeState.worktreePath +
        provider.slice(worktreeState.originalRoot.length)
      );
    }
    return provider;
  };

  // Rewrite common path fields used by file/git/shell tools
  if (body.path) body.path = rewritePath(body.path);
  if (body.filePath) body.filePath = rewritePath(body.filePath);
  if (body.oldPath) body.oldPath = rewritePath(body.oldPath);
  if (body.newPath) body.newPath = rewritePath(body.newPath);
  if (body.cwd) body.cwd = rewritePath(body.cwd);
  if (body.directory) body.directory = rewritePath(body.directory);

  // Inject workspace override header so tools-api sandbox validation passes
  contextHeaders["X-Workspace-Override"] = worktreeState.worktreePath;
}

async function executeToolGeneric(
  name: string,
  args: Record<string, unknown> = {},
  context: ToolExecutionContext = {},
) {
  const schema = toolMap.get(name);
  if (!schema || !schema.endpoint) {
    return { error: `Unknown tool: ${name}` };
  }

  const resolvedArgs = resolveRemappedArgs(name, args);

  // Build caller-context headers for tools-api telemetry
  const contextHeaders = buildContextHeaders(context);

  // Body-carrying methods send args as JSON body
  const bodyMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);
  if (schema.endpoint.method && bodyMethods.has(schema.endpoint.method)) {
    const url = buildUrlFromEndpoint(schema.endpoint, resolvedArgs).split(
      "?",
    )[0];
    // Inject trusted session context into body — the model's args never
    // include these fields (they're stripped from schemas), so they can
    // only come from the orchestrator's session context.
    const body: Record<string, unknown> = { ...resolvedArgs };
    if (context.project) body.project = context.project;
    if (context.agent) body.agent = context.agent;
    if (context.username) body.username = context.username;

    // Worktree path rewriting — redirect file paths to the worktree directory
    // when the session has an active worktree.
    if (context.agentConversationId && activeWorktrees.has(context.agentConversationId)) {
      const worktreeState = activeWorktrees.get(context.agentConversationId)!;
      applyWorktreePathOverrides(body, contextHeaders, worktreeState);
    }

    return fetchJsonWithBody(
      url,
      schema.endpoint.method,
      body,
      contextHeaders,
      context.signal,
    );
  }

  const url = buildUrlFromEndpoint(schema.endpoint, resolvedArgs);
  return fetchJson(url, contextHeaders, context.signal);
}

const MUSIC_VALID_ACTIONS = [
  "search_artists",
  "artist",
  "search_albums",
  "album",
  "search_tracks",
] as const;

const MUSIC_SEARCH_PATHS: Record<
  "search_artists" | "search_albums" | "search_tracks",
  string
> = {
  search_artists: "/knowledge/music/artists/search",
  search_albums: "/knowledge/music/albums/search",
  search_tracks: "/knowledge/music/tracks/search",
};

const MUSIC_MBID_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildGetMusicLookupUrl(
  base: string,
  action: "artist" | "album",
  rawMbid: unknown,
): { url: string } | { error: string } {
  const mbid = typeof rawMbid === "string" ? rawMbid.trim() : "";
  if (!MUSIC_MBID_UUID_RE.test(mbid)) {
    return {
      error: `get_music action '${action}' requires 'mbid' as a bare UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx); received ${mbid ? JSON.stringify(mbid) : "empty value"}.`,
    };
  }
  const resource = action === "artist" ? "artists" : "albums";
  return { url: `${base}/knowledge/music/${resource}/${encodeURIComponent(mbid)}` };
}

function buildGetMusicSearchUrl(
  base: string,
  action: "search_artists" | "search_albums" | "search_tracks",
  args: Record<string, unknown>,
): { url: string } | { error: string } {
  const q = typeof args.q === "string" ? args.q.trim() : "";
  if (!q) {
    return {
      error: `get_music action '${action}' requires a non-empty 'q' query parameter.`,
    };
  }
  const params = new URLSearchParams({ q });
  const artist = typeof args.artist === "string" ? args.artist.trim() : "";
  if (action !== "search_artists" && artist) {
    params.set("artist", artist);
  }
  const limit = args.limit === undefined || args.limit === null ? "" : String(args.limit).trim();
  if (limit) {
    params.set("limit", limit);
  }
  return { url: `${base}${MUSIC_SEARCH_PATHS[action]}?${params.toString()}` };
}

function buildGetMusicSubRouteUrl(
  args: Record<string, unknown>,
): { url: string } | { error: string } {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  const base = String(TOOLS_SERVICE_URL).replace(/\/+$/, "");

  if (action === "artist" || action === "album") {
    return buildGetMusicLookupUrl(base, action, args.mbid);
  }
  if (
    action === "search_artists" ||
    action === "search_albums" ||
    action === "search_tracks"
  ) {
    return buildGetMusicSearchUrl(base, action, args);
  }

  return {
    error: `get_music requires a valid 'action' (${MUSIC_VALID_ACTIONS.join(", ")}); received ${action ? JSON.stringify(action) : "empty value"}.`,
  };
}

/**
 * Build X-context headers from the caller context object.
 * These are consumed by tools-api's ToolCallLoggerMiddleware.

 */
function buildContextHeaders(
  context: ToolExecutionContext = {},
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (context.project) headers["X-Project"] = context.project;
  if (context.username) headers["X-Username"] = context.username;
  if (context.agent) headers["X-Agent"] = context.agent;
  if (context.requestId) headers["X-Request-Id"] = context.requestId;
  if (context.traceId) headers["X-Trace-Id"] = context.traceId;
  if (context.agentConversationId)
    headers["X-Agent-Conversation-Id"] = context.agentConversationId;
  if (context.conversationId)
    headers["X-Conversation-Id"] = context.conversationId;
  if (context.iteration !== undefined && context.iteration !== null)
    headers["X-Iteration"] = String(context.iteration);
  // Multi-workspace: when the user has selected a non-default workspace root,
  // send it to tools-api so file/git/shell tools resolve within it.
  if (context.workspaceRoot)
    headers["X-Workspace-Root"] = context.workspaceRoot;
  if (context.enabledTools && Array.isArray(context.enabledTools)) {
    headers["X-Enabled-Tools"] = context.enabledTools.join(",");
  }
  if (context._providerName) headers["X-Provider"] = context._providerName;
  if (context._resolvedModel) headers["X-Model"] = context._resolvedModel;
  return headers;
}

async function fetchJson(
  url: string,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal,
) {
  try {
    const response = await fetch(url, {
      headers: { ...extraHeaders },
      ...(signal && { signal }),
    });
    if (!response.ok) return await errorFromResponse(response);
    return await response.json();
  } catch (error: unknown) {
    if (error instanceof Error && error.name === "AbortError") {
      return { error: "Tool execution aborted" };
    }
    return { error: `Failed to reach API: ${getErrorMessage(error)}` };
  }
}

/** A refused tools-service call as `{ error }`: the service's own error text, else the status line. */
async function errorFromResponse(response: Response): Promise<{ error: unknown }> {
  try {
    const errorBody = (await response.json()) as Record<string, unknown>;
    return {
      error:
        errorBody.error ||
        `API returned ${response.status}: ${response.statusText}`,
    };
  } catch {
    return {
      error: `API returned ${response.status}: ${response.statusText}`,
    };
  }
}

async function fetchJsonWithBody(
  url: string,
  method: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal,
) {
  try {
    const response = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify(body),
      ...(signal && { signal }),
    });
    if (!response.ok) return await errorFromResponse(response);
    return await response.json();
  } catch (error: unknown) {
    if (error instanceof Error && error.name === "AbortError") {
      return { error: "Tool execution aborted" };
    }
    return { error: `Failed to reach API: ${getErrorMessage(error)}` };
  }
}

// ────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────
// Orchestrator Tool Schemas — Prism-local, not routed to tools-api
// ────────────────────────────────────────────────────────────

/**
 * Dynamically builds the `agent` parameter description for the
 * create_team schema by reading all registered persona IDs from
 * the AgentPersonaRegistry. This avoids hard-coding persona names
 * like "Lupos" or "Coding" which caused the LLM to misuse the field.
 */
function buildAgentParameterDescription(locale?: string): string {
  const activeLocale = locale || PromptLocaleService.getDefaultLocale();
  const registeredAgents = AgentPersonaRegistry.list();
  const agentNames = registeredAgents
    .map((entry) => `'${entry.name}'`)
    .join(", ");

  if (agentNames) {
    return PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.memberAgent", {
      agentNames,
    });
  }

  return PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.memberAgentDefault");
}

/** Normalize any configured topology to one of the four labelled defaults. */
function normalizeOrchestratorTopology(defaultTopology: string): string {
  if (defaultTopology === TOPOLOGIES.PEER_TO_PEER) {
    return TOPOLOGIES.PEER_TO_PEER;
  }
  if (defaultTopology === TOPOLOGIES.SEQUENTIAL) {
    return TOPOLOGIES.SEQUENTIAL;
  }
  if (defaultTopology === TOPOLOGIES.HIERARCHICAL_AGGREGATION) {
    return TOPOLOGIES.HIERARCHICAL_AGGREGATION;
  }
  return TOPOLOGIES.HIERARCHICAL;
}

/** Mark the configured topology in the schema enum descriptions. */
function withDefaultSuffix(value: string, isDefault: boolean): string {
  return isDefault ? `${value} (default)` : value;
}

function buildTopologyPromptNames(defaultTopology: string) {
  const normalizedTopology = normalizeOrchestratorTopology(defaultTopology);
  const isHierarchical = normalizedTopology === TOPOLOGIES.HIERARCHICAL;
  const isHierarchicalAggregation =
    normalizedTopology === TOPOLOGIES.HIERARCHICAL_AGGREGATION;
  const isSequential = normalizedTopology === TOPOLOGIES.SEQUENTIAL;
  const isPeerToPeer = normalizedTopology === TOPOLOGIES.PEER_TO_PEER;
  return {
    hierarchicalLabel: withDefaultSuffix(
      TOPOLOGIES.HIERARCHICAL,
      isHierarchical,
    ),
    hierarchicalAggregationLabel: withDefaultSuffix(
      TOPOLOGIES.HIERARCHICAL_AGGREGATION,
      isHierarchicalAggregation,
    ),
    sequentialLabel: withDefaultSuffix(TOPOLOGIES.SEQUENTIAL, isSequential),
    peerToPeerLabel: withDefaultSuffix(TOPOLOGIES.PEER_TO_PEER, isPeerToPeer),
    tournamentLabel: withDefaultSuffix(
      TOPOLOGIES.TOURNAMENT,
      defaultTopology === TOPOLOGIES.TOURNAMENT,
    ),
    criticLoopLabel: withDefaultSuffix(
      TOPOLOGIES.CRITIC_LOOP,
      defaultTopology === TOPOLOGIES.CRITIC_LOOP,
    ),
    divideAndConquerLabel: withDefaultSuffix(
      TOPOLOGIES.DIVIDE_AND_CONQUER,
      defaultTopology === TOPOLOGIES.DIVIDE_AND_CONQUER,
    ),
    mctsLabel: withDefaultSuffix(
      TOPOLOGIES.MCTS,
      defaultTopology === TOPOLOGIES.MCTS,
    ),
    hierarchicalDesc: withDefaultSuffix("'hierarchical'", isHierarchical),
    hierarchicalAggregationDesc: withDefaultSuffix(
      "'hierarchical_aggregation'",
      isHierarchicalAggregation,
    ),
    sequentialDesc: withDefaultSuffix("'sequential'", isSequential),
    peerToPeerDesc: withDefaultSuffix("'peer_to_peer'", isPeerToPeer),
    tournamentDesc: withDefaultSuffix(
      "'tournament'",
      defaultTopology === TOPOLOGIES.TOURNAMENT,
    ),
    criticLoopDesc: withDefaultSuffix(
      "'critic_loop'",
      defaultTopology === TOPOLOGIES.CRITIC_LOOP,
    ),
    divideAndConquerDesc: withDefaultSuffix(
      "'divide_and_conquer'",
      defaultTopology === TOPOLOGIES.DIVIDE_AND_CONQUER,
    ),
    mctsDesc: withDefaultSuffix("'mcts'", defaultTopology === TOPOLOGIES.MCTS),
  };
}

function getOrchestratorToolSchemas(
  defaultTopology: string = DEFAULT_TOPOLOGY,
  locale?: string,
) {
  const activeLocale = locale || PromptLocaleService.getDefaultLocale();
  const {
    hierarchicalLabel,
    hierarchicalAggregationLabel,
    sequentialLabel,
    peerToPeerLabel,
    tournamentLabel,
    criticLoopLabel,
    divideAndConquerLabel,
    mctsLabel,
    hierarchicalDesc,
    hierarchicalAggregationDesc,
    sequentialDesc,
    peerToPeerDesc,
    tournamentDesc,
    criticLoopDesc,
    divideAndConquerDesc,
    mctsDesc,
  } = buildTopologyPromptNames(defaultTopology);

  return [
    {
      name: TOOL_NAMES.CREATE_SUBAGENT,
      emoji: ["👥", "🤖"],
      description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.description", {
        hierarchicalDesc,
        hierarchicalAggregationDesc,
        sequentialDesc,
        peerToPeerDesc,
        tournamentDesc,
        criticLoopDesc,
        divideAndConquerDesc,
        mctsDesc,
      }),
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.name"),
          },
          topology: {
            type: "string",
            enum: [
              TOPOLOGIES.HIERARCHICAL,
              TOPOLOGIES.HIERARCHICAL_AGGREGATION,
              TOPOLOGIES.SEQUENTIAL,
              TOPOLOGIES.PEER_TO_PEER,
              TOPOLOGIES.TOURNAMENT,
              TOPOLOGIES.CRITIC_LOOP,
              TOPOLOGIES.DIVIDE_AND_CONQUER,
              TOPOLOGIES.MCTS,
            ],
            description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.topology", {
              hierarchicalLabel,
              hierarchicalAggregationLabel,
              sequentialLabel,
              peerToPeerLabel,
              tournamentLabel,
              criticLoopLabel,
              divideAndConquerLabel,
              mctsLabel,
            }),
          },
          topologyConfig: {
            type: "object",
            description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.topologyConfig"),
            properties: {
              actorCount: {
                type: "integer",
                description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.actorCount"),
              },
              maxRounds: {
                type: "integer",
                description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.maxRounds"),
              },
              branchFactor: {
                type: "integer",
                description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.branchFactor"),
              },
              maxDepth: {
                type: "integer",
                description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.maxDepth"),
              },
              maxSubtasks: {
                type: "integer",
                description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.maxSubtasks"),
              },
            },
          },
          members: {
            type: "array",
            maxItems: 10,
            description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.members"),
            items: {
              type: "object",
              properties: {
                description: {
                  type: "string",
                  description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.memberDescription"),
                },
                prompt: {
                  type: "string",
                  description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.memberPrompt"),
                },
                files: {
                  type: "array",
                  items: { type: "string" },
                  description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.memberFiles"),
                },
                model: {
                  type: "string",
                  description: PromptLocaleService.get(activeLocale, "orchestrator.tools.create_team.parameters.memberModel"),
                },
                agent: {
                  type: "string",
                  description: buildAgentParameterDescription(activeLocale),
                },
              },
              required: ["description", "prompt"],
            },
          },
        },
        required: ["name", "members"],
      },
    },
    {
      name: TOOL_NAMES.SEND_SUBAGENT_MESSAGE,
      emoji: ["💬", "📤"],
      description: PromptLocaleService.get(activeLocale, "orchestrator.tools.send_message.description"),
      parameters: {
        type: "object",
        properties: {
          to: {
            type: "string",
            description: PromptLocaleService.get(activeLocale, "orchestrator.tools.send_message.parameters.to"),
          },
          message: {
            type: "string",
            description: PromptLocaleService.get(activeLocale, "orchestrator.tools.send_message.parameters.message"),
          },
        },
        required: ["to", "message"],
      },
    },
    {
      name: TOOL_NAMES.STOP_SUBAGENT,
      emoji: ["⏹️", "🤖"],
      description: PromptLocaleService.get(activeLocale, "orchestrator.tools.stop_agent.description"),
      parameters: {
        type: "object",
        properties: {
          agent_id: {
            type: "string",
            description: PromptLocaleService.get(activeLocale, "orchestrator.tools.stop_agent.parameters.agent_id"),
          },
        },
        required: ["agent_id"],
      },
    },
    {
      name: TOOL_NAMES.GET_SUBAGENT_OUTPUT,
      emoji: ["📥", "🤖"],
      description: PromptLocaleService.get(activeLocale, "orchestrator.tools.get_task_output.description"),
      parameters: {
        type: "object",
        properties: {
          agent_id: {
            type: "string",
            description: PromptLocaleService.get(activeLocale, "orchestrator.tools.get_task_output.parameters.agent_id"),
          },
        },
        required: ["agent_id"],
      },
    },
    {
      name: TOOL_NAMES.DELETE_SUBAGENTS,
      emoji: ["🗑️", "👥"],
      description: PromptLocaleService.get(activeLocale, "orchestrator.tools.delete_team.description"),
      parameters: {
        type: "object",
        properties: {
          teamName: {
            type: "string",
            description: PromptLocaleService.get(activeLocale, "orchestrator.tools.delete_team.parameters.teamName"),
          },
        },
        required: ["teamName"],
      },
    },
  ];
}

type StreamChunkHandler = (
  event: string,
  data: string | null,
  meta?: Record<string, unknown>,
) => void;

interface StreamingSseEvent {
  event: string;
  data: string | null;
  success?: boolean;
  exitCode?: number | null;
  executionTimeMs?: number;
  timedOut?: boolean;
  /** /agentic/command/stream: the caller disconnected and the command was killed. */
  aborted?: boolean;
  error?: string;
  [key: string]: unknown;
}

interface StreamChunkState {
  finalResult: Record<string, unknown> | null;
  stdoutChunks: string[];
  stderrChunks: string[];
}

/** Wire a session abort signal into the per-call controller (timeout owns the other direction). */
function linkSessionAbort(
  controller: AbortController,
  sessionSignal: AbortSignal | undefined,
): void {
  // If session signal exists, abort the local controller when session aborts
  if (sessionSignal && !sessionSignal.aborted) {
    const onSessionAbort = () => controller.abort();
    sessionSignal.addEventListener("abort", onSessionAbort, {
      once: true,
    });
    // Clean up listener when controller aborts from timeout (not session)
    controller.signal.addEventListener(
      "abort",
      () => {
        sessionSignal.removeEventListener("abort", onSessionAbort);
      },
      { once: true },
    );
  } else if (sessionSignal?.aborted) {
    controller.abort();
  }
}

function applyStreamEvent(
  event: StreamingSseEvent,
  state: StreamChunkState,
  onChunk: StreamChunkHandler | null,
): void {
  if (event.event === "stdout") {
    state.stdoutChunks.push(event.data || "");
    onChunk?.(event.event, event.data);
  } else if (event.event === "stderr") {
    state.stderrChunks.push(event.data || "");
    onChunk?.(event.event, event.data);
  } else if (event.event === "exit") {
    const finalResult = {
      success: event.success,
      stdout: state.stdoutChunks.join(""),
      stderr: state.stderrChunks.join(""),
      exitCode: event.exitCode,
      executionTimeMs: event.executionTimeMs,
      timedOut: event.timedOut || false,
      ...(event.aborted === true && { aborted: true }),
      ...(event.error && { error: event.error }),
    };
    state.finalResult = finalResult;
    onChunk?.("exit", null, finalResult);
  } else if (event.event === "start") {
    onChunk?.("start", null, event);
  }
}

/** Parse the SSE body — accumulate stdout/stderr so the final result keeps the full output. */
async function consumeToolStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: StreamChunkState,
  onChunk: StreamChunkHandler | null,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || ""; // keep incomplete line in buffer

    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      try {
        applyStreamEvent(
          JSON.parse(line.slice(6)) as StreamingSseEvent,
          state,
          onChunk,
        );
      } catch {
        // Skip malformed SSE lines
      }
    }
  }
}

/** If we never got an exit event, return accumulated output anyway. */
function finalizeStreamResult(
  state: StreamChunkState,
): Record<string, unknown> {
  if (
    !state.finalResult &&
    (state.stdoutChunks.length > 0 || state.stderrChunks.length > 0)
  ) {
    state.finalResult = {
      success: false,
      stdout: state.stdoutChunks.join(""),
      stderr: state.stderrChunks.join(""),
      exitCode: null,
      error: "Stream ended without exit event",
    };
  }
  return state.finalResult || { error: "Stream ended without exit event" };
}

function contentQualityField(extracted: { contentQuality?: string }): { content_quality?: string } {
  return extracted.contentQuality ? { content_quality: extracted.contentQuality } : {};
}

export default class ToolOrchestratorService {
  /**
   * Ensure tool schemas are loaded from tools-api.
   * No-op if already initialized; fetches on-demand otherwise.
   * Eliminates boot-order dependency between prism and tools-api.
   */
  static async ensureSchemas(locale?: string) {
    if (!initialized) {
      if (schemaFetchInFlight) {
        // The module-load fetch (or another caller's) is still running: wait for it, or the
        // caller reads an empty catalog (documentation chapter 13 §4.B6).
        await schemaFetchInFlight;
      } else if (Date.now() - lastFetchAttemptTime > 30000) {
        logger.info("[ToolOrchestrator] Schemas not loaded — fetching on-demand");
        await startSchemaFetch();
      }
    }
    if (locale && locale !== "en" && !localizedClientSchemasCache.has(locale)) {
      await fetchSchemasForLocale(locale);
    }
  }

  /** AI-clean schemas (no endpoint/domain/dataSource) — for LLM tool arrays */
  static getToolSchemas(defaultTopology?: string, locale?: string) {
    const localeAISchemas = (locale && locale !== "en" && localizedAISchemasCache.has(locale))
      ? localizedAISchemasCache.get(locale)!
      : cachedAISchemas;

    const activeLocale = locale
      || (typeof SettingsService.getCached === "function"
        ? SettingsService.getCached().agents?.locale || "en"
        : "en");

    return [
      ...localeAISchemas,

      ...getOrchestratorToolSchemas(defaultTopology, activeLocale),
    ];
  }

  /** Client-facing schemas (with domain/domainKey/dataSource, no endpoint) — for Prism Client UI */
  static getClientToolSchemas(defaultTopology?: string, locale?: string): ToolSchemaFull[] {
    if (isResolvingClientSchemas) {
      // Break recursion cycle when internal tool getters
      return cachedClientSchemas;
    }
    isResolvingClientSchemas = true;
    try {
      // Reverse map: display name → domainKey (e.g. "Core Harness Tools" → "core_harness")
      const domainDisplayNameToKey = new Map<string, string>();
      for (const entry of Object.values(DOMAINS)) {
        if (!domainDisplayNameToKey.has(entry.displayName)) {
          domainDisplayNameToKey.set(entry.displayName, entry.key);
        }
      }
      const resolveDomainKey = (domain: string) =>
        domainDisplayNameToKey.get(domain) ||
        domain
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_|_$/g, "");

      const activeLocale = locale
        || (typeof SettingsService.getCached === "function"
          ? SettingsService.getCached().agents?.locale || "en"
          : "en");

      // Orchestrator tools are Prism-local — add domain metadata for UI grouping
      const orchestratorClient = getOrchestratorToolSchemas(
        defaultTopology,
        activeLocale,
      ).map((tool) => ({
        ...tool,
        domain: DOMAINS.CORE_ORCHESTRATOR.displayName,
        domainKey: "core_orchestrator",
        system: true,
      }));

      // Read-only: the orchestrator tools are appended to the result below, never to the cache.
      const localeClientSchemas = (activeLocale && activeLocale !== "en" && localizedClientSchemasCache.has(activeLocale))
        ? localizedClientSchemasCache.get(activeLocale)!
        : cachedClientSchemas;

      const clientSchemasEnriched = localeClientSchemas.map((tool) => ({
        ...tool,
        domainKey:
          (tool.domainKey as string) ||
          resolveDomainKey(tool.domain || "Other"),
        system: isCoreDomain(tool.domain || ""),
        ...(TOOL_INPUT_MODALITIES[tool.name] && {
          inputModalities: [...TOOL_INPUT_MODALITIES[tool.name]],
        }),
      }));

      // Kept for its side effect: loads and caches the local MCP tool schemas.
      ToolOrchestratorService.getMCPToolSchemas();

      return [
        ...clientSchemasEnriched,
        ...orchestratorClient,

      ];
    } finally {
      isResolvingClientSchemas = false;
    }
  }

  /** Workspace root paths from tools-api (single source of truth) */
  static getWorkspaceRoots() {
    return cachedWorkspaceRoots;
  }

  /** Primary workspace root (first entry) */
  static getWorkspaceRoot() {
    return cachedWorkspaceRoots[0] || null;
  }

  /** Static roots from config.js (immutable, for "pinned" UI distinction) */
  static getStaticRoots() {
    return [...cachedStaticRoots];
  }

  /**
   * Check if any workspace agent is currently connected to tools-api.
   * Mirrors the same `/admin/config` → `agents[].roots` check used by
   * `GET /workspaces` to set `isAgentServed` on the client.
   */
  static async isWorkspaceAgentConnected(): Promise<boolean> {
    try {
      const configResponse = await fetch(`${TOOLS_SERVICE_URL}/admin/config`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!configResponse.ok) return false;
      const config = (await configResponse.json()) as ToolsApiConfig & {
        agents?: { roots?: string[] }[];
      };
      const agents = config.agents || [];
      for (const agent of agents) {
        if (agent.roots && agent.roots.length > 0) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /** Re-fetch workspace roots from tools-api config */
  static async refreshWorkspaceRoots() {
    try {
      const configResponse = await fetch(`${TOOLS_SERVICE_URL}/admin/config`, {
        signal: AbortSignal.timeout(TOOL_CONFIG_FETCH_TIMEOUT_MS),
      });
      if (configResponse.ok) {
        const config = (await configResponse.json()) as ToolsApiConfig;
        if (Array.isArray(config.workspaceRoots)) {
          cachedWorkspaceRoots = config.workspaceRoots;
        }
        if (Array.isArray(config.staticRoots)) {
          cachedStaticRoots = config.staticRoots;
        }
      }
    } catch (error: unknown) {
      logger.warn(
        `[ToolOrchestrator] refreshWorkspaceRoots failed: ${getErrorMessage(error)}`,
      );
    }
  }
  static async updateWorkspaceRoots(roots: string[]) {
    const response = await fetch(
      `${TOOLS_SERVICE_URL}/admin/config/workspaces`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roots }),
        signal: AbortSignal.timeout(TOOL_WORKSPACE_UPDATE_TIMEOUT_MS),
      },
    );
    const result = (await response.json()) as ToolsApiConfig & {
      error?: string;
    };
    if (!response.ok)
      throw new Error(result.error || "Failed to update workspace roots");

    // Refresh local cache
    if (Array.isArray(result.workspaceRoots)) {
      cachedWorkspaceRoots = result.workspaceRoots;
    }
    if (Array.isArray(result.staticRoots)) {
      cachedStaticRoots = result.staticRoots;
    }
    return result;
  }
  static async validateWorkspacePath(path: string) {
    const response = await fetch(
      `${TOOLS_SERVICE_URL}/admin/config/workspaces/validate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
        signal: AbortSignal.timeout(TOOL_WORKSPACE_VALIDATE_TIMEOUT_MS),
      },
    );
    return response.json();
  }

  /**
   * Get the effective workspace root for a session.
   * Returns the worktree path if the session is in an isolated worktree,
   * or the normal workspace root otherwise.


   */
  static getEffectiveWorkspaceRoot(agentConversationId: string | null | undefined) {
    if (agentConversationId && activeWorktrees.has(agentConversationId)) {
      return activeWorktrees.get(agentConversationId)!.worktreePath;
    }
    return cachedWorkspaceRoots[0] || null;
  }
  static getWorktreeState(agentConversationId: string | null | undefined) {
    if (!agentConversationId) return null;
    return activeWorktrees.get(agentConversationId) || null;
  }

  static getToolEmoji(toolName: string): string | null {
    const schema = toolMap.get(toolName);
    if (schema?.emoji) return schema.emoji as string;

    // Check internal / orchestrator tools
    const localEmojis: Record<string, string | [string, string]> = {
      enter_plan_mode: ["📝", "🧠"],
      exit_plan_mode: ["🚀", "🧠"],
      create_skill: ["🪄", "🛠️"],
      execute_skill: ["⚡", "🪄"],
      list_skills: ["📋", "🪄"],
      delete_skill: ["🗑️", "🪄"],
      enter_worktree: ["🌳", "💻"],
      exit_worktree: ["🚪", "🌳"],
      write_todo: ["📝", "📌"],
      summarize_conversation: ["💬", "📝"],
      ask_user: ["💬", "❓"],
      list_mcp_resources: ["🔌", "📋"],
      read_mcp_resource: ["🔌", "📄"],
      authenticate_mcp_server: ["🔌", "🔐"],
      set_timer: ["⏰", "⏳"],
      list_timers: ["⏱️", "📋"],
      cancel_timer: ["⏰", "❌"],
      create_cron_job: ["📅", "🔔"],
      list_cron_jobs: ["📅", "📋"],
      delete_cron_job: ["📅", "❌"],
      create_team: ["👥", "🤖"],
      send_message: ["💬", "📤"],
      stop_agent: ["⏹️", "🤖"],
      get_task_output: ["📥", "🤖"],
      delete_team: ["🗑️", "👥"],
    };
    const emojiValue = localEmojis[toolName];
    if (emojiValue) {
      if (Array.isArray(emojiValue)) {
        return emojiValue[0];
      }
      return emojiValue;
    }
    return null;
  }

  static getToolFields(toolName: string) {
    const tool = cachedAISchemas.find((tool) => tool.name === toolName);
    if (!tool) return null;
    const params = tool.parameters as Record<string, unknown> | undefined;
    const props = params?.properties as
      | Record<string, Record<string, unknown>>
      | undefined;
    return (props?.fields?.items as Record<string, unknown>)?.enum || null;
  }

  static async checkApiHealth() {
    const toolNames = cachedSchemas.map((tool) => tool.name);

    let online = false;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        TOOL_API_HEALTH_TIMEOUT_MS,
      );
      const response = await fetch(`${TOOLS_SERVICE_URL}/health`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      online = response.ok;
    } catch {
      online = false;
    }

    const apiStatus = { [TOOLS_SERVICE_URL as string]: online };

    const offline = new Set();
    if (!online) {
      for (const name of toolNames) {
        offline.add(name);
      }
    }

    return { offline, apiStatus };
  }

  static async refreshSchemas() {
    await fetchSchemas();
    return cachedSchemas.length;
  }

  static isInitialized() {
    return initialized;
  }

  private static findLastUserMessageWithImages(messages?: ConversationMessage[]) {
    if (!messages) return null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === "user" && Array.isArray(message.images) && message.images.length > 0) {
        return message;
      }
    }
    return null;
  }

  private static injectGenerateImageReferenceImages(
    args: Record<string, unknown>,
    messages?: ConversationMessage[],
  ): Record<string, unknown> {
    const message = ToolOrchestratorService.findLastUserMessageWithImages(messages);
    if (!message || !message.images) return args;

    const referenceImages: string[] = [];
    logger.info(
      `[ToolOrchestrator] generate_image: found ${message.images.length} image(s) on last user message`,
    );
    for (const image of message.images) {
      if (typeof image === "string" && (image.startsWith("http://") || image.startsWith("https://"))) {
        referenceImages.push(image);
        logger.info(`[ToolOrchestrator] generate_image: accepted HTTP image ref (${image.substring(0, 80)}...)`);
      } else if (typeof image === "string" && image.startsWith("data:")) {
        referenceImages.push(image);
        logger.info(`[ToolOrchestrator] generate_image: accepted base64 data URL (${(image.length / 1024).toFixed(0)} KB)`);
      } else {
        logger.warn(`[ToolOrchestrator] generate_image: REJECTED image ref (type=${typeof image}, prefix=${String(image).substring(0, 30)})`);
      }
    }
    if (referenceImages.length > 0) {
      logger.info(`[ToolOrchestrator] generate_image: injecting ${referenceImages.length} reference image(s) into tool args`);
      return { ...args, referenceImages };
    }
    logger.info(`[ToolOrchestrator] generate_image: no reference images found in conversation`);
    return args;
  }

  private static injectImageInputFromMessages(
    name: string,
    args: Record<string, unknown>,
    messages?: ConversationMessage[],
  ): Record<string, unknown> {
    const message = ToolOrchestratorService.findLastUserMessageWithImages(messages);
    if (!message || !message.images) return args;
    const firstImage = message.images[0];
    if (typeof firstImage === "string" && (firstImage.startsWith("http") || firstImage.startsWith("data:"))) {
      logger.info(
        `[ToolOrchestrator] ${name}: injecting conversation image as 'input' (${firstImage.startsWith("data:") ? `${(firstImage.length / 1024).toFixed(0)} KB base64` : firstImage.substring(0, 80)})`,
      );
      return { ...args, input: firstImage };
    }
    return args;
  }

  private static async resolveMinioImageToDataUrl(
    name: string,
    imageReference: string,
  ): Promise<string | null> {
    try {
      const FileService = (await import("./FileService.js")).default;
      const key = FileService.extractKey(imageReference);
      const file = await FileService.getFile(key);
      if (!file) return null;
      const chunks: Buffer[] = [];
      for await (const chunk of file.stream) {
        chunks.push(chunk);
      }
      const buffer = Buffer.concat(chunks);
      const base64 = buffer.toString("base64");
      const resolvedImageUrl = `data:${file.contentType};base64,${base64}`;
      logger.info(
        `[ToolOrchestrator] ${name}: resolved minio ref to data URL image (${(resolvedImageUrl.length / 1024).toFixed(0)} KB)`,
      );
      return resolvedImageUrl;
    } catch (error: unknown) {
      logger.warn(
        `[ToolOrchestrator] ${name}: failed to resolve minio image: ${getErrorMessage(error)}`,
      );
      return null;
    }
  }

  private static async resolveImageReferenceUrl(
    name: string,
    imageReference: string,
  ): Promise<string | null> {
    if (imageReference.startsWith("data:")) {
      logger.info(
        `[ToolOrchestrator] ${name}: using data URL as image (${(imageReference.length / 1024).toFixed(0)} KB)`,
      );
      return imageReference;
    }
    if (imageReference.startsWith("minio://")) {
      return ToolOrchestratorService.resolveMinioImageToDataUrl(name, imageReference);
    }
    if (imageReference.startsWith("http://") || imageReference.startsWith("https://")) {
      logger.info(
        `[ToolOrchestrator] ${name}: using HTTP URL as image (${imageReference.substring(0, 80)})`,
      );
      return imageReference;
    }
    return null;
  }

  private static async injectTextureOrVectorReferenceImage(
    name: string,
    args: Record<string, unknown>,
    messages?: ConversationMessage[],
  ): Promise<Record<string, unknown>> {
    const isThreeDimensionalTextureTool = name === "create_3d_model" || name === "create_3d_scene";
    const isVectorAnimationTool = name === "create_vector_animation";
    if (!isThreeDimensionalTextureTool && !isVectorAnimationTool) return args;

    const message = ToolOrchestratorService.findLastUserMessageWithImages(messages);
    const imageReference = message?.images?.[0];
    if (typeof imageReference !== "string") return args;

    const resolvedImageUrl = await ToolOrchestratorService.resolveImageReferenceUrl(name, imageReference);
    if (!resolvedImageUrl) return args;

    if (isThreeDimensionalTextureTool) {
      logger.info(`[ToolOrchestrator] ${name}: injected referenceTextureUrl into tool args`);
      return { ...args, referenceTextureUrl: resolvedImageUrl };
    }
    logger.info(`[ToolOrchestrator] ${name}: injected referenceImageUrl into tool args`);
    return { ...args, referenceImageUrl: resolvedImageUrl };
  }

  private static async uploadGeneratedImageToMinio(
    name: string,
    result: unknown,
    context: ToolExecutionContext,
  ): Promise<void> {
    const imageResult = result as GenerateImageToolResult;
    if (name !== TOOL_NAMES.GENERATE_IMAGE || !imageResult.image || imageResult.error) return;
    try {
      const FileService = (await import("./FileService.js")).default;
      const image = imageResult.image;
      const dataUrl = `data:${image.mimeType || "image/png"};base64,${image.data}`;
      const { ref } = await FileService.uploadFile(
        dataUrl,
        FILE_CATEGORIES.GENERATIONS,
        context.project || null,
        context.username || null,
      );
      image.minioRef = ref;
    } catch (error: unknown) {
      logger.warn(`[ToolOrchestrator] Image MinIO upload failed: ${getErrorMessage(error)}`);
    }
  }

  private static async uploadBrowserScreenshotToMinio(
    name: string,
    result: unknown,
    context: ToolExecutionContext,
  ): Promise<void> {
    const browserResult = result as BrowserActionToolResult;
    if (name !== TOOL_NAMES.BROWSER_ACTION || !browserResult.screenshot || browserResult.error) return;
    try {
      const FileService = (await import("./FileService.js")).default;
      const dataUrl = `data:${browserResult.mimeType || "image/png"};base64,${browserResult.screenshot}`;
      const { ref } = await FileService.uploadFile(
        dataUrl,
        FILE_CATEGORIES.SCREENSHOTS,
        context.project || null,
        context.username || null,
      );
      browserResult.screenshotRef = ref;
      delete browserResult.screenshot;
    } catch (error: unknown) {
      logger.warn(`[ToolOrchestrator] Screenshot MinIO upload failed: ${getErrorMessage(error)}`);
    }
  }

  static async executeTool(
    name: string,
    args: Record<string, unknown> = {},
    context: ToolExecutionContext = {},
  ) {
    if (ToolOrchestratorService.isTradingToolCall(name, context)) {
      return ToolOrchestratorService.executeTradingTool(name, args, context);
    }

    if (ORCHESTRATOR_ONLY_TOOLS.includes(name)) {
      return ToolOrchestratorService.executeOrchestratorTool(name, args, context);
    }

    if (name.startsWith("mcp__")) {
      return ToolOrchestratorService.executeMCPTool(name, args, context);
    }

    if (name === "read_url") {
      return ToolOrchestratorService.executeReadUrl(args, context);
    }

    if (name === "get_music") {
      return ToolOrchestratorService.executeGetMusic(args, context);
    }

    if (name === "scrape_url") {
      return ToolOrchestratorService.executeWebExtract(args);
    }

    if (name === TOOL_NAMES.SEARCH_WEB || name === "web_search") {
      return ToolOrchestratorService.executeSharedWebSearch(args, context.signal ?? undefined);
    }

    if (name === TOOL_NAMES.GENERATE_IMAGE && context.messages) {
      args = ToolOrchestratorService.injectGenerateImageReferenceImages(args, context.messages);
    }

    if ((name === TOOL_NAMES.CONVERT_IMAGE_TO_ASCII || name === TOOL_NAMES.MANIPULATE_IMAGE) && context.messages) {
      args = ToolOrchestratorService.injectImageInputFromMessages(name, args, context.messages);
    }

    args = await ToolOrchestratorService.injectTextureOrVectorReferenceImage(name, args, context.messages);

    const result = await executeToolGeneric(name, args, context);

    await ToolOrchestratorService.uploadGeneratedImageToMinio(name, result, context);
    await ToolOrchestratorService.uploadBrowserScreenshotToMinio(name, result, context);

    return result;
  }

  /**
   * Execute a orchestrator tool (create_team, send_message, stop_agent).
   * These are Prism-local — they dispatch to OrchestratorService in-process.
   */
  static async executeOrchestratorTool(
    name: string,
    args: Record<string, unknown> = {},
    context: ToolExecutionContext = {},
  ) {
    const { default: OrchestratorService } =
      await import("./OrchestratorService.js");

    // Build orchestratorContext from the loop's context
    const orchestratorContext = {
      project: context.project,
      username: context.username,
      agent: context.agent,
      providerName: context._providerName,
      resolvedModel: context._resolvedModel,
      agentConversationId: context.agentConversationId,
      conversationId: context.conversationId,
      traceId: context.traceId,
      workspaceRoot: context.workspaceRoot || null,

      // Pass the parent's emit so sub-agents can forward live events
      emit: context._emit || null,

      // User-configured max iterations for sub-agents
      maxSubAgentIterations: context._maxSubAgentIterations,

      // Inherit context window size so sub-agents load with the same context
      minContextLength: context._minContextLength,

      // Inherit the exact list of tools enabled in the parent context
      enabledTools: context.enabledTools || null,

      // Topology to use for sub-agent coordination
      topology: context._topology || null,

      // Recursive spawning depth tracking — propagated from parent context
      recursionDepth: context._recursionDepth ?? 0,
      maxRecursionDepth: context._maxRecursionDepth,

      // Inherit parent's thinking/reasoning settings so sub-agents use the same mode
      thinkingEnabled: context._thinkingEnabled,
      reasoningEffort: context._reasoningEffort,
      thinkingBudget: context._thinkingBudget,

      // Sub-agents run under the parent's policies: a parent DENY binds them.
      policies: context._policies,
    };

    switch (name) {
      case TOOL_NAMES.CREATE_SUBAGENT:
        return OrchestratorService.createTeam(
          args as { name: string; members: TeamMember[]; topology?: string },
          orchestratorContext as OrchestratorContext,
        );

      case TOOL_NAMES.SEND_SUBAGENT_MESSAGE:
        return OrchestratorService.sendMessage(
          args.to as string,
          args.message as string,
          orchestratorContext as OrchestratorContext,
        );

      case TOOL_NAMES.STOP_SUBAGENT:
        return OrchestratorService.stopAgent(args.agent_id as string);

      case TOOL_NAMES.GET_SUBAGENT_OUTPUT:
        return OrchestratorService.getTaskOutput(args.agent_id as string);

      case TOOL_NAMES.DELETE_SUBAGENTS:
        return OrchestratorService.deleteTeam(
          args.teamName as string,
          orchestratorContext as OrchestratorContext,
        );

      default:
        return { error: `Unknown orchestrator tool: ${name}` };
    }
  }

  /**
   * Execute a tool from this service's own local catalog, addressed by its
   * MCP-namespaced name (mcp__lazy-agent-service__<tool>). No MCP transport
   * is involved — the LocalToolRouter routes widget / html_notes / canvas
   * tools to HTML-Notes and everything else to the Python bridge.
   */
  static async executeMCPTool(
    fullName: string,
    args: Record<string, unknown> = {},
    context: ToolExecutionContext = {},
  ) {
    if (!fullName.startsWith(LOCAL_MCP_PREFIX)) {
      return { error: `Unknown MCP tool "${fullName}". Only ${LOCAL_MCP_PREFIX}* tools are available.` };
    }
    const { routeLocalTool } = await import("./LocalToolRouter.js");
    try {
      return await routeLocalTool(fullName, args, {
        agentName: context.agent || context.username || undefined,
        cycleId:
          context.agentConversationId || context.conversationId || undefined,
      });
    } catch (error: unknown) {
      return { error: getErrorMessage(error) };
    }
  }

  /**
   * `get_music`, routed directly to tools-service's MusicBrainz sub-routes
   * (`/knowledge/music/...`) instead of `/knowledge/music?action=...` whose
   * `dispatchToRoute` masks Express 5 `next(err)` failures as 404 "Route not
   * found" (tools-service is read-only for us). Validates `action`, bare UUID
   * `mbid`, and non-empty `q` locally, and turns `MusicBrainz API error <code>`
   * responses into actionable guidance.
   */
  static async executeGetMusic(
    args: Record<string, unknown> = {},
    context: ToolExecutionContext = {},
  ) {
    const resolvedArgs = resolveRemappedArgs("get_music", args);
    const built = buildGetMusicSubRouteUrl(resolvedArgs);
    if ("error" in built) {
      return { error: built.error };
    }
    const rawResult = await fetchJson(
      built.url,
      buildContextHeaders(context),
      context.signal,
    );
    if (!rawResult || typeof rawResult !== "object" || Array.isArray(rawResult)) {
      return rawResult;
    }
    const result = rawResult as Record<string, unknown>;
    const errorText = typeof result.error === "string" ? result.error : "";
    if (!errorText) return result;
    const status = /^MusicBrainz API error (\d{3})/.exec(errorText)?.[1];
    if (!status) return result;
    const guidance =
      status === "503" || status === "429"
        ? "MusicBrainz is rate-limited or temporarily overloaded (it allows roughly 1 request per second and returns 503 under load). Wait a few seconds and retry once; the query itself is fine."
        : status.startsWith("4")
          ? "MusicBrainz rejected the query arguments; check the action (search_artists, artist, search_albums, album, search_tracks), q/mbid/artist values and limit before retrying."
          : "MusicBrainz failed on this request. Retry once later, or use another music source.";
    return { error: `${errorText} — ${guidance}` };
  }

  /**
   * `read_url`, forwarded to tools-service, but with failure handling we own
   * (tools-service is read-only for us). Telemetry 2026-10-16: 9 of 38
   * read_url calls failed in 7 d — HTTP 403 bot-blocks (discogs, thestreet,
   * investopedia, apnews) and 404s (reggaedb, unitedreggae, wikipedia) — and
   * the pino pretty-printer truncated the error, so the model and the logs
   * never saw what happened. Now every failure is classified, logged once as
   * one structured line with the full error, and given actionable guidance;
   * bot-blocked (401/403) URLs additionally fall back to our own
   * WebExtractService (scraper-service) before failing.
   */
  static async executeReadUrl(
    args: Record<string, unknown> = {},
    context: ToolExecutionContext = {},
  ) {
    const url = typeof args.url === "string" ? args.url.trim() : "";
    if (!url) {
      return { error: "read_url requires 'url': a non-empty http(s) URL string" };
    }
    const result = (await executeToolGeneric("read_url", args, context)) as Record<string, unknown>;
    const errorText = typeof result.error === "string" ? result.error : "";
    if (!errorText) return result;

    let host = url;
    try {
      host = new URL(url).hostname;
    } catch {
      // keep raw url as host when it does not parse
    }
    // tools-service's platform detector sends ANY url containing `/status/<digits>`
    // (unless it names reddit/github/stackoverflow) to its Twitter fetcher
    // (tools-service/src/fetchers/web/WebContentFetcher.ts twitter pattern), which
    // rejects real pages with "Invalid Twitter/X URL". That is a misroute, not a
    // bot block: go straight to the generic web extractor.
    const isTwitterHost = /(^|\.)((twitter|x)\.com)$/i.test(host);
    const twitterMisroute = /^Invalid Twitter\/X URL/i.test(errorText) && !isTwitterHost;
    const { kind, guidance } = twitterMisroute
      ? {
          kind: "misrouted",
          guidance:
            "the fetcher misrouted this URL to its Twitter handler; the page was fetched through the generic web extractor instead.",
        }
      : classifyReadUrlError(errorText);
    // One structured line, full error untruncated (the pretty-printer cut
    // these before — keep it a single message string, not a nested object).
    logger.warn(
      `[ReadUrl] tool=read_url host=${host} class=${kind} url=${url} error=${errorText}`,
    );

    if (kind === "bot_blocked" || kind === "misrouted") {
      const extracted = await webExtract(url);
      if (extracted.status === "ok") {
        logger.info(
          `[ReadUrl] tool=read_url host=${host} class=${kind} fallback=web_extract status=ok url=${url}`,
        );
        return {
          url,
          success: true,
          content: extracted.content,
          truncated: extracted.truncated,
          ...(extracted.engineUsed ? { engine_used: extracted.engineUsed } : {}),
          fallback: "web_extract",
        };
      }
      return {
        error: `${errorText} — ${guidance} A fallback scrape also failed (${extracted.error || "no detail"}).`,
      };
    }
    return { error: `${errorText} — ${guidance}` };
  }

  /**
   * `scrape_url`, answered by WebExtractService: one page through
   * scraper-service (engine auto) under a character budget. `char_limit` is
   * optional and clamped by the service; a truncated reply names the stored
   * full-text file and how to read it.
   */
  static async executeWebExtract(args: Record<string, unknown> = {}) {
    const url = normalizeScrapeUrl(typeof args.url === "string" ? args.url : "");
    if (!url) {
      return webExtractFailure("", "'url' is required and must be a non-empty string");
    }
    // A publisher that fails every scrape gets its own refusal, not the
    // generic "Try again later" below, which invited the retries.
    const unscrapable = unscrapableDomainOf(url);
    if (unscrapable) {
      return unscrapableRefusal(url, unscrapable);
    }
    const charLimit = Number(args.char_limit ?? args.charLimit ?? undefined) || undefined;
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (prompt) {
      const answered = await webExtractAnswered(url, prompt, charLimit);
      if (answered.error) {
        return webExtractFailure(url, answered.error);
      }
      if (answered.content && answered.answer === answered.content) {
        // Graceful degradation (no Q&A model): deterministic extract only.
        return {
          url,
          success: true,
          content: answered.content,
          truncated: answered.truncated,
          ...(answered.engine_used ? { engine_used: answered.engine_used } : {}),
          cached: answered.cached ?? false,
        };
      }
      return {
        url,
        success: true,
        answer: answered.answer,
        truncated: answered.truncated,
        ...(answered.engine_used ? { engine_used: answered.engine_used } : {}),
        cached: answered.cached ?? false,
      };
    }
    const extracted = await webExtract(url, charLimit);
    if (extracted.status !== "ok") {
      return webExtractFailure(url, extracted.error || "no detail");
    }
    return {
      url,
      success: true,
      content: extracted.content,
      truncated: extracted.truncated,
      ...(extracted.engineUsed ? { engine_used: extracted.engineUsed } : {}),
      ...contentQualityField(extracted),
      cached: extracted.cached,
    };
  }

  /**
   * `search_web`, answered by WebSearchService (Exa, with one cache and one
   * rate limit for the whole network) in the shape tools-service returns:
   * {query, limit, results: [{title, url, snippet, displayUrl}], totalResults,
   * provider}. siteSearch becomes a site: prefix, as tools-service does it.
   * dateRestrict has no equivalent and is ignored; a result carries
   * `published` when Exa knows the date. A search that did not run (Exa
   * rate-limited, the queue full, Exa down) returns `error`, so the model
   * reads a failure instead of "the web has nothing on this".
   */
  static async executeSharedWebSearch(args: Record<string, unknown> = {}, signal?: AbortSignal) {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) {
      return { error: "'query' is required and must be a non-empty string" };
    }
    const limit = Math.max(1, Math.min(10, Math.floor(Number(args.limit) || 5)));
    const found = await webSearch(withSiteSearch(query, args), limit, undefined, signal);
    const results = filterResultsByDomain(found.results, args)
      .map((result) => {
      let displayUrl = "";
      try {
        displayUrl = new URL(result.url).hostname.replace(/^www\./, "");
      } catch {
        // An unparseable URL keeps an empty displayUrl.
      }
      return {
        title: result.title,
        url: result.url,
        // omp's formatForLLM cap: metadata rows stay compact so ten results
        // cost a fraction of the context one long snippet would.
        snippet: result.snippet.length > 240 ? `${result.snippet.slice(0, 240)}…` : result.snippet,
        displayUrl,
        ...(result.published ? { published: result.published } : {}),
      };
    });
    if (found.status !== "ok") {
      return {
        query,
        limit,
        results,
        provider: found.provider,
        status: found.status,
        error: `Web search did not run (${found.status}): ${found.error || "no detail"}. Try again later or use another source.`,
      };
    }
    return {
      query,
      limit,
      results,
      totalResults: String(results.length),
      provider: found.provider,
      cached: found.cached,
    };
  }

  /**
   * The trading catalog (owner_app "trading" in tool_schemas.json), named the
   * way prism names it (mcp__lazy-agent-service__<tool>). Offered only on a
   * trading request (AgenticToolResolver): the request's enabledTools picks
   * the role's subset there, the shim filters to the signed role catalog, and
   * ToolDispatch checks every call. No other agent is offered these.
   */
  static getTradingToolSchemas(): Array<{
    name: string;
    description?: string;
    parameters?: unknown;
    domain?: string;
    _mcpServer?: string;
    _mcpOriginalName?: string;
  }> {
    if (cachedTradingSchemas) return cachedTradingSchemas;
    try {
      const catalog = JSON.parse(
        readFileSync(pathResolve(process.cwd(), "tool_schemas.json"), "utf-8"),
      ) as Array<{ name: string; description?: string; parameters?: unknown; domain?: string; owner_app?: string }>;
      cachedTradingSchemas = filterStrictSchemas(
        catalog
          .filter((tool) => tool.owner_app === "trading")
          .map((tool) => ({
          name: `${TRADING_MCP_PREFIX}${tool.name}`,
          description: tool.description,
          parameters: tool.parameters,
          domain: tool.domain || "Trading",
          _mcpServer: "lazy-agent-service",
          _mcpOriginalName: tool.name,
        })),
        "tool_schemas.json (trading)",
      );
    } catch (error: unknown) {
      logger.error(`[ToolOrchestrator] Failed to load the trading tool catalog: ${getErrorMessage(error)}`);
      cachedTradingSchemas = [];
    }
    return cachedTradingSchemas;
  }

  /** `tools` plus the trading catalog, one schema per tool: a trading tool's
   * prism-named schema replaces any alias of it already in the list. */
  static withTradingCatalog<T extends { name: string }>(tools: T[]): Array<T | { name: string; description?: string; parameters?: unknown; domain?: string }> {
    const trading = ToolOrchestratorService.getTradingToolSchemas();
    const names = new Set(trading.map((tool) => tool._mcpOriginalName));
    const kept = tools.filter((tool) => !names.has(tool.name.replace(/^(mcp__[a-zA-Z0-9_-]+__)/, "")));
    return [...kept, ...trading.map(({ _mcpServer, _mcpOriginalName, ...schema }) => schema)];
  }

  static isTradingRequest(project: string | null | undefined): boolean {
    return project === TRADING_PROJECT;
  }

  /** A trading agent calling a tool from the trading catalog, by any spelling. */
  static isTradingToolCall(name: string, context: ToolExecutionContext = {}): boolean {
    if (!ToolOrchestratorService.isTradingRequest(context.project)) return false;
    const bare = name.replace(/^(mcp__[a-zA-Z0-9_-]+__)/, "");
    if (bare !== name && !name.startsWith(TRADING_MCP_PREFIX)
      && !name.startsWith(LOCAL_MCP_PREFIX) && !name.startsWith("mcp__lazy-tool-service__")) return false;
    return ToolOrchestratorService.getTradingToolSchemas().some((tool) => tool._mcpOriginalName === bare);
  }

  static async executeTradingTool(
    name: string,
    args: Record<string, unknown> = {},
    context: ToolExecutionContext = {},
  ) {
    const { dispatchTool } = await import("./ToolDispatch.js");
    const { bridgeContent, modelVisibleText } = await import("./ModelVisibleToolResult.js");
    try {
      const result = await dispatchTool(name.replace(/^(mcp__[a-zA-Z0-9_-]+__)/, ""), args, {
        project: context.project || undefined,
        agentName: context.agent || undefined,
        transport: "rest",
      });
      // get_finnhub_news is read as a compact projection (all headlines, short
      // summaries) instead of the generic per-result cut that dropped most of
      // the articles 4/10 calls (telemetry ch.08, 2026-10-16).
      const news = compactFinnhubNews(name, result);
      if (news !== result) {
        logger.info(`[ToolOrchestrator] ${name} result projected to compact news JSON`);
      }
      // The model gets what prism's MCP call gives it for the same result
      // (McpAdapter): a bridge tool message unwrapped to its content and fitted
      // to the per-result limit with a note. Measured 2026-10-07: without
      // this the native loop handed the model the bridge's raw
      // {"role":"tool",...,"content":...} envelope, whole (8,186 chars where
      // prism showed 7,333). Errors and other results pass through unchanged.
      if (bridgeContent(news) === null) return news;
      const visible = modelVisibleText(news);
      if (visible.cut) {
        logger.info(`[ToolOrchestrator] ${name} result cut to the per-result limit: ${visible.before} -> ${visible.after} chars`);
      }
      return visible.text;
    } catch (error: unknown) {
      return { error: getErrorMessage(error), is_error: true };
    }
  }

  /**
   * Expose the HTML-Notes-facing subset of the local tool_schemas.json
   * catalog under the mcp__lazy-agent-service__ namespace, so clients like
   * HTML-Notes can enable them by their namespaced names on /agent.
   * Scoped to widget/canvas/notes tools — trading tools stay off the
   * agent pool (they are served via /execute and the MCP SSE server).
   */
  static getMCPToolSchemas(): Array<{
    name: string;
    description?: string;
    parameters?: unknown;
    domain?: string;
  }> {
    return ToolOrchestratorService.getLocalMCPToolSchemas();
  }

  private static getLocalMCPToolSchemas(): Array<{
    name: string;
    description?: string;
    parameters?: unknown;
    domain?: string;
    _mcpServer?: string;
    _mcpOriginalName?: string;
  }> {
    if (cachedLocalMcpSchemas) return cachedLocalMcpSchemas;
    try {
      const raw = readFileSync(
        pathResolve(process.cwd(), "tool_schemas.json"),
        "utf-8",
      );
      const catalog = JSON.parse(raw) as Array<{
        name: string;
        description?: string;
        parameters?: unknown;
        domain?: string;
      }>;
      const WIDGET_TOOLS = new Set([
        "create_widget",
        "update_widget",
        "validate_widget_html",
        "list_widget_types",
        "plan_widget",
      ]);
      cachedLocalMcpSchemas = filterStrictSchemas(
        catalog
          .filter(
            (tool) =>
              WIDGET_TOOLS.has(tool.name) ||
              tool.name.startsWith("html_notes_") ||
              tool.name.startsWith("canvas_") ||
              // Keyless news search for research agents (e.g. music-player's
              // CUSTOM_MUSIC_PLAYER): Bing News and Google News RSS, run by
              // trading-service's tool bridge.
              tool.name === "lazy_web_search" ||
              // Cannabis strain research, backed by treesearch-service: strain names,
              // forum posts, photos and terpene data.
              tool.name.startsWith("strain_"),
          )
          .map((tool) => ({
            name: `${LOCAL_MCP_PREFIX}${tool.name}`,
            description: tool.description,
            parameters: tool.parameters,
            domain: tool.domain || "HTML Notes",
            _mcpServer: "lazy-agent-service",
            _mcpOriginalName: tool.name,
          })),
        "tool_schemas.json (local MCP)",
      );
      logger.info(
        `[ToolOrchestrator] Loaded ${cachedLocalMcpSchemas.length} local MCP tool schemas (${LOCAL_MCP_PREFIX}*)`,
      );
    } catch (error: unknown) {
      logger.error(
        `[ToolOrchestrator] Failed to load local MCP tool schemas: ${getErrorMessage(error)}`,
      );
      cachedLocalMcpSchemas = [];
    }
    return cachedLocalMcpSchemas;
  }


  /**
   * Map of tool names to their streaming SSE endpoint paths.
   * Only process-based tools that spawn subprocesses benefit from streaming.
   */
  static STREAMABLE_TOOLS: Record<string, string> = {
    [TOOL_NAMES.EXECUTE_SHELL]: "/compute/shell/stream",
    [TOOL_NAMES.EXECUTE_PYTHON]: "/utility/python/stream",
    [TOOL_NAMES.EXECUTE_JAVASCRIPT]: "/compute/js/stream",
    [TOOL_NAMES.RUN_COMMAND]: "/agentic/command/stream",
  };

  static isStreamable(toolName: string) {
    return toolName in ToolOrchestratorService.STREAMABLE_TOOLS;
  }

  /**
   * Execute a tool using the streaming SSE endpoint.
   * Calls `onChunk(event, data)` for each stdout/stderr chunk.
   * Returns the full result as a JSON object (same shape as executeTool).
   */
  static async executeToolStreaming(
    name: string,
    args: Record<string, unknown> = {},
    onChunk:
      | ((
          event: string,
          data: string | null,
          meta?: Record<string, unknown>,
        ) => void)
      | null,
    context: ToolExecutionContext = {},
  ) {
    const streamPath = ToolOrchestratorService.STREAMABLE_TOOLS[name];
    if (!streamPath) {
      return ToolOrchestratorService.executeTool(name, args, context);
    }

    const resolvedArgs = resolveRemappedArgs(name, args);

    const url = `${TOOLS_SERVICE_URL}${streamPath}`;
    const contextHeaders = buildContextHeaders(context);

    try {
      // Combine session abort signal with a 65s timeout.
      // If the user cancels the session, the fetch aborts immediately.
      // If 65s elapses, the fetch aborts via timeout.
      const controller = createAbortController();
      const timeout = setTimeout(() => controller.abort(), 65_000); // generous timeout
      linkSessionAbort(controller, context.signal);

      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...contextHeaders },
        body: JSON.stringify(resolvedArgs),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      // Stream routes refuse a bad request with 400 { error } before the stream opens.
      if (!response.ok) return await errorFromResponse(response);

      // Parse the SSE stream — accumulate stdout/stderr so the final result
      // includes the full output for persistence (TerminalRenderer reads
      // result.stdout after page refresh when streamingOutput is gone).
      if (!response.body) {
        return { error: "Response body is not readable" };
      }
      const state: StreamChunkState = {
        finalResult: null,
        stdoutChunks: [],
        stderrChunks: [],
      };
      await consumeToolStream(response.body.getReader(), state, onChunk);
      return finalizeStreamResult(state);
    } catch (error: unknown) {
      return { error: `Streaming failed: ${getErrorMessage(error)}` };
    }
  }

  // ── Worktree State Helpers — used by WorktreeTools.js ──────
  /** @internal */ static _setWorktree(
    agentConversationId: string,
    state: WorktreeState,
  ) {
    activeWorktrees.set(agentConversationId, state);
  }
  /** @internal */ static _clearWorktree(agentConversationId: string) {
    activeWorktrees.delete(agentConversationId);
  }
  /** @internal */ static _resetCaches() {
    cachedSchemas = [];
    cachedAISchemas = [];
    cachedClientSchemas = [];
    localizedClientSchemasCache.clear();
    localizedAISchemasCache.clear();
    attemptedLocales.clear();
    toolMap.clear();
    initialized = false;
    lastFetchAttemptTime = 0;
    schemaFetchInFlight = null;
  }
  /** @internal */ static async _proxyPost(
    path: string,
    body: Record<string, unknown>,
    context: ToolExecutionContext,
  ) {
    return fetchJsonWithBody(
      `${TOOLS_SERVICE_URL}${path}`,
      "POST",
      body,
      buildContextHeaders(context),
      context.signal,
    );
  }
}

import { registerGlobalToolOrchestratorService } from "../types/GlobalToolOrchestratorRegistry.ts";
registerGlobalToolOrchestratorService(ToolOrchestratorService);
