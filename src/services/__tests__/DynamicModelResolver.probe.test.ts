import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const getInstancesByTypeMock = vi.hoisted(() => vi.fn());
const getProviderMock = vi.hoisted(() => vi.fn());

vi.mock("../../providers/instance-registry.ts", () => ({
  getInstancesByType: getInstancesByTypeMock,
}));

vi.mock("../../providers/index.ts", () => ({
  getProvider: getProviderMock,
}));

import { DynamicModelResolver } from "../DynamicModelResolver.ts";
import { cachePoolMemberModels, poolProbeTimeoutMs, recentPoolMemberModels, resetPoolState } from "../vllm/VllmPool.ts";

describe("DynamicModelResolver.queryLiveHosts transient probe grace", () => {
  const listModelsMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T00:00:00Z"));
    DynamicModelResolver.setMockStatuses(null);
    listModelsMock.mockReset();
    getInstancesByTypeMock.mockReturnValue([
      { id: "vllm", baseUrl: "http://10.0.0.16:5591/vllm-shim/jetson", nickname: "Jetson" },
    ]);
    getProviderMock.mockReturnValue({ listModels: listModelsMock });
  });

  afterEach(() => {
    DynamicModelResolver.setMockStatuses(null);
    vi.useRealTimers();
  });

  it("preserves last-known-online host on transient 502 and 503 probe errors through the 65s grace boundary", async () => {
    listModelsMock.mockResolvedValueOnce({ models: [{ key: "Qwen4-35B-A3B-NVFP4" }] });
    const initial = await DynamicModelResolver.queryLiveHosts(true);
    expect(initial[0].online).toBe(true);
    expect(initial[0].models).toEqual(["Qwen4-35B-A3B-NVFP4"]);

    // Advance past 5s probe cache TTL, stay within 65s transient grace
    vi.advanceTimersByTime(6000);
    listModelsMock.mockRejectedValueOnce(new Error("API error: 502 vllm-shim upstream failure"));
    const after502 = await DynamicModelResolver.queryLiveHosts(false);
    expect(after502[0].online).toBe(true);
    expect(after502[0].models).toEqual(["Qwen4-35B-A3B-NVFP4"]);

    // Control assertion just inside the 65000ms grace boundary (64000ms total elapsed)
    vi.advanceTimersByTime(58000);
    listModelsMock.mockRejectedValueOnce(
      new Error('API error: 503 {"error":"vllm-shim: upstream \\"jetson\\" is unreachable; out of rotation for 29s"}'),
    );
    const insideGrace = await DynamicModelResolver.queryLiveHosts(false);
    expect(insideGrace[0].online).toBe(true);
    expect(insideGrace[0].models).toEqual(["Qwen4-35B-A3B-NVFP4"]);

    // Advance past 5s cache TTL AND past the 65000ms boundary -> transitions cleanly to offline
    vi.advanceTimersByTime(6000);
    listModelsMock.mockRejectedValueOnce(new Error("API error: 503 out of rotation"));
    const expired = await DynamicModelResolver.queryLiveHosts(false);
    expect(expired[0].online).toBe(false);
    expect(expired[0].models).toEqual([]);
  });

  it("allows slow cold-cache discovery+enrichment scaled to configured VLLM_SHIM_POOL_PROBE_TIMEOUT_MS", async () => {
    const prev = process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS;
    process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS = "6000";
    try {
      listModelsMock.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve({ models: [{ key: "DeepSeek-V4.1-Flash-1214" }] }), 9000)),
      );
      const pending = DynamicModelResolver.queryLiveHosts(true);
      await vi.advanceTimersByTimeAsync(9000);
      const res = await pending;
      expect(res[0].online).toBe(true);
      expect(res[0].models).toEqual(["DeepSeek-V4.1-Flash-1214"]);
    } finally {
      if (prev === undefined) delete process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS;
      else process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS = prev;
    }
  });

  it("preserves per-member cached pool models across transient 503 blips until grace expires", () => {
    resetPoolState();
    cachePoolMemberModels("dell2", [{ id: "DeepSeek-V4.1-Flash-1214" }]);
    expect(recentPoolMemberModels("dell2")).toEqual([{ id: "DeepSeek-V4.1-Flash-1214" }]);
    vi.advanceTimersByTime(64000);
    expect(recentPoolMemberModels("dell2")).toEqual([{ id: "DeepSeek-V4.1-Flash-1214" }]);
    vi.advanceTimersByTime(2000);
    expect(recentPoolMemberModels("dell2")).toBeNull();
  });

  it("shares 4000ms default pool probe timeout and respects env override", () => {
    const prev = process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS;
    try {
      delete process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS;
      expect(poolProbeTimeoutMs()).toBe(4000);
      process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS = "2500";
      expect(poolProbeTimeoutMs()).toBe(2500);
    } finally {
      if (prev === undefined) delete process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS;
      else process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS = prev;
    }
  });

  it("invalidates immediately on definitive 404 disabled error or force=true refresh", async () => {
    listModelsMock.mockResolvedValueOnce({ models: [{ key: "Qwen4-35B-A3B-NVFP4" }] });
    await DynamicModelResolver.queryLiveHosts(true);

    vi.advanceTimersByTime(6000);
    listModelsMock.mockRejectedValueOnce(new Error('API error: 404 {"disabled":true}'));
    const after404 = await DynamicModelResolver.queryLiveHosts(false);
    expect(after404[0].online).toBe(false);
    expect(after404[0].models).toEqual([]);

    // Re-prime online, then verify force=true bypasses 502/503 grace
    listModelsMock.mockResolvedValueOnce({ models: [{ key: "Qwen4-35B-A3B-NVFP4" }] });
    await DynamicModelResolver.queryLiveHosts(true);

    vi.advanceTimersByTime(6000);
    listModelsMock.mockRejectedValueOnce(new Error("API error: 502 transient"));
    const forced = await DynamicModelResolver.queryLiveHosts(true);
    expect(forced[0].online).toBe(false);
    expect(forced[0].models).toEqual([]);
  });
});
