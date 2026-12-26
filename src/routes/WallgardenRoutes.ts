import { Router, type Request, type Response } from "express";
import logger from "../logger.js";
import {
  discoverModels,
  brainstormTopics,
  generateSimilarTopics,
  rateTopics,
  extractVideoTopics,
  sanitizeExistingTopics,
  generateTasteProfile,
  judgeTopicGrounding,
  recommendChannels,
  classifyChannels,
  validateDomainFocus,
  normalizeDomainFocus,
  financeShareOfInterests,
  hasTasteEvidence,
  type BrainstormContext,
  type SimilarContext,
  type LikedVideoInput,
  type GroundingItem,
  type ClassifyCandidatesInput,
  type ChannelClassifyInput,
  JETSON_PROVIDER,
} from "../services/wallgarden/WallgardenService.js";
import {
  wallgardenJetsonGate,
  JetsonGateRejectedError,
} from "../services/wallgarden/JetsonGate.js";

const router = Router();

function statusForError(err: any, fallback = 500): number {
  if (err instanceof JetsonGateRejectedError || err?.statusCode === 503) {
    return 503;
  }
  return fallback;
}

// ── GET /wallgarden/models ──────────────────────────────────
// Discovers what model is loaded on the Jetson. Only the Jetson is returned:
// wallgarden is pinned to it, so advertising any other box would put a choice
// in the dashboard dropdown that the backend refuses to honour.
router.get("/models", async (_req: Request, res: Response) => {
  try {
    const boxes = (await discoverModels()).filter(b => b.id === JETSON_PROVIDER);
    res.json({ boxes, gate: wallgardenJetsonGate.stats() });
  } catch (err: any) {
    logger.error(`[WallgardenRoutes] /models error: ${err.message}`);
    res.status(statusForError(err, 500)).json({ error: err.message });
  }
});

// ── POST /wallgarden/recommend-channels ────────────────────
// Browser recommendations use the same completion-only backend as topics.
// Model hints are checked against current Jetson discovery and stale hints
// fail explicitly so an old tab cannot silently select another box.
router.post("/recommend-channels", async (req: Request, res: Response) => {
  try {
    const { channels, likedVideos, interests, model, provider } = req.body || {};
    const result = await recommendChannels({ channels, likedVideos, interests, model, provider });
    res.json(result);
  } catch (err: any) {
    const message = err?.message || "Wallgarden recommendation failed";
    const fallbackStatus = /stale|currently serves|refresh models/i.test(message) ? 409 : 502;
    const status = statusForError(err, fallbackStatus);
    logger.error(`[WallgardenRoutes] /recommend-channels error: ${message}`);
    res.status(status).json({ error: message, outcome: "failed" });
  }
});

