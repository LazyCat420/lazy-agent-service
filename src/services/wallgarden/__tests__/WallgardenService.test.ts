import { describe, it, expect } from "vitest";
import {
  extractTopicsFromResponse,
  extractVideoExtractionsFromResponse,
  extractProfileFromResponse,
  extractCandidateClassificationsFromResponse,
  validateChannelTitle,
  aggregateChannelVerdict,
  isTooBroadTopic,
  isRejectedTopicShape,
  filterSpecificTopics,
  sanitizeExistingTopics,
  buildExtractUserMessage,
  buildSimilarUserMessage,
} from "../WallgardenService.js";

// Captured verbatim from Gold Spark (gemma-4-26B) when asked for 100 topics.
// The model emits ~35 good topics, then gives up mid-array and starts
// narrating ("*skip for length in thought...*", "(Note: Due to the extreme"),
// which poisons the JSON. Every JSON.parse path fails on it, and the old
// extractor returned [] — silently discarding dozens of perfectly good topics.
const REAL_BAILOUT_RESPONSE = "{\"topics\": [\"post-harvest plant physiology\", \"terpene volatile analysis\", \"trichome morphology microscopy\", \"controlled atmosphere drying\", \"hygroscopic material science\", \"anoxic food preservation\", \"mycelium substrate optimization\", \"microbial fermentation science\", \"enzyme denaturation heat\", \"kiln atmosphere chemistry\", \"ceramic reduction firing\", \"glaze flux composition\", \"plant stomatal conductance\", \"biofuel feedstock conversion\", \"desiccant moisture absorption\", \"essential oil extraction\", \"plant secondary metabolites\", \"cold smoke meat preservation\", \"fermented food microbiology\", \"vacuum dehydration science\", \"controlled humidity storage\", \"plant metabolic pathways\", \"silica plant defense\", *skip for length in thought, but generating full list* ... \"]}\n\n(Note: Due to the extreme length of 100 topics requested, I am providing the structured response format. In a real interaction, I would output all 100 unique, high-quality, non-repetitive topics following the distance-ladder logic.)\n\nSince I cannot output 100 topics in a single turn without risking quality degradation or hitting token limits, I will provide the first batch of 30 highly curated topics that follow your specific instructions. If you would like the next 70, please ask.\n\n{\"topics\": [\"post-harvest plant physiology\", \"terpene volatile analysis\", \"trichome morphology microscopy\", \"controlled atmosphere drying\", \"hygroscopic material science\", \"anoxic food preservation\", \"mycelium substrate optimization\", \"microbial fermentation science\", \"enzyme denaturation heat\", \"kiln atmosphere chemistry\", \"ceramic reduction firing\", \"glaze flux composition\", \"plant stomatal conductance\", \"biofuel feedstock conversion\", \"desiccant moisture absorption\", \"essential oil extraction\", \"plant secondary metabolites\", \"cold smoke meat preservation\", \"fermented food microbiology\", \"vacuum dehydration science\", \"controlled humidity storage\", \"plant metabolic pathways\", \"silica plant defense\", \"advanced dehydration techniques\", \"microbial enzymatic activity\", \"ceramic glaze crystallization\", \"plant hormone signaling\", \"atmospheric moisture control\", \"vacuum packaging science\", \"botanical preservation methods\"]}";

