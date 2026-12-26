/**
 * Normalize OpenAI-compatible `response_format` from either an explicit object
 * (`{ type: "json_object" | "json_schema", ... }`) or string shorthand
 * (`"json_object"` or `"json_schema"` paired with `responseSchema`).
 */
export function resolveOpenAIResponseFormat(
  responseFormat: unknown,
  responseSchema?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!responseFormat) return undefined;
  if (
    typeof responseFormat === "object" &&
    !Array.isArray(responseFormat) &&
    typeof (responseFormat as { type?: unknown }).type === "string" &&
    (responseFormat as { type: string }).type
  ) {
    return responseFormat as Record<string, unknown>;
  }
  if (responseFormat === "json_object") {
    return { type: "json_object" };
  }
  if (responseFormat === "json_schema" && responseSchema) {
    return { type: "json_schema", json_schema: responseSchema };
  }
  return undefined;
}
