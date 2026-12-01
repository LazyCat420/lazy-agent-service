// POST /wallgarden/classify-channels input caps and 503 mapping.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type * as WallgardenServiceModule from "../../services/wallgarden/WallgardenService.ts";
import router from "../WallgardenRoutes.ts";
import { classifyChannels } from "../../services/wallgarden/WallgardenService.ts";
import { JetsonGateRejectedError, WALLGARDEN_PRIORITY } from "../../services/wallgarden/JetsonGate.ts";

vi.mock("../../logger.ts", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../services/wallgarden/WallgardenService.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof WallgardenServiceModule>();
  return { ...actual, classifyChannels: vi.fn() };
});

interface RouteLayer {
  route?: {
    path?: string;
    methods: Record<string, boolean>;
    stack: Array<{ handle: (req: unknown, res: unknown, next: unknown) => Promise<unknown> }>;
  };
}

interface FakeRes {
  statusCode: number;
  body: unknown;
  status(code: number): FakeRes;
  json(payload: unknown): void;
}

const handlerFor = (target: unknown, method: string, path: string) => {
  const layers = (target as unknown as { stack: RouteLayer[] }).stack;
  const layer = layers.find(entry => entry.route?.path === path && entry.route.methods[method]);
  if (!layer?.route) throw new Error(`${method} ${path} is not registered`);
  return layer.route.stack.at(-1)!.handle;
};

function fakeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
    },
  };
  return res;
}

const invoke = async (body: unknown) => {
  const res = fakeRes();
  const errors: unknown[] = [];
  await handlerFor(router, "post", "/classify-channels")(
    { body, params: {}, query: {} },
    res,
    (e: unknown) => errors.push(e),
  );
  return { res, errors };
};

const channel = (overrides: Record<string, unknown> = {}) => ({
  name: "Chan", titles: ["Artist arrested in Dubai"], ...overrides,
});

const classifyMock = vi.mocked(classifyChannels);

beforeEach(() => {
  classifyMock.mockReset();
});

describe("POST /wallgarden/classify-channels", () => {
  it("rejects a missing/empty channel list", async () => {
    expect((await invoke({})).res.statusCode).toBe(400);
    expect((await invoke({ channels: [] })).res.statusCode).toBe(400);
  });

  it("rejects more than five channels", async () => {
    const channels = Array.from({ length: 6 }, (_, i) => channel({ name: `Chan ${i}` }));
    const { res } = await invoke({ channels });
    expect(res.statusCode).toBe(400);
    expect(String((res.body as { error: string }).error)).toContain("at most 5");
  });

  it("rejects a missing, empty, or overlong name", async () => {
    expect((await invoke({ channels: [{ titles: ["x"] }] })).res.statusCode).toBe(400);
    expect((await invoke({ channels: [channel({ name: "   " })] })).res.statusCode).toBe(400);
    expect((await invoke({ channels: [channel({ name: "x".repeat(201) })] })).res.statusCode).toBe(400);
  });

  it("rejects empty, too many, empty-text, or overlong titles", async () => {
    expect((await invoke({ channels: [channel({ titles: [] })] })).res.statusCode).toBe(400);
    expect((await invoke({ channels: [channel({ titles: Array.from({ length: 11 }, (_, i) => `t${i}`) })] })).res.statusCode).toBe(400);
    expect((await invoke({ channels: [channel({ titles: ["   "] })] })).res.statusCode).toBe(400);
    expect((await invoke({ channels: [channel({ titles: ["x".repeat(301)] })] })).res.statusCode).toBe(400);
  });

  it("trims names and titles and forwards bounded inputs", async () => {
    classifyMock.mockResolvedValue({ classifications: [], failed: false, model: "nemotron", provider: "vllm" });
    const { res } = await invoke({
      channels: [channel({ name: "  Chan  ", titles: ["  title  "], subs: 100, verified: true })],
      model: "nemotron",
      provider: "vllm",
    });
    expect(res.statusCode).toBe(200);
    expect(classifyMock).toHaveBeenCalledWith({
      channels: [{ name: "Chan", titles: ["title"], subs: 100, verified: true }],
      model: "nemotron",
      provider: "vllm",
    });
  });

  it("maps a gate rejection to 503", async () => {
    classifyMock.mockRejectedValue(new JetsonGateRejectedError(WALLGARDEN_PRIORITY.BACKGROUND, 1000));
    const { res } = await invoke({ channels: [channel()] });
    expect(res.statusCode).toBe(503);
    expect(String((res.body as { error: string }).error)).toContain("Jetson busy");
  });
});