describe("extractTopicsFromResponse", () => {
  it("parses a clean response", () => {
    const t = extractTopicsFromResponse({ text: '{"topics": ["wood ash glaze", "cold smoke infusion"]}' });
    expect(t).toEqual(["wood ash glaze", "cold smoke infusion"]);
  });

  it("parses a response wrapped in a markdown fence", () => {
    const t = extractTopicsFromResponse({
      text: '```json\n{"topics": ["raku reduction firing"]}\n```',
    });
    expect(t).toEqual(["raku reduction firing"]);
  });

  it("salvages topics when the model bails out mid-array", () => {
    const t = extractTopicsFromResponse({ text: REAL_BAILOUT_RESPONSE });
    // The old extractor returned [] here. Anything above zero is the fix.
    expect(t.length).toBeGreaterThan(20);
    expect(t).toContain("trichome morphology microscopy");
    expect(t).toContain("ceramic reduction firing");
    // ...and it must not drag the model's prose in with the topics.
    expect(t.some(x => x.includes("skip for length"))).toBe(false);
    expect(t.some(x => x.includes("Note:"))).toBe(false);
  });

  it("salvages a genuinely truncated array (no closing bracket)", () => {
    const t = extractTopicsFromResponse({
      text: '{"topics": ["kiln atmosphere control", "biochar production", "wood ash gl',
    });
    expect(t).toContain("kiln atmosphere control");
    expect(t).toContain("biochar production");
  });

  it("returns [] for a response with no topics at all", () => {
    expect(extractTopicsFromResponse({ text: "I cannot help with that." })).toEqual([]);
  });
});

describe("extractVideoExtractionsFromResponse", () => {
  it("parses a clean response and lowercases topics", () => {
    const e = extractVideoExtractionsFromResponse({
      text: '{"extractions":[{"id":"abc123","topics":["One Man Sawmill","log cabin build"]},{"id":"def456","topics":["machine restoration"]}]}',
    });
    expect(e).toEqual([
      { id: "abc123", topics: ["one man sawmill", "log cabin build"] },
      { id: "def456", topics: ["machine restoration"] },
    ]);
  });

  it("parses a response wrapped in a markdown fence", () => {
    const e = extractVideoExtractionsFromResponse({
      text: '```json\n{"extractions":[{"id":"x1","topics":["raku reduction firing"]}]}\n```',
    });
    expect(e).toEqual([{ id: "x1", topics: ["raku reduction firing"] }]);
  });

  it("salvages complete objects from a truncated reply", () => {
    const e = extractVideoExtractionsFromResponse({
      text: '{"extractions":[{"id":"x1","topics":["kiln atmosphere control"]},{"id":"x2","topics":["biochar produc',
    });
    expect(e).toEqual([{ id: "x1", topics: ["kiln atmosphere control"] }]);
  });

  it("drops entries without id or topics", () => {
    const e = extractVideoExtractionsFromResponse({
      text: '{"extractions":[{"id":"","topics":["a topic here"]},{"id":"ok1","topics":[]},{"id":"ok2","topics":["real niche"]}]}',
    });
    expect(e).toEqual([{ id: "ok2", topics: ["real niche"] }]);
  });

  it("returns [] for prose", () => {
    expect(extractVideoExtractionsFromResponse({ text: "I cannot help with that." })).toEqual([]);
  });
});

describe("extractProfileFromResponse", () => {
  it("parses a clean profile with clusters", () => {
    const p = extractProfileFromResponse({
      text: '{"profile":"Watches long-form restoration and craft process videos.","clusters":[{"name":"machine restoration","evidence":["Restoring a 1950s Lathe"]}]}',
    });
    expect(p?.profile).toMatch(/long-form restoration/);
    expect(p?.clusters).toHaveLength(1);
    expect(p?.clusters[0].name).toBe("machine restoration");
  });

  it("parses a fenced profile", () => {
    const p = extractProfileFromResponse({
      text: '```json\n{"profile":"Drawn to slow craft videos.","clusters":[]}\n```',
    });
    expect(p?.profile).toBe("Drawn to slow craft videos.");
  });

  it("salvages just the profile string from a truncated reply", () => {
    const p = extractProfileFromResponse({
      text: '{"profile":"Watches workshop builds and vintage tool rescues.","clusters":[{"name":"workshop bu',
    });
    expect(p?.profile).toBe("Watches workshop builds and vintage tool rescues.");
    expect(p?.clusters).toEqual([]);
  });

  it("returns null for prose", () => {
    expect(extractProfileFromResponse({ text: "no json here" })).toBeNull();
  });
});