// ── POST /wallgarden/brainstorm ─────────────────────────────
// Takes user interests/context, calls vLLM via prism /chat,
// returns a clean topic array
router.post("/brainstorm", async (req: Request, res: Response) => {
  try {
    const {
      interests = [],
      disliked = [],
      recentUsed = [],
      burnedQueries = [],
      searches = [],
      likedVideos = [],
      watchlist = [],
      tasteProfile,
      likedClusters,
      failedExamples,
      topicOutcomes,
      promptVariant,
      rateFit,
      domainFocus,
      seedDomains,
      numTopics,
      model,
      provider,
    } = req.body as BrainstormContext;

    if (!interests || interests.length === 0) {
      return res.status(400).json({ error: "interests array is required and must be non-empty" });
    }

    // An unknown focus is a client bug, not something to ignore: silently
    // generating the generic batch would look like the finance bias worked.
    const focusError = validateDomainFocus(domainFocus);
    if (focusError) {
      return res.status(400).json({ error: focusError });
    }

    // One structured line per brainstorm request so the finance-feed yield is
    // visible server-side: the finance share of the interests the client sent,
    // the focus the client's own-likes gate decided, and how many seed domains
    // it carried. Measurement only — none of these fields reach the prompt.
    logger.info(
      `[WallgardenRoutes] /brainstorm ${JSON.stringify({
        finance_share: financeShareOfInterests(interests),
        domain_focus: normalizeDomainFocus(domainFocus) ?? null,
        seed_domains: Array.isArray(seedDomains) ? seedDomains.length : 0,
      })}`
    );

    const raw = await brainstormTopics({
      interests,
      disliked,
      recentUsed,
      burnedQueries,
      searches,
      likedVideos,
      watchlist,
      tasteProfile,
      likedClusters,
      failedExamples,
      topicOutcomes,
      // Forwarded (it used to die here) so the arm shows in the service log.
      promptVariant,
      domainFocus,
      seedDomains,
      numTopics,
      model,
      provider,
    });

    // Grade for domain-anchoring AND fit for this viewer, drop the floating
    // abstractions and the other-person topics, and hand the client a
    // starting weight per topic. `rateFit: false` is the free-baseline arm.
    const taste = { tasteProfile, likedTitles: likedVideos, interests };
    const withFit = rateFit !== false && hasTasteEvidence(taste);
    const roles = new Map(raw.map(t => [t.topic.toLowerCase(), t.role] as const));
    const byTopic = new Map(raw.map(t => [t.topic.toLowerCase(), t] as const));
    const { rated, failedBatches, totalBatches } = await rateTopics(
      raw.map(t => t.topic),
      model,
      provider,
      withFit
        ? { taste, roles }
        : { roles },
    );
    const enriched = rated.map(r => {
      const src = byTopic.get(r.topic.toLowerCase());
      return { ...r, role: r.role || src?.role, cluster: src?.cluster };
    });

    res.json({
      // `topics` stays a plain string[] so older clients keep working.
      topics: enriched.map(r => r.topic),
      rated: enriched,
      count: enriched.length,
      generated: raw.length,
      degraded: failedBatches > 0,
      ratingFailedBatches: failedBatches,
      ratingTotalBatches: totalBatches,
      promptVariant: promptVariant || null,
      rateFit: withFit,
    });
  } catch (err: any) {
    logger.error(`[WallgardenRoutes] /brainstorm error: ${err.message}`);
    res.status(statusForError(err, 500)).json({ error: err.message });
  }
});

// ── POST /wallgarden/extract-topics ─────────────────────────
// Takes liked-video records, returns the specific niches each belongs to
// (rated for domain anchoring; C-tier dropped).
router.post("/extract-topics", async (req: Request, res: Response) => {
  try {
    const { videos, model, provider, existingTopics } = req.body as {
      videos?: LikedVideoInput[];
      model?: string;
      provider?: string;
      existingTopics?: string[];
    };

    if (!Array.isArray(videos) || videos.length === 0) {
      return res.status(400).json({ error: "videos array is required and must be non-empty" });
    }
    if (videos.length > 40) {
      return res.status(400).json({ error: "at most 40 videos per request" });
    }
    const valid = videos.filter(v => v && typeof v.id === "string" && typeof v.title === "string" && v.title.trim());
    if (valid.length === 0) {
      return res.status(400).json({ error: "no valid videos (each needs id + title)" });
    }

    const cleanExisting = sanitizeExistingTopics(existingTopics);
    const extractions = await extractVideoTopics(
      valid,
      model,
      provider,
      cleanExisting.length > 0 ? cleanExisting : undefined,
    );
    res.json({ extractions, count: extractions.length });
  } catch (err: any) {
    logger.error(`[WallgardenRoutes] /extract-topics error: ${err.message}`);
    res.status(statusForError(err, 500)).json({ error: err.message });
  }
});

// ── POST /wallgarden/taste-profile ──────────────────────────
// Summarizes the user's ENTIRE like history into a compact viewer profile.
router.post("/taste-profile", async (req: Request, res: Response) => {
  try {
    const { videos, interests = [], model, provider } = req.body as {
      videos?: string[];
      interests?: string[];
      model?: string;
      provider?: string;
    };
    if (!Array.isArray(videos) || videos.length === 0) {
      return res.status(400).json({ error: "videos array is required and must be non-empty" });
    }
    const clean = videos.filter(v => typeof v === "string" && v.trim()).slice(0, 300);
    const result = await generateTasteProfile(clean, interests, model, provider);
    res.json({ profile: result.profile, clusters: result.clusters, count: clean.length });
  } catch (err: any) {
    logger.error(`[WallgardenRoutes] /taste-profile error: ${err.message}`);
    res.status(statusForError(err, 500)).json({ error: err.message });
  }
});

