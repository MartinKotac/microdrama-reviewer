import { z } from "zod";
import type { Usage } from "@/ai/usage";

const API = "https://openrouter.ai/api/v1";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "low" | "high" | "auto" } }
  | { type: "video_url"; video_url: { url: string } }
  | { type: "input_audio"; input_audio: { data: string; format: "wav" | "mp3" } };

export const text = (value: string): ContentPart => ({ type: "text", text: value });
export const jpeg = (data: Buffer): ContentPart => ({
  type: "image_url",
  image_url: { url: `data:image/jpeg;base64,${data.toString("base64")}`, detail: "high" },
});
export const mp4 = (data: Buffer): ContentPart => ({
  type: "video_url",
  video_url: { url: `data:video/mp4;base64,${data.toString("base64")}` },
});
export const wav = (data: Buffer): ContentPart => ({
  type: "input_audio",
  input_audio: { data: data.toString("base64"), format: "wav" },
});

/** The key ran out of credit. Retrying cannot help, so the review stops and says so. */
export class OutOfCreditError extends Error {
  constructor(detail: string) {
    super(`OpenRouter credit exhausted: top up at openrouter.ai/settings/credits (${detail})`);
  }
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

function apiKey(): string {
  const key = process.env.FOXELLI_OPENROUTER_API_KEY;
  if (!key) throw new ProviderError("FOXELLI_OPENROUTER_API_KEY is not set", false);
  return key;
}

export interface StructuredCall<T extends z.ZodType> {
  model: string;
  /** Label for cost accounting, e.g. "defects". */
  stage: string;
  system: string;
  content: ContentPart[];
  schema: T;
  schemaName: string;
  usage: Usage;
  reasoning?: "minimal" | "low" | "medium" | "high";
  maxTokens?: number;
}

/**
 * One chat completion that must come back as JSON matching `schema`. The schema is sent as a
 * strict json_schema and only routed to providers that enforce it; the reply is still validated
 * with zod, and a reply that does not parse is retried once.
 */
export async function callStructured<T extends z.ZodType>(call: StructuredCall<T>): Promise<z.infer<T>> {
  const body: Record<string, unknown> = {
    model: call.model,
    max_tokens: call.maxTokens ?? 8000,
    messages: [
      { role: "system", content: call.system },
      { role: "user", content: call.content },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: call.schemaName, strict: true, schema: strictJsonSchema(call.schema) },
    },
    provider: { require_parameters: true },
    usage: { include: true },
  };
  if (call.reasoning) body.reasoning = { effort: call.reasoning };

  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = await post(body, call);
      const parsed = call.schema.safeParse(parseJson(raw));
      if (parsed.success) return parsed.data;
      lastError = new ProviderError(`${call.model} returned JSON that does not match ${call.schemaName}`, true);
    } catch (error) {
      if (error instanceof OutOfCreditError) throw error;
      if (error instanceof ProviderError && !error.retryable) throw error;
      lastError = error;
    }
    if (attempt < 2) await sleep(1500 * 2 ** attempt + Math.random() * 500);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function post(body: Record<string, unknown>, call: StructuredCall<z.ZodType>): Promise<string> {
  const key = apiKey();
  let response: Response;
  try {
    response = await fetch(`${API}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "X-Title": "Microdrama Reviewer",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(240_000),
    });
  } catch (error) {
    throw new ProviderError(`Network error calling ${call.model}: ${(error as Error).message}`, true);
  }

  const payload = await response.text();
  if (response.status === 402) throw new OutOfCreditError(payload.slice(0, 200));
  if (!response.ok) {
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw new ProviderError(`${call.model} HTTP ${response.status}: ${payload.slice(0, 300)}`, retryable);
  }

  const data = JSON.parse(payload);
  if (data.error) {
    const code = Number(data.error.code) || 0;
    if (code === 402) throw new OutOfCreditError(JSON.stringify(data.error).slice(0, 200));
    throw new ProviderError(`${call.model} error: ${JSON.stringify(data.error).slice(0, 300)}`, code !== 400);
  }

  call.usage.add(call.stage, call.model, data.usage);
  const content: string = data.choices?.[0]?.message?.content ?? "";
  if (!content.trim()) {
    throw new ProviderError(`${call.model} returned an empty reply (${data.choices?.[0]?.finish_reason})`, true);
  }
  return content;
}

function parseJson(raw: string): unknown {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new ProviderError("Reply is not JSON", true);
  }
}

/**
 * Strict structured output needs every property required and no extra properties. Our schemas use
 * `.nullable()` instead of `.optional()`, so marking everything required is accurate.
 */
export function strictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
  delete json.$schema;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    const obj = node as Record<string, unknown>;
    if (obj.type === "object" && obj.properties && typeof obj.properties === "object") {
      obj.additionalProperties = false;
      obj.required = Object.keys(obj.properties);
    }
    Object.values(obj).forEach(visit);
  };
  visit(json);
  return json;
}

/** Remaining credit in USD, or null when OpenRouter does not say (e.g. no key set). */
export async function remainingCredit(): Promise<number | null> {
  const key = process.env.FOXELLI_OPENROUTER_API_KEY;
  if (!key) return null;
  const get = async (path: string) => {
    const response = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok ? ((await response.json()).data as Record<string, number | null>) : null;
  };
  try {
    const keyInfo = await get("/key");
    if (keyInfo && typeof keyInfo.limit_remaining === "number") return keyInfo.limit_remaining;
    const credits = await get("/credits");
    if (credits && typeof credits.total_credits === "number" && typeof credits.total_usage === "number") {
      return credits.total_credits - credits.total_usage;
    }
  } catch {
    // Unknown is not the same as empty: let the review try and fail on a real 402.
  }
  return null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
