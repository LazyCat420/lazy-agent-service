// classifyChannels orchestration: title dedupe, index-aligned rows, bad-output
// degradation to ABSTAIN, and gate-error propagation. The model and the Jetson
// discovery are mocked; no network and no gate queue.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type * as JetsonGateModule from "../JetsonGate.js";

const { handleConversation } = vi.hoisted(() => ({ handleConversation: vi.fn() }));

vi.mock("../../../core/chat/ChatGeneration.ts", () => ({ handleConversation }));
vi.mock("../../../providers/instance-registry.js", () => ({
  getInstancesByType: () => [{ id: "vllm", nickname: "Jetson", baseUrl: "http://jetson.test" }],
}));
vi.mock("../JetsonGate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof JetsonGateModule>();
  return {
    ...actual,
    wallgardenJetsonGate: { run: <T>(_p: unknown, fn: () => Promise<T>) => fn(), stats: () => ({}) },
  };
});

import { classifyChannels, validateChannelTitle } from "../WallgardenService.js";
import { JetsonGateRejectedError, WALLGARDEN_PRIORITY } from "../JetsonGate.js";

const modelReply = (rows: Array<Record<string, unknown>>, label = "MIXED") =>
  JSON.stringify({ titles: rows, channel: { publishes: "test", label } });

const emit = (text: string) => async (_params: unknown, onEvent: (event: unknown) => void) => {
  onEvent({ type: "chunk", content: text });
  onEvent({ type: "done" });
};

const row = (i: number, promise: string, label: string, claim = "") => ({
  i, promise, release_form: false, claim, label,
});

beforeEach(() => {
  handleConversation.mockReset();
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: [{ id: "nemotron" }] }),
  })));
});

describe("validateChannelTitle", () => {
  it("treats only release-form suffixes as music", () => {
    const other = { i: 1, promise: "O", release_form: false, claim: "", label: "OTHER" };
    expect(validateChannelTitle("Song (Official Video)", other)).toBe("MUSIC_ARTIST");
    expect(validateChannelTitle("Song - Official Music Video", other)).toBe("MUSIC_ARTIST");
    expect(validateChannelTitle("Song lyric video", other)).toBe("MUSIC_ARTIST");
    expect(validateChannelTitle("Star breaks silence about official video", other)).toBe("OTHER");
  });
});

describe("classifyChannels", () => {
  it("dedupes titles before calling the model", async () => {
    handleConversation.mockImplementation(emit(modelReply([
      row(1, "C", "GOSSIP_COMMENTARY", "arrested in dubai"),
      row(2, "A", "MUSIC_ARTIST"),
    ], "GOSSIP_COMMENTARY")));

    await classifyChannels({
      channels: [{ name: "Chan", titles: ["Artist arrested in Dubai", "artist arrested in dubai", "Live at the Roxy"] }],
    });

    const messages = (handleConversation.mock.calls[0][0] as { messages: Array<{ content: string }> }).messages;
    const user = messages[1].content;
    expect(user.match(/Artist arrested in Dubai/gi)).toHaveLength(1);
    expect(user).toContain("2. Live at the Roxy");
  });

  it("aligns rows by declared index instead of array position", async () => {
    handleConversation.mockImplementation(emit(modelReply([
      row(2, "C", "GOSSIP_COMMENTARY", "arrested in dubai"),
      row(1, "A", "MUSIC_ARTIST"),
    ], "MIXED")));

    const result = await classifyChannels({
      channels: [{ name: "Chan", titles: ["Live at the Roxy", "Artist arrested in Dubai"] }],
    });
    const titles = result.classifications[0].titles;
    expect(titles[0]).toMatchObject({ i: 1, validated: "MUSIC_ARTIST" });
    expect(titles[1]).toMatchObject({ i: 2, validated: "GOSSIP_COMMENTARY" });
  });

  it("degrades duplicated/missing indices to ABSTAIN bad-output", async () => {
    handleConversation.mockImplementation(emit(modelReply([
      row(1, "C", "GOSSIP_COMMENTARY", "arrested in dubai"),
      row(1, "C", "GOSSIP_COMMENTARY", "arrested in dubai"),
    ], "GOSSIP_COMMENTARY")));

    const result = await classifyChannels({
      channels: [{ name: "Chan", titles: ["Artist arrested in Dubai", "Another arrest in Dubai"] }],
    });
    expect(result.failed).toBe(true);
    expect(result.classifications[0].verdict).toBe("ABSTAIN");
    expect(result.classifications[0].evidence.why).toBe("bad-output");
  });

  it("propagates a gate rejection", async () => {
    handleConversation.mockRejectedValue(new JetsonGateRejectedError(WALLGARDEN_PRIORITY.BACKGROUND, 1000));
    await expect(classifyChannels({
      channels: [{ name: "Chan", titles: ["Artist arrested in Dubai"] }],
    })).rejects.toBeInstanceOf(JetsonGateRejectedError);
  });
});