describe("extractCandidateClassificationsFromResponse", () => {
  it("parses clean candidate classifications", () => {
    const raw = JSON.stringify({
      classifications: [
        { id: "vid1", classification: "ON_TOPIC", reason: "aquascaping tutorial" },
        { id: "vid2", classification: "NOVELTY", reason: "LEGO build spectacle" },
        { id: "vid3", classification: "OFF_TOPIC", reason: "military battle tanks" },
        { id: "vid4", classification: "ADJACENT", reason: "pond filtration" },
      ],
    });
    const c = extractCandidateClassificationsFromResponse({ text: raw });
    expect(c).toEqual([
      { id: "vid1", classification: "ON_TOPIC", reason: "aquascaping tutorial" },
      { id: "vid2", classification: "NOVELTY", reason: "LEGO build spectacle" },
      { id: "vid3", classification: "OFF_TOPIC", reason: "military battle tanks" },
      { id: "vid4", classification: "ADJACENT", reason: "pond filtration" },
    ]);
  });

  it("parses markdown fenced response", () => {
    const text = '```json\n{"classifications":[{"id":"v1","classification":"ON_TOPIC","reason":"planted tank"}]}\n```';
    const c = extractCandidateClassificationsFromResponse({ text });
    expect(c).toEqual([{ id: "v1", classification: "ON_TOPIC", reason: "planted tank" }]);
  });

  it("salvages classifications from truncated reply", () => {
    const text = '{"classifications":[{"id":"v1","classification":"ON_TOPIC","reason":"planted tank"},{"id":"v2","classification":"NOVELTY","reason":"lego build';
    const c = extractCandidateClassificationsFromResponse({ text });
    expect(c).toEqual([{ id: "v1", classification: "ON_TOPIC", reason: "planted tank" }]);
  });

  it("normalizes unknown classifications to ADJACENT and drops items without id", () => {
    const raw = JSON.stringify({
      classifications: [
        { id: "v1", classification: "UNKNOWN_TYPE" },
        { id: "", classification: "ON_TOPIC" },
      ],
    });
    const c = extractCandidateClassificationsFromResponse({ text: raw });
    expect(c).toEqual([{ id: "v1", classification: "ADJACENT", reason: undefined }]);
  });
});

describe("validateChannelTitle", () => {
  const gossipRow = (claim: string, overrides: Record<string, unknown> = {}) => ({
    i: 1,
    promise: "C",
    release_form: false,
    claim,
    label: "GOSSIP_COMMENTARY",
    ...overrides,
  });

  it("forces MUSIC_ARTIST when the title carries a release-form hint", () => {
    expect(
      validateChannelTitle("Song Title (Official Music Video)", gossipRow("")),
    ).toBe("MUSIC_ARTIST");
  });

  it("returns UNSURE for a gossip label with no claim", () => {
    expect(validateChannelTitle("Artist arrested in Dubai", gossipRow(""))).toBe("UNSURE");
  });

  it("returns UNSURE when the claim is invented (not in the title)", () => {
    expect(
      validateChannelTitle("Artist arrested in Dubai", gossipRow("he was charged with assault")),
    ).toBe("UNSURE");
  });

  it("returns GOSSIP_COMMENTARY when the claim is a real substring", () => {
    expect(
      validateChannelTitle("Artist arrested in Dubai after fight", gossipRow("Arrested, in Dubai!")),
    ).toBe("GOSSIP_COMMENTARY");
  });

  it("returns UNSURE when a gossip row is marked as a release form", () => {
    expect(
      validateChannelTitle(
        "Artist arrested in Dubai after fight",
        gossipRow("arrested in dubai", { release_form: true }),
      ),
    ).toBe("UNSURE");
  });

  it("returns UNSURE for a short fragment claim", () => {
    expect(validateChannelTitle("Artist arrested in Dubai", gossipRow("ar"))).toBe("UNSURE");
  });

  it("returns UNSURE for a mid-word claim match", () => {
    expect(validateChannelTitle("Artist arrested in Dubai", gossipRow("rested"))).toBe("UNSURE");
  });

  it("does not force MUSIC_ARTIST for a non-release parenthetical", () => {
    expect(
      validateChannelTitle("Artist arrest (Video of arrest)", {
        i: 1,
        promise: "C",
        release_form: false,
        claim: "video of arrest",
        label: "GOSSIP_COMMENTARY",
      }),
    ).toBe("GOSSIP_COMMENTARY");
  });
});

