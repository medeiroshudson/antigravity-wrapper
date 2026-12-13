import type { ReasoningEffort, ThinkingConfig, ThinkingLevel } from "../../config/models.js";
import type { GeminiContent } from "../antigravity/envelope.js";
import type { TurnResult } from "../chat/turn.js";
import { buildFunctionDeclarations } from "../chat/tools.js";

/** A native request field the wrapper cannot honor; the route answers 400 naming it. */
export class NativeRequestError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = "NativeRequestError";
    Object.setPrototypeOf(this, NativeRequestError.prototype);
  }
}

function unsupported(field: string): NativeRequestError {
  return new NativeRequestError(field, `Unsupported or invalid field: ${field}`);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function splitModelAction(
  rawParam: string,
): { model: string; action: "generateContent" | "streamGenerateContent" } | null {
  const stripped = rawParam.startsWith("models/") ? rawParam.slice("models/".length) : rawParam;
  const cut = stripped.lastIndexOf(":");
  if (cut <= 0) return null;
  const model = stripped.slice(0, cut);
  const action = stripped.slice(cut + 1);
  if (action === "generateContent" || action === "streamGenerateContent") {
    return { model, action };
  }
  return null;
}

// Core fields this wrapper consumes. `model` is also core-but-ignored: some
// native clients (e.g. Bifrost's gemini provider) serialize it at the root,
// but the URL model is authoritative here. Everything else at the root is
// forwarded to the backend untouched — the backend owns the standard and
// decides what to honor or reject.
const CORE_TOP_LEVEL = new Set([
  "model",
  "contents",
  "systemInstruction",
  "generationConfig",
  "tools",
  "toolConfig",
]);

export function extractNativeExtras(body: unknown): { request: Record<string, unknown> } {
  const record = asRecord(body);
  const request: Record<string, unknown> = {};
  if (!record) return { request };
  for (const [key, value] of Object.entries(record)) {
    if (!CORE_TOP_LEVEL.has(key)) request[key] = value;
  }
  return { request };
}

export function extractContents(body: unknown): GeminiContent[] {
  const record = asRecord(body);
  const contents = record?.contents;
  if (!Array.isArray(contents) || contents.length === 0) throw unsupported("contents");
  return contents.map((item, index) => {
    const content = asRecord(item);
    if (!content || (content.role !== "user" && content.role !== "model")) {
      throw unsupported(`contents[${index}].role`);
    }
    if (!Array.isArray(content.parts) || content.parts.length === 0) {
      throw unsupported(`contents[${index}].parts`);
    }
    return { role: content.role, parts: content.parts } as GeminiContent;
  });
}

export function extractSystemInstruction(body: unknown): string {
  const record = asRecord(body);
  const instruction = asRecord(record?.systemInstruction);
  if (!instruction) return "";
  const parts = instruction.parts;
  if (!Array.isArray(parts)) throw unsupported("systemInstruction");
  const texts: string[] = [];
  for (const part of parts) {
    const record2 = asRecord(part);
    if (!record2 || typeof record2.text !== "string") throw unsupported("systemInstruction");
    texts.push(record2.text);
  }
  return texts.join("\n");
}

export interface NativeGenerationMapping {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxTokens?: number;
  stopSequences?: string[];
  responseMimeType?: string;
  responseSchema?: unknown;
  effort: ReasoningEffort;
  thinkingConfigOverride?: ThinkingConfig;
  /** Unknown generationConfig fields, forwarded to the backend untouched. */
  extraFields?: Record<string, unknown>;
}

const ALLOWED_GENERATION_FIELDS = new Set([
  "temperature",
  "topP",
  "topK",
  "maxOutputTokens",
  "stopSequences",
  "responseMimeType",
  "responseSchema",
  "thinkingConfig",
]);

const LEVEL_TO_EFFORT: Record<ThinkingLevel, ReasoningEffort> = {
  MINIMAL: "minimal",
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  XHIGH: "xhigh",
  MODEL_DEFAULT: "medium",
};

function normalizeThinkingConfig(
  raw: unknown,
): { effort: ReasoningEffort; override: ThinkingConfig } {
  const tc = asRecord(raw);
  if (!tc) throw unsupported("generationConfig.thinkingConfig");
  const levelRaw = tc.thinkingLevel;
  if (levelRaw !== undefined) {
    if (typeof levelRaw !== "string") {
      throw unsupported("generationConfig.thinkingConfig.thinkingLevel");
    }
    const normalized = levelRaw.toUpperCase().replace(/^THINKING_LEVEL_/, "");
    if (!(normalized in LEVEL_TO_EFFORT)) {
      throw unsupported("generationConfig.thinkingConfig.thinkingLevel");
    }
    const level = normalized as ThinkingLevel;
    return {
      effort: LEVEL_TO_EFFORT[level],
      override: { includeThoughts: true, thinkingLevel: level },
    };
  }
  const budget = tc.thinkingBudget;
  if (budget !== undefined) {
    if (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0) {
      throw unsupported("generationConfig.thinkingConfig.thinkingBudget");
    }
    return budget === 0
      ? { effort: "off", override: { includeThoughts: false } }
      : { effort: "medium", override: { includeThoughts: true, thinkingBudget: budget } };
  }
  return { effort: "medium", override: { includeThoughts: true } };
}

export function mapGenerationConfig(raw: unknown): NativeGenerationMapping {
  if (raw === undefined || raw === null) return { effort: "medium" };
  const gc = asRecord(raw);
  if (!gc) throw unsupported("generationConfig");
  const mapped: NativeGenerationMapping = { effort: "medium" };
  const extraFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(gc)) {
    if (!ALLOWED_GENERATION_FIELDS.has(key)) extraFields[key] = value;
  }
  if (Object.keys(extraFields).length > 0) mapped.extraFields = extraFields;
  if (typeof gc.temperature === "number") mapped.temperature = gc.temperature;
  if (typeof gc.topP === "number") mapped.topP = gc.topP;
  if (typeof gc.topK === "number") mapped.topK = gc.topK;
  if (typeof gc.maxOutputTokens === "number") mapped.maxTokens = gc.maxOutputTokens;
  if (Array.isArray(gc.stopSequences)) {
    mapped.stopSequences = gc.stopSequences.filter((s): s is string => typeof s === "string");
  }
  if (typeof gc.responseMimeType === "string") mapped.responseMimeType = gc.responseMimeType;
  if (gc.responseSchema !== undefined) mapped.responseSchema = gc.responseSchema;
  if (gc.thinkingConfig !== undefined) {
    const { effort, override } = normalizeThinkingConfig(gc.thinkingConfig);
    mapped.effort = effort;
    mapped.thinkingConfigOverride = override;
  }
  return mapped;
}

