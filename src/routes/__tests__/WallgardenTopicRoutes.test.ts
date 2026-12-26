import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import router from "../WallgardenRoutes.ts";
import { invokeWallgardenPost } from "./wallgardenRouteHarness.ts";
import type * as WallgardenService from "../../services/wallgarden/WallgardenService.ts";

const mockExtractVideoTopics = vi.fn();
const mockGenerateSimilarTopics = vi.fn();
const mockRateTopics = vi.fn();

vi.mock("../../logger.ts", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../services/wallgarden/WallgardenService.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof WallgardenService>();
  return {
    ...actual,
    extractVideoTopics: (...args: unknown[]) => mockExtractVideoTopics(...args),
    generateSimilarTopics: (...args: unknown[]) => mockGenerateSimilarTopics(...args),
    rateTopics: (...args: unknown[]) => mockRateTopics(...args),
  };
});

const invokePost = (path: string, body: Record<string, unknown>) =>
  invokeWallgardenPost(router, path, body);

beforeEach(() => {
  mockExtractVideoTopics.mockResolvedValue([
    { id: "v1", topics: [{ topic: "living soil cannabis", tier: "A", weight: 8 }] },
  ]);
  mockGenerateSimilarTopics.mockResolvedValue(["no-till cannabis grow", "raised bed gardening"]);
  mockRateTopics.mockImplementation(async (topics: string[]) => ({
    rated: topics.map(t => ({ topic: t, tier: "A", weight: 8, role: "adjacent" })),
    failedBatches: 0,
    totalBatches: 1,
  }));
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("POST /wallgarden/extract-topics existingTopics forwarding", () => {
  it("sanitizes, deduplicates, and caps existingTopics at 60 before forwarding", async () => {
    const existingTopics = [
      "  living soil cannabis ",
      "",
      "Living Soil Cannabis",
      ...Array.from({ length: 65 }, (_, i) => `topic-${i}`),
    ];
    const { res, errors } = await invokePost("/extract-topics", {
      videos: [{ id: "v1", title: "Living Soil Beds" }],
      existingTopics,
    });

    expect(errors).toEqual([]);
    expect(res.statusCode).toBe(200);
    expect(mockExtractVideoTopics).toHaveBeenCalledTimes(1);
    const forwarded = mockExtractVideoTopics.mock.calls[0][3] as string[];
    expect(forwarded).toHaveLength(60);
    expect(forwarded[0]).toBe("living soil cannabis");
    expect(forwarded[1]).toBe("topic-0");
  });

  it("passes undefined when existingTopics is omitted or empty", async () => {
    const { res } = await invokePost("/extract-topics", {
      videos: [{ id: "v1", title: "Living Soil Beds" }],
      existingTopics: ["   "],
    });

    expect(res.statusCode).toBe(200);
    expect(mockExtractVideoTopics.mock.calls[0][3]).toBeUndefined();
  });
});

describe("POST /wallgarden/similar likedClusters & promptVariant forwarding", () => {
  it("forwards likedClusters and promptVariant and echoes promptVariant in the response", async () => {
    const likedClusters = [{ name: "organic gardening", videos: ["No-Till Bed"], size: 4 }];
    const { res, errors } = await invokePost("/similar", {
      query: "living soil cannabis",
      interests: ["raised bed gardening"],
      likedClusters,
      promptVariant: "stats",
    });

    expect(errors).toEqual([]);
    expect(res.statusCode).toBe(200);
    expect(mockGenerateSimilarTopics).toHaveBeenCalledTimes(1);
    expect(mockGenerateSimilarTopics.mock.calls[0][0]).toMatchObject({
      query: "living soil cannabis",
      likedClusters,
      promptVariant: "stats",
    });
    expect((res.body as Record<string, unknown>)?.promptVariant).toBe("stats");
  });

  it("echoes null promptVariant when not provided", async () => {
    const { res } = await invokePost("/similar", {
      query: "living soil cannabis",
      interests: ["raised bed gardening"],
    });

    expect(res.statusCode).toBe(200);
    expect((res.body as Record<string, unknown>)?.promptVariant).toBeNull();
  });

  it("disables fit grading when /similar is called without taste evidence", async () => {
    const { res, errors } = await invokePost("/similar", {
      query: "living soil cannabis",
    });

    expect(errors).toEqual([]);
    expect(res.statusCode).toBe(200);
    expect((res.body as Record<string, unknown>)?.rateFit).toBe(false);
    expect(mockRateTopics).toHaveBeenCalledTimes(1);
    const rateOpts = mockRateTopics.mock.calls[0][3] as Record<string, unknown>;
    expect(rateOpts?.taste).toBeUndefined();
  });
});