// ── POST /wallgarden/judge-topics ───────────────────────────
// Grounding gate: judges candidate topics by their ACTUAL YouTube results.
router.post("/judge-topics", async (req: Request, res: Response) => {
  try {
    const { items, model, provider } = req.body as {
      items?: GroundingItem[];
      model?: string;
      provider?: string;
    };
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "items array is required and must be non-empty" });
    }
    const valid = items.filter(i => i && typeof i.topic === "string" && Array.isArray(i.titles));
    if (valid.length === 0) {
      return res.status(400).json({ error: "no valid items (each needs topic + titles[])" });
    }
    const { judged, failedBatches, totalBatches } = await judgeTopicGrounding(valid, model, provider);
    res.json({
      verdicts: judged,
      count: judged.length,
      degraded: failedBatches > 0,
      judgeFailedBatches: failedBatches,
      judgeTotalBatches: totalBatches,
    });
  } catch (err: any) {
    logger.error(`[WallgardenRoutes] /judge-topics error: ${err.message}`);
    res.status(statusForError(err, 500)).json({ error: err.message });
  }
});

// ── POST /wallgarden/similar ────────────────────────────────
// Takes a video title/query + context, returns similar topics
router.post("/similar", async (req: Request, res: Response) => {
  try {
    const {
      query,
      interests = [],
      disliked = [],
      recentUsed = [],
      burnedQueries = [],
      likedVideos = [],
      watchlist = [],
      tasteProfile,
      likedClusters,
      failedExamples,
      topicOutcomes,
      promptVariant,
      seeds,
      rateFit,
      numTopics,
      model,
      provider,
    } = req.body as SimilarContext;

    if (!query || typeof query !== "string") {
      return res.status(400).json({ error: "query string is required" });
    }

    const topics = await generateSimilarTopics({
      query,
      seeds: Array.isArray(seeds) ? seeds.filter(x => typeof x === "string") : undefined,
      interests,
      disliked,
      recentUsed,
      burnedQueries,
      likedVideos,
      watchlist,
      tasteProfile,
      likedClusters,
      // This route used to drop failedExamples on the floor — the client has
      // always sent it, and it now carries measured-ignored topics.
      failedExamples,
      topicOutcomes,
      promptVariant,
      numTopics,
      model,
      provider,
    });

    // /similar output used to enter the client's pool ungraded at weight 4.
    // Same rater as brainstorm; these are adjacent to something the user
    // already engaged with, so every one is role "adjacent".
    const taste = { tasteProfile, likedTitles: likedVideos, interests };
    const withFit = rateFit !== false && hasTasteEvidence(taste);
    const roles = new Map(topics.map(t => [t.toLowerCase(), "adjacent" as const]));
    const { rated, failedBatches, totalBatches } = await rateTopics(
      topics,
      model,
      provider,
      withFit ? { taste, roles } : { roles },
    );

    res.json({
      // `topics` keeps the ungraded list so older clients see no change.
      topics,
      count: topics.length,
      rated,
      degraded: failedBatches > 0,
      ratingFailedBatches: failedBatches,
      ratingTotalBatches: totalBatches,
      promptVariant: promptVariant || null,
      rateFit: withFit,
    });
  } catch (err: any) {
    logger.error(`[WallgardenRoutes] /similar error: ${err.message}`);
    res.status(statusForError(err, 500)).json({ error: err.message });
  }
});

type ParsedChannelBody =
  | { ok: true; channels: ChannelClassifyInput[]; model?: string; provider?: string }
  | { ok: false; error: string };