export function mapNativeTools(
  body: { tools?: unknown; toolConfig?: unknown },
  runtimeModel: string,
): {
  tools?: { functionDeclarations: unknown[] };
  enableWebSearch: boolean;
  /** Unknown tool entries (codeExecution, urlContext, …), forwarded untouched. */
  extraTools?: unknown[];
  /** The client's toolConfig, forwarded untouched for the backend to judge. */
  toolConfig?: unknown;
} {
  let enableWebSearch = false;
  const declarationsInput: Array<Record<string, unknown>> = [];
  const extraTools: unknown[] = [];
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw unsupported("tools");
    body.tools.forEach((entry, index) => {
      const tool = asRecord(entry);
      if (!tool) throw unsupported(`tools[${index}]`);
      let handled = false;
      for (const key of Object.keys(tool)) {
        if (key === "googleSearch") {
          enableWebSearch = true;
          handled = true;
        } else if (key === "functionDeclarations") {
          handled = true;
          if (Array.isArray(tool.functionDeclarations)) {
            for (const decl of tool.functionDeclarations) {
              const record = asRecord(decl);
              if (record) declarationsInput.push(record);
            }
          }
        }
      }
      if (!handled) extraTools.push(entry);
    });
  }

  const result: ReturnType<typeof mapNativeTools> = { enableWebSearch };
  if (body.toolConfig !== undefined) result.toolConfig = body.toolConfig;
  if (extraTools.length > 0) result.extraTools = extraTools;
  if (declarationsInput.length === 0) return result;
  const built = buildFunctionDeclarations(declarationsInput, runtimeModel);
  if (built.diagnostics.length > 0) {
    const first = built.diagnostics[0]!;
    throw new NativeRequestError(first.field, first.reason);
  }
  result.tools = built.declarations;
  return result;
}

export function reverseFinishReason(reason: string): string {
  switch (reason) {
    case "length":
      return "MAX_TOKENS";
    case "content_filter":
      return "SAFETY";
    default:
      return "STOP";
  }
}

export function toNativeUsage(
  usage: TurnResult["usage"],
): Record<string, number> | undefined {
  if (!usage) return undefined;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0;
  return {
    promptTokenCount: usage.prompt_tokens,
    candidatesTokenCount: Math.max(0, usage.completion_tokens - reasoning),
    thoughtsTokenCount: reasoning,
    cachedContentTokenCount: usage.prompt_tokens_details?.cached_tokens ?? 0,
    totalTokenCount: usage.total_tokens,
  };
}

function resultParts(result: TurnResult): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  if (result.reasoningContent) parts.push({ thought: true, text: result.reasoningContent });
  if (result.content) parts.push({ text: result.content });
  for (const call of result.toolCalls) {
    let args: unknown = {};
    try {
      args = JSON.parse(call.arguments) as unknown;
    } catch {
      args = {};
    }
    parts.push({
      functionCall: { name: call.name, args, ...(call.id ? { id: call.id } : {}) },
      ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
    });
  }
  return parts;
}

export function buildNativeResponse(
  result: TurnResult,
  runtimeModel: string,
  responseId: string,
): Record<string, unknown> {
  if (result.blockedReason) {
    return { promptFeedback: { blockReason: result.blockedReason } };
  }
  const usage = toNativeUsage(result.usage);
  return {
    candidates: [
      {
        content: { role: "model", parts: resultParts(result) },
        finishReason: reverseFinishReason(result.finishReason),
        index: 0,
        ...(result.groundingMetadata ? { groundingMetadata: result.groundingMetadata } : {}),
      },
    ],
    ...(usage ? { usageMetadata: usage } : {}),
    modelVersion: runtimeModel,
    responseId,
  };
}

export function buildNativeDeltaChunk(
  parts: unknown[],
  opts: { finishReason?: string; usage?: TurnResult["usage"] } = {},
): Record<string, unknown> {
  const usage = toNativeUsage(opts.usage ?? null);
  return {
    candidates: [
      {
        content: { role: "model", parts },
        index: 0,
        ...(opts.finishReason ? { finishReason: opts.finishReason } : {}),
      },
    ],
    ...(usage ? { usageMetadata: usage } : {}),
  };
}

const CANONICAL: Record<number, string> = {
  400: "INVALID_ARGUMENT",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  429: "RESOURCE_EXHAUSTED",
  499: "CANCELLED",
  503: "UNAVAILABLE",
};

export function googleErrorBody(
  httpStatus: number,
  message: string,
): { error: { code: number; message: string; status: string } } {
  return {
    error: {
      code: httpStatus,
      message,
      status: CANONICAL[httpStatus] ?? "INTERNAL",
    },
  };
}
