/**
 * Default pool membership (no `VLLM_SHIM_POOL_MEMBERS` in the environment).
 *
 * Lives in its own file because `POOL_MEMBERS` is built once at module load:
 * the two-member suite sets the env before importing, so this file clears it
 * (vi.hoisted runs before imports) and observes the 4x Spark TP=4 head-node
 * default (`dell2`) plus the `ENABLE_GOLD_SPARK` standalone gate.
 */
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  delete process.env.VLLM_SHIM_POOL_MEMBERS;
});

import { POOL_MEMBERS, poolStats } from "../vllm/VllmPool.js";
import { VllmShimService } from "../vllm/VllmShimService.js";

describe("default pool membership", () => {
  it("module-level POOL_MEMBERS defaults to the 4x Spark TP=4 head node dell2 (10.0.0.37)", () => {
    expect(POOL_MEMBERS).toHaveLength(1);
    expect(POOL_MEMBERS[0]).toMatchObject({ name: "dell2", ip: "10.0.0.37" });
  });

  it("poolStats().members mirrors the single TP=4 head-node default", () => {
    const stats = poolStats();
    expect(stats.members).toHaveLength(1);
    expect(stats.members[0]).toMatchObject({ name: "dell2", ip: "10.0.0.37" });
    expect(stats.route).toBe("/vllm-shim/qwen");
  });

  it("gates standalone gold-spark behind ENABLE_GOLD_SPARK=1", () => {
    const prev = process.env.ENABLE_GOLD_SPARK;
    try {
      delete process.env.ENABLE_GOLD_SPARK;
      expect(VllmShimService.upstreamEnabled("gold-spark")).toBe(false);
      process.env.ENABLE_GOLD_SPARK = "1";
      expect(VllmShimService.upstreamEnabled("gold-spark")).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.ENABLE_GOLD_SPARK;
      else process.env.ENABLE_GOLD_SPARK = prev;
    }
  });
});
