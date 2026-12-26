/**
 * Canonical Spark cluster topology helpers reconciled with
 * `agents/spark-console/boxes.json`.
 *
 * Legacy shim route names `dell1` and `dell2` are swapped relative to physical
 * machines (`dellbox2` @ 10.0.0.131 vs `dellbox1` @ 10.0.0.37). Canonical
 * aliases (`dellbox1`, `dellbox2`, `goldspark`) resolve onto the same internal
 * upstream keys so callers can adopt physical names without duplicating
 * semaphores, cooldowns, or pool members.
 */

export const GOLD_SPARK_DEFAULT_URL = "http://10.0.0.141:8001";
export const DELLBOX1_DEFAULT_URL = "http://10.0.0.37:8888";
export const DELLBOX2_DEFAULT_URL = "http://10.0.0.131:8888";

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
