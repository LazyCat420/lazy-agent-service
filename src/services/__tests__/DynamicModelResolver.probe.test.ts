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

  it("preserves last-known-online host on transient 502 and 503 probe errors within grace window", async () => {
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

    vi.advanceTimersByTime(6000);
    listModelsMock.mockRejectedValueOnce(
      new Error('API error: 503 {"error":"vllm-shim: upstream \\"jetson\\" is unreachable; out of rotation for 29s"}'),
    );
    const after503 = await DynamicModelResolver.queryLiveHosts(false);
    expect(after503[0].online).toBe(true);
    expect(after503[0].models).toEqual(["Qwen4-35B-A3B-NVFP4"]);

    // Advance past 65s grace window -> transitions cleanly to offline
    vi.advanceTimersByTime(60000);
    listModelsMock.mockRejectedValueOnce(new Error("API error: 503 out of rotation"));
    const expired = await DynamicModelResolver.queryLiveHosts(false);
    expect(expired[0].online).toBe(false);
    expect(expired[0].models).toEqual([]);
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