const gossipTitles = (count: number) =>
  Array.from({ length: count }, (_, i) => `Artist arrested in Dubai (part ${i + 1})`);
const gossipRows = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    i: i + 1,
    promise: "C",
    release_form: false,
    claim: "arrested in dubai",
    label: "GOSSIP_COMMENTARY",
  }));
const musicTitles = (count: number) =>
  Array.from({ length: count }, (_, i) => `Live at the Roxy ${i + 1}`);
const musicRows = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    i: i + 1,
    promise: "A",
    release_form: false,
    claim: "",
    label: "MUSIC_ARTIST",
  }));

describe("aggregateChannelVerdict", () => {
  it("DROPs a gossip-commentary channel with 7 gossip and 1 music title", () => {
    const titles = [...gossipTitles(7), ...musicTitles(1)];
    const rows = [...gossipRows(7), ...musicRows(1)];
    const { verdict, evidence } = aggregateChannelVerdict(titles, rows, "GOSSIP_COMMENTARY");
    expect(verdict).toBe("DROP");
    expect(evidence).toMatchObject({ n: 8, gossip: 7, music: 1 });
    expect(evidence.quotes).toEqual(["arrested in dubai"]);
  });

  it("KEEPs a channel with 2 gossip and 6 music titles", () => {
    const titles = [...gossipTitles(2), ...musicTitles(6)];
    const rows = [...gossipRows(2), ...musicRows(6)];
    const { verdict, evidence } = aggregateChannelVerdict(titles, rows, "MUSIC_ARTIST");
    expect(verdict).toBe("KEEP");
    expect(evidence).toMatchObject({ n: 8, gossip: 2, music: 6 });
  });

  it("ABSTAINs when gossip and music titles are balanced", () => {
    const titles = [...gossipTitles(4), ...musicTitles(4)];
    const rows = [...gossipRows(4), ...musicRows(4)];
    expect(aggregateChannelVerdict(titles, rows, "GOSSIP_COMMENTARY").verdict).toBe("ABSTAIN");
  });

  it("ABSTAINs with fewer than 6 titles", () => {
    const titles = [...gossipTitles(3), ...musicTitles(2)];
    const rows = [...gossipRows(3), ...musicRows(2)];
    expect(aggregateChannelVerdict(titles, rows, "GOSSIP_COMMENTARY").verdict).toBe("ABSTAIN");
  });

  it("ABSTAINs when a DROP-eligible distribution has a MIXED channel label", () => {
    const titles = [...gossipTitles(7), ...musicTitles(1)];
    const rows = [...gossipRows(7), ...musicRows(1)];
    expect(aggregateChannelVerdict(titles, rows, "MIXED").verdict).toBe("ABSTAIN");
  });

  it("ABSTAINs when OTHER dominates even with low gossip", () => {
    const titles = ["How streaming royalties work", "Why labels buy catalogs", "Vinyl pressing economics", "Tour pricing"];
    const rows = titles.map((_, i) => ({ i: i + 1, promise: "D", release_form: false, claim: "", label: "OTHER" }));
    const { verdict, evidence } = aggregateChannelVerdict(titles, rows, "OTHER");
    expect(verdict).toBe("ABSTAIN");
    expect(evidence.unsure).toBe(0);
    expect(evidence.other).toBe(4);
  });

  it("ABSTAINs on six OTHER titles plus two gossip titles", () => {
    const titles = ["How streaming royalties work", "Why labels buy catalogs", "Vinyl pressing economics",
      "Tour pricing", "Chart rules explained", "Distribution deals", ...gossipTitles(2)];
    const rows = [
      ...titles.slice(0, 6).map((_, i) => ({ i: i + 1, promise: "D", release_form: false, claim: "", label: "OTHER" })),
      ...gossipRows(2),
    ];
    const { verdict, evidence } = aggregateChannelVerdict(titles, rows, "OTHER");
    expect(verdict).toBe("ABSTAIN");
    expect(evidence.gossip).toBe(2);
    expect(evidence.other).toBe(6);
  });

  it("ABSTAINs on an empty sample", () => {
    expect(aggregateChannelVerdict([], [], "GOSSIP_COMMENTARY").verdict).toBe("ABSTAIN");
  });

  it("ABSTAINs when more than half the rows are unverifiable", () => {
    const titles = [...musicTitles(3), ...gossipTitles(4)];
    const rows = [
      ...musicRows(3),
      ...gossipTitles(4).map((_, i) => ({ i: i + 1, promise: "C", release_form: false, claim: "", label: "GOSSIP_COMMENTARY" })),
    ];
    const { verdict, evidence } = aggregateChannelVerdict(titles, rows, "MUSIC_ARTIST");
    expect(verdict).toBe("ABSTAIN");
    expect(evidence.unsure).toBe(4);
  });
});

