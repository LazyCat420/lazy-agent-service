import express, { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";
import EmbeddingService, { MAX_BATCH_TEXTS } from "../services/EmbeddingService.ts";
import { EMBEDDING_MODEL } from "../services/EmbeddingGemma2Client.ts";
import { watchResponseDisconnect } from "../utils/AbortController.ts";
import { getErrorMessage } from "../utils/ErrorHelpers.ts";

/**
 * POST /v1/embeddings — the shared embedder in the OpenAI request/response shape,
 * so off-the-shelf clients (OpenAI SDKs, Oh My Pi, LangChain…) plug in with a base
 * URL of `http://<host>:5591/v1`. Same model, request queue and vector spaces as
 * `POST /embed`.
 *
 * Without `input_type` the symmetric `similarity` task is used: a generic client
 * embeds queries and documents through the same call, and only a symmetric
 * representation is comparable between the two. A client that can tell them apart
 * sends `input_type: "query" | "document"` (OpenAI SDKs: `extra_body`). The
 * response's extra `space` field names the vector space, for versioning an index.
 */
const router = express.Router();

const ACCEPTED_MODELS = new Set([EMBEDDING_MODEL, "google/embeddinggemma-2", "embeddinggemma"]);

function openAIError(res: Response, status: number, message: string, param: string | null = null) {
  const type = status === 429 ? "rate_limit_error" : status >= 500 ? "server_error" : "invalid_request_error";
  res.status(status).json({ error: { message, type, param, code: null } });
}

function validateOpenAIEmbeddingsBody(rawBody: Record<string, unknown> | undefined) {
  const { input, model, encoding_format: encoding, dimensions, input_type: inputType, user } = rawBody || {};
  if (model !== undefined && (typeof model !== "string" || !ACCEPTED_MODELS.has(model))) {
    return { error: { message: `Unknown embedding model "${model}"; this endpoint serves ${EMBEDDING_MODEL}`, param: "model" } };
  }
  const texts = typeof input === "string" ? [input] : input;
  if (!Array.isArray(texts) || !texts.length || texts.length > MAX_BATCH_TEXTS ||
    texts.some(text => typeof text !== "string" || !text.trim())) {
    return { error: { message: `input must be a non-empty string or 1–${MAX_BATCH_TEXTS} non-empty strings`, param: "input" } };
  }
  if (encoding !== undefined && encoding !== "float" && encoding !== "base64") {
    return { error: { message: "encoding_format must be float or base64", param: "encoding_format" } };
  }
  return {
    texts: texts as string[],
    encoding: encoding as "float" | "base64" | undefined,
    dimensions: dimensions as number | undefined,
    inputType: inputType as string | undefined,
    user: typeof user === "string" ? user : undefined,
  };
}

router.post(
  "/",
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = validateOpenAIEmbeddingsBody(req.body);
    if ("error" in parsed) {
      return openAIError(res, 400, parsed.error.message, parsed.error.param);
    }
    const { texts, encoding, dimensions, inputType, user } = parsed;
    const { controller, detach } = watchResponseDisconnect(res);
    try {
      const result = await EmbeddingService.generateMany(texts, {
        taskType: inputType || "similarity",
        dimensions,
        project: req.project || "openai-compatible",
        username: req.username || user,
        clientIp: req.clientIp,
        source: "openai",
        endpoint: "/v1/embeddings",
        signal: controller.signal,
      });
      if (controller.signal.aborted || res.writableEnded) return;
      const encode = (vector: number[]) =>
        encoding === "base64" ? Buffer.from(new Float32Array(vector).buffer).toString("base64") : vector;
      const tokens = Math.ceil(texts.reduce((sum, text) => sum + text.length, 0) / 4);
      res.json({
        object: "list",
        data: result.embeddings.map((embedding, index) => ({ object: "embedding", index, embedding: encode(embedding) })),
        model: result.model,
        usage: { prompt_tokens: tokens, total_tokens: tokens },
        space: result.space,
      });
    } catch (error: unknown) {
      if (controller.signal.aborted) return;
      openAIError(res, (error as { statusCode?: number }).statusCode || 500, getErrorMessage(error));
    } finally {
      detach();
    }
  }),
);

export default router;