/** Validate one untrusted channel; a string means a 400 with that message. */
function parseChannelInput(channel: unknown): ChannelClassifyInput | string {
  if (!channel || typeof channel !== "object") return "each channel needs a name and titles";
  const name = "name" in channel && typeof channel.name === "string" ? channel.name.trim() : "";
  if (!name) return "each channel needs a non-empty name";
  if (name.length > 200) return `channel "${name.slice(0, 40)}..." name is too long`;
  const rawTitles = "titles" in channel && Array.isArray(channel.titles) ? channel.titles : [];
  if (rawTitles.length === 0 || rawTitles.length > 10) return `channel "${name}" needs 1 to 10 titles`;
  const titles: string[] = [];
  for (const title of rawTitles) {
    if (typeof title !== "string" || !title.trim()) return `channel "${name}" has an empty title`;
    const trimmed = title.trim();
    if (trimmed.length > 300) return `channel "${name}" has a title longer than 300 characters`;
    titles.push(trimmed);
  }
  return {
    name,
    titles,
    subs: "subs" in channel && typeof channel.subs === "number" ? channel.subs : undefined,
    verified:
      "verified" in channel && typeof channel.verified === "boolean" ? channel.verified : undefined,
  };
}

/** Validate the route body: 1-5 channels plus optional model/provider hints. */
function parseClassifyChannelsBody(body: unknown): ParsedChannelBody {
  const channels =
    body && typeof body === "object" && "channels" in body ? body.channels : undefined;
  if (!Array.isArray(channels) || channels.length === 0) {
    return { ok: false, error: "channels array is required and must be non-empty" };
  }
  if (channels.length > 5) return { ok: false, error: "at most 5 channels per request" };
  const inputs: ChannelClassifyInput[] = [];
  for (const channel of channels) {
    const parsed = parseChannelInput(channel);
    if (typeof parsed === "string") return { ok: false, error: parsed };
    inputs.push(parsed);
  }
  const model =
    body && typeof body === "object" && "model" in body && typeof body.model === "string"
      ? body.model
      : undefined;
  const provider =
    body && typeof body === "object" && "provider" in body && typeof body.provider === "string"
      ? body.provider
      : undefined;
  return { ok: true, channels: inputs, model, provider };
}

// ── POST /wallgarden/classify-channels ─────────────────────
// Channel-level gossip gate: classifies up to five channels from their recent
// titles and returns DROP/KEEP/ABSTAIN with per-title verdicts. A channel whose
// model output is unusable degrades to ABSTAIN (failed=true) instead of failing
// the whole request; only gate rejections become 503.
router.post("/classify-channels", async (req: Request, res: Response) => {
  try {
    const parsed = parseClassifyChannelsBody(req.body);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const result = await classifyChannels({
      channels: parsed.channels,
      model: parsed.model,
      provider: parsed.provider,
    });
    res.json(result);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Wallgarden channel classification failed";
    logger.error(`[WallgardenRoutes] /classify-channels error: ${message}`);
    res.status(statusForError(err, 502)).json({ error: message });
  }
});

// ── POST /wallgarden/classify-candidates ───────────────────
// Disabled: candidate classification spammed the 2-slot Jetson (~90 calls in
// 20 min) while browsers aborted at 12 s. Route returns 200 immediately with no
// LLM call so cached browser bundles remain compatible.
router.post("/classify-candidates", async (req: Request, res: Response) => {
  try {
    const {
      topic,
      candidates = [],
    } = (req.body || {}) as ClassifyCandidatesInput;

    if (!topic || typeof topic !== "string" || !topic.trim()) {
      return res.status(400).json({ error: "topic string is required" });
    }
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return res.status(400).json({ error: "candidates array is required and must be non-empty" });
    }
    if (candidates.length > 50) {
      return res.status(400).json({ error: "at most 50 candidates per request" });
    }

    const valid = candidates.filter(c => c && typeof c.id === "string" && typeof c.title === "string" && c.title.trim());
    if (valid.length === 0) {
      return res.status(400).json({ error: "no valid candidates (each needs id + title)" });
    }

    res.json({
      classifications: [],
      count: 0,
      failed: false,
      disabled: true,
    });
  } catch (err: any) {
    logger.error(`[WallgardenRoutes] /classify-candidates error: ${err.message}`);
    res.status(statusForError(err, 500)).json({ error: err.message });
  }
});

export default router;