describe("isTooBroadTopic / filterSpecificTopics", () => {
  it("rejects bare format/duration labels, single words, and unanchored umbrella categories", () => {
    const broad = [
      "music video",
      "pop music",
      "hip hop",
      "trap music video",
      "gardening",
      "gardening techniques",
      "aquascape",
      "110 minute video",
      "extended duration content",
      "podcast interview",
      "comedy performance",
      "youtube gaming short",
      "tech news roundup",
      "2026 comedy release",
      "2024 gardening",
      "2015 gardening",
      "2020 pop music",
      "2018 tech news",
    ];
    for (const p of broad) {
      expect(isTooBroadTopic(p), `expected "${p}" to be flagged broad`).toBe(true);
    }
  });

  it("keeps era-paired media, specific terms, paired domain families, and exempt compounds", () => {
    const specific = [
      "70's music videos",
      "70s music videos",
      "1980s music videos",
      "1988 japanese city pop",
      "ambient techno",
      "jazz piano playlist",
      "folk guitar music",
      "horror punk theme song",
      "raised bed gardening",
      "terpene profiles",
      "raku kiln reduction",
      "high-performance computing",
      "café acoustic jazz",
      "渡辺香津美 ライブ",
      "シティポップ",
    ];
    for (const p of specific) {
      expect(isTooBroadTopic(p), `expected "${p}" to be kept`).toBe(false);
    }
    expect(filterSpecificTopics(["music video", "70's music videos", "pop music", "raku kiln reduction"])).toEqual([
      "70's music videos",
      "raku kiln reduction",
    ]);
  });

  it("rejects single-song / channel-official shapes while allowing era-anchored plural music videos", () => {
    const rejected = [
      "prince official",
      "daft punk official audio",
      "radiohead official video",
      "nirvana official music video",
      "song lyric video",
      "prince lyrics video",
      "adele hello lyrics",
      "adele hello lyric",
      "adele hello (lyrics)",
      "adele hello lyrics hd",
      "guitar solo track",
      "miles davis jazz standard",
      "prince music video",
      "stadium rock anthem",
    ];
    for (const p of rejected) {
      expect(isRejectedTopicShape(p), `expected "${p}" to be rejected`).toBe(true);
    }
    expect(filterSpecificTopics([
      ...rejected,
      "70s music videos",
      "90s music videos",
      "music video editing",
    ])).toEqual([
      "70s music videos",
      "90s music videos",
      "music video editing",
    ]);
  });

  it("rejects phrases with more than 4 words", () => {
    expect(isRejectedTopicShape("vulkan tracy how to make custom shaders")).toBe(true);
    expect(isRejectedTopicShape("how to build wood fired kiln")).toBe(true);
    expect(filterSpecificTopics([
      "vulkan tracy how to make custom shaders",
      "real-time graphics rendering",
      "japanese fusion jazz 1980",
      "no-till cannabis grow",
    ])).toEqual([
      "real-time graphics rendering",
      "japanese fusion jazz 1980",
      "no-till cannabis grow",
    ]);
  });

  it("rejects banned academic suffixes except explicit established YouTube niches", () => {
    const rejected = [
      "terpene volatile analysis",
      "material degradation studies",
      "botanical preservation methods",
      "advanced dehydration techniques",
      "recovery protocols",
      "design principles",
      "research methodology",
      "hardware instrumentation",
      "project management",
      "literary criticism theory",
      "political commentary",
      "celebrity interviews",
      "mycelium substrate optimization",
      "product development",
      "quality control",
      "thermal processing science",
      "validation systems",
    ];
    for (const p of rejected) {
      expect(isRejectedTopicShape(p), `expected "${p}" to be rejected`).toBe(true);
    }

    const allowlisted = [
      "finite element analysis",
      "technical analysis",
      "game development",
      "web development",
      "software development",
      "music theory",
      "color theory",
      "state management",
      "film analysis",
      "ceramic glaze science",
      "computer science",
      "data science",
      "operating systems",
      "distributed systems",
      "embedded systems",
      "motion control",
      "indie game development",
      "jazz music theory",
      "diy motion control",
    ];
    expect(filterSpecificTopics(allowlisted)).toEqual(allowlisted);
  });

  it("rejects single-clip, mashup, and episode shapes while keeping valid niches", () => {
    const rejected = [
      "office bloopers",
      "beatles alternate takes",
      "quake source code comments",
      "beatles queen mashup",
      "beatles queen mash-up",
      "adele metallica mashup",
      "rust vs go",
      "rust vs. go",
      "pixar vs dreamworks",
      "build part 2",
      "seinfeld part #2",
      "podcast episode 14",
      "seinfeld episode #12",
      "seinfeld ep 12",
      "seinfeld s02e05",
      "one piece s01e100",
      "seinfeld pilot clip",
      "short form comedy",
      "twitch streamer clips",
    ];
    for (const p of rejected) {
      expect(isRejectedTopicShape(p), `expected "${p}" to be rejected`).toBe(true);
    }

    const valid = [
      "living soil cannabis",
      "real-time graphics rendering",
      "70s music videos",
      "90s music videos",
      "music video editing",
      "vs code extensions",
      "raku kiln reduction",
      "japanese fusion jazz 1980",
      "raised bed gardening",
      "no-till cannabis grow",
    ];
    expect(filterSpecificTopics([...rejected, ...valid])).toEqual(valid);
  });

  it("rejects bracketed/quality-suffixed song & clip markers and punctuated matchups", () => {
    const rejected = [
      "hello (music video)",
      "adele hello (audio)",
      "prince music video hd",
      "rust-vs-go",
      "rust vs.go",
      "seinfeld pilot clip hd",
      "seinfeld best clips",
    ];
    for (const p of rejected) {
      expect(isRejectedTopicShape(p), `expected "${p}" to be rejected`).toBe(true);
    }
    const kept = [
      "music video editing",
      "70s music videos",
      "90s music videos",
      "vs code extensions",
    ];
    expect(filterSpecificTopics([...rejected, ...kept])).toEqual(kept);
  });

  it("handles non-Latin matchups, bracketed release/quality markers, and preserves valid plural clips", () => {
    const rejected = [
      "c++ vs rust",
      "日本 vs 韓国",
      "seinfeld clip (hd)",
      "hello (music video hd)",
      "hello (visualizer)",
      "adele hello [video]",
    ];
    for (const p of rejected) {
      expect(isRejectedTopicShape(p), `expected "${p}" to be rejected`).toBe(true);
    }
    const kept = [
      "vintage hair clips",
      "90s skate clips",
      "70s jazz full album",
      "vs code extensions",
    ];
    expect(filterSpecificTopics([...rejected, ...kept])).toEqual(kept);
  });

  it("rejects bracketed clip suffixes while preserving era/genre movie clips", () => {
    const rejected = [
      "seinfeld pilot (clip)",
      "seinfeld [clip] hd",
      "seinfeld (clip) [hd]",
      "movie clips",
      "tv clips",
    ];
    for (const p of rejected.slice(0, 3)) {
      expect(isRejectedTopicShape(p), `expected "${p}" to be rejected`).toBe(true);
    }
    const kept = [
      "90s horror movie clips",
      "70s kung-fu movie clips",
    ];
    expect(filterSpecificTopics([...rejected, ...kept])).toEqual(kept);
  });

  it("rejects raw @handle channel handles including non-Latin and punctuation-wrapped forms", () => {
    for (const handle of [
      "@bigabonus",
      "@aswathdamodaranonvaluation",
      "@big_a_bonus",
      "check @channel",
      "@陶芸教室",
      "(@陶芸教室)",
      "[@한글핸들]",
      "@한글핸들",
    ]) {
      expect(isRejectedTopicShape(handle), `expected "${handle}" to be rejected`).toBe(true);
    }
    expect(
      filterSpecificTopics(["@bigabonus", "@big_a_bonus", "@陶芸教室", "(@陶芸教室)", "raku kiln reduction"]),
    ).toEqual(["raku kiln reduction"]);
  });
});

