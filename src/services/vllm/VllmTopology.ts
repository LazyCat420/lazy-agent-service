/**
 * Canonical Spark cluster topology SSOT reconciled with
 * `agents/spark-console/boxes.json`.
 *
 * Legacy shim route names `dell1` and `dell2` are swapped relative to physical
 * machines (`dellbox2` @ 10.0.0.131 vs `dellbox1` @ 10.0.0.37). Canonical
 * aliases (`dellbox1`, `dellbox2`, `goldspark`) resolve onto the same internal
 * upstream keys so callers can adopt physical names without duplicating
 * semaphores, cooldowns, or pool members.
 */

export const GOLD_SPARK_DEFAULT_URL = "http://10.0.0.141:8001";
export const GOLD_SPARK_VISION_DEFAULT_URL = "http://10.0.0.141:8899";
export const JETSON_DEFAULT_URL = "http://10.0.0.30:8000";
export const JETSON_2_DEFAULT_URL = "http://10.0.0.30:8001";
export const DELLBOX1_DEFAULT_URL = "http://10.0.0.37:8888";
export const DELLBOX2_DEFAULT_URL = "http://10.0.0.131:8888";

export const UPSTREAM_DEFAULT_URLS: Readonly<Record<string, string>> = {
  "gold-spark": GOLD_SPARK_DEFAULT_URL,
  "gold-spark-vision": GOLD_SPARK_VISION_DEFAULT_URL,
  jetson: JETSON_DEFAULT_URL,
  "jetson-2": JETSON_2_DEFAULT_URL,
  dell1: DELLBOX2_DEFAULT_URL,
  dell2: DELLBOX1_DEFAULT_URL,
};

/** Canonical box alias -> internal shim/pool upstream key. */
export const CANONICAL_UPSTREAM_ALIASES: Readonly<Record<string, string>> = {
  dellbox1: "dell2",
  dellbox2: "dell1",
  goldspark: "gold-spark",
};

/** Internal shim/pool upstream key -> canonical physical box name. */
export const CANONICAL_NAME_FOR_UPSTREAM: Readonly<Record<string, string>> = {
  dell2: "dellbox1",
  dell1: "dellbox2",
  "gold-spark": "goldspark",
};

/** Normalize a canonical box alias to its internal upstream/pool key. */
export function resolveUpstreamAlias(name: string): string {
  const trimmed = name.trim();
  return CANONICAL_UPSTREAM_ALIASES[trimmed] ?? trimmed;
}

/** Return the canonical physical box name for an upstream key, if mapped. */
export function canonicalNameForUpstream(name: string): string | undefined {
  const resolved = resolveUpstreamAlias(name);
  return CANONICAL_NAME_FOR_UPSTREAM[resolved];
}

/** Resolve the live base URL for a known upstream (or canonical alias), honoring `VLLM_SHIM_<NAME>_URL`. */
export function resolveUpstreamUrl(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const normalized = resolveUpstreamAlias(name);
  if (!Object.hasOwn(UPSTREAM_DEFAULT_URLS, normalized)) return null;
  const envKey = `VLLM_SHIM_${normalized.toUpperCase().replace(/-/g, "_")}_URL`;
  return env[envKey] || UPSTREAM_DEFAULT_URLS[normalized];
}

/** Build a `{ name, url, ip }` member descriptor for a known upstream or canonical alias. */
export function resolveUpstreamMember(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): { name: string; url: string; ip: string } | null {
  const normalized = resolveUpstreamAlias(name);
  const url = resolveUpstreamUrl(normalized, env);
  if (!url) return null;
  try {
    return { name: normalized, url, ip: new URL(url).hostname };
  } catch {
    return null;
  }
}

/** Whether a member targets the shared `10.0.0.37` (`dellbox1` / legacy `dell2`) KV-gated head node. */
export function isKvGatedMember(member: { name: string; ip?: string }): boolean {
  return resolveUpstreamAlias(member.name) === "dell2" || member.ip === "10.0.0.37";
}