describe("extractVideoTopics canonicalization helpers", () => {
  it("sanitizes, deduplicates, and caps existingTopics at 60", () => {
    const raw = [
      "  living soil cannabis  ",
      "",
      "   ",
      "Living Soil Cannabis",
      ...Array.from({ length: 70 }, (_, i) => `niche topic ${i}`),
    ];
    const clean = sanitizeExistingTopics(raw);
    expect(clean).toHaveLength(60);
    expect(clean[0]).toBe("living soil cannabis");
    expect(clean[1]).toBe("niche topic 0");
    expect(sanitizeExistingTopics(undefined)).toEqual([]);
  });

  it("includes existing niche topics verbatim block in buildExtractUserMessage only when non-empty", () => {
    const videos = [{ id: "v1", title: "No-Till Living Soil Bed", channel: "Grower" }];
    const withoutExisting = buildExtractUserMessage(videos);
    expect(withoutExisting).not.toContain("Existing niche topics");

    const withExisting = buildExtractUserMessage(videos, ["living soil cannabis", "raku kiln reduction"]);
    expect(withExisting).toContain(
      "Existing niche topics (REUSE one of these verbatim whenever it accurately fits the video's niche instead of coining a synonym): [living soil cannabis, raku kiln reduction]",
    );
  });
});

describe("buildSimilarUserMessage", () => {
  it("includes compact taste cluster names when likedClusters are provided", () => {
    const msg = buildSimilarUserMessage({
      query: "living soil cannabis",
      interests: ["raised bed gardening"],
      disliked: [],
      recentUsed: [],
      burnedQueries: [],
      likedClusters: [
        { name: "organic horticulture", videos: ["v1"] },
        { name: "  ceramics & kilns  ", videos: ["v2"] },
        { videos: ["nameless"] },
      ],
    });
    expect(msg).toContain("Taste clusters: [organic horticulture, ceramics & kilns]");
  });

  it("omits Taste clusters line when likedClusters is absent or has no names", () => {
    const msg = buildSimilarUserMessage({
      query: "living soil cannabis",
      interests: ["raised bed gardening"],
      disliked: [],
      recentUsed: [],
      burnedQueries: [],
    });
    expect(msg).not.toContain("Taste clusters:");
  });
});


