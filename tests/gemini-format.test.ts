import { describe, expect, it } from "vitest";
import {
  splitModelAction,
  assertAllowedNativeFields,
  extractContents,
  extractSystemInstruction,
  mapGenerationConfig,
  mapNativeTools,
  reverseFinishReason,
  toNativeUsage,
  buildNativeResponse,
  googleErrorBody,
} from "../src/lib/gemini/format.js";

describe("splitModelAction", () => {
  it("strips models/ prefix and splits the action", () => {
    expect(splitModelAction("models/gemini-2.5-flash:generateContent")).toEqual({
      model: "gemini-2.5-flash",
      action: "generateContent",
    });
    expect(splitModelAction("gemini-2.5-flash:streamGenerateContent")).toEqual({
      model: "gemini-2.5-flash",
      action: "streamGenerateContent",
    });
    expect(splitModelAction("gemini-2.5-flash:countTokens")).toBeNull();
  });
});

describe("extractContents", () => {
  it("rejects missing contents, empty parts, and invalid role by field name", () => {
    expect(() => extractContents({})).toThrowError(
      expect.objectContaining({ field: "contents" }),
    );
    expect(() => extractContents({ contents: [{ role: "user", parts: [] }] })).toThrowError(
      expect.objectContaining({ field: "contents[0].parts" }),
    );
    expect(() =>
      extractContents({ contents: [{ role: "system", parts: [{ text: "x" }] }] }),
    ).toThrowError(expect.objectContaining({ field: "contents[0].role" }));
  });

  it("passes valid contents through verbatim", () => {
    const contents = [
      { role: "user", parts: [{ text: "oi" }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "f", args: { a: 1 }, id: "c1" }, thoughtSignature: "sig" }],
      },
    ];
    expect(extractContents({ contents })).toEqual(contents);
  });
});

describe("extractSystemInstruction", () => {
  it("joins text parts and rejects non-text parts", () => {
    expect(
      extractSystemInstruction({
        systemInstruction: { parts: [{ text: "a" }, { text: "b" }] },
      }),
    ).toBe("a\nb");
    expect(extractSystemInstruction({})).toBe("");
    expect(() =>
      extractSystemInstruction({ systemInstruction: { parts: [{ inlineData: {} }] } }),
    ).toThrowError(expect.objectContaining({ field: "systemInstruction" }));
  });
});

describe("assertAllowedNativeFields", () => {
  it("rejects unknown top-level fields by name", () => {
    expect(() => assertAllowedNativeFields({ contents: [], safetySettings: [] })).toThrowError(
      expect.objectContaining({ field: "safetySettings" }),
    );
    expect(() => assertAllowedNativeFields({ contents: [] })).not.toThrow();
  });

  it("accepts a root model field (Bifrost-style clients serialize it; URL wins)", () => {
    expect(() =>
      assertAllowedNativeFields({ model: "gemini-4-hydrogen", contents: [] }),
    ).not.toThrow();
  });
});

describe("mapGenerationConfig", () => {
  it("derives effort from thinkingLevel and carries the override", () => {
    expect(mapGenerationConfig({ thinkingConfig: { thinkingLevel: "HIGH" } })).toMatchObject({
      effort: "high",
      thinkingConfigOverride: { includeThoughts: true, thinkingLevel: "HIGH" },
    });
    expect(mapGenerationConfig({ thinkingConfig: { thinkingBudget: 0 } }).effort).toBe("off");
    expect(mapGenerationConfig({ thinkingConfig: { thinkingBudget: 512 } }).effort).toBe("medium");
    expect(mapGenerationConfig(undefined).effort).toBe("medium");
  });

  it("accepts THINKING_LEVEL_ prefixed and lowercase levels", () => {
    expect(
      mapGenerationConfig({ thinkingConfig: { thinkingLevel: "thinking_level_low" } }).effort,
    ).toBe("low");
  });

  it("rejects unknown generationConfig fields by name", () => {
    expect(() => mapGenerationConfig({ candidateCount: 2 })).toThrowError(
      expect.objectContaining({ field: "generationConfig.candidateCount" }),
    );
  });

  it("rejects an invalid thinkingLevel by name", () => {
    expect(() => mapGenerationConfig({ thinkingConfig: { thinkingLevel: "ULTRA" } })).toThrowError(
      expect.objectContaining({ field: "generationConfig.thinkingConfig.thinkingLevel" }),
    );
  });

  it("maps scalar generation fields", () => {
    expect(
      mapGenerationConfig({
        temperature: 0.5,
        topP: 0.9,
        topK: 40,
        maxOutputTokens: 128,
        stopSequences: ["END"],
        responseMimeType: "application/json",
      }),
    ).toMatchObject({
      temperature: 0.5,
      topP: 0.9,
      topK: 40,
      maxTokens: 128,
      stopSequences: ["END"],
      responseMimeType: "application/json",
    });
  });
});

describe("mapNativeTools", () => {
  it("maps googleSearch to enableWebSearch and declarations through the sanitizer", () => {
    const mapped = mapNativeTools(
      {
        tools: [
          { googleSearch: {} },
          {
            functionDeclarations: [
              {
                name: "get_weather",
                description: "Clima",
                parameters: { type: "object", properties: { city: { type: "string" } } },
              },
            ],
          },
        ],
      },
      "gemini-3.8-flash",
    );
    expect(mapped.enableWebSearch).toBe(true);
    const decls = mapped.tools?.functionDeclarations as Array<Record<string, unknown>>;
    expect(decls[0]?.name).toBe("get_weather");
    expect(decls[0]).toHaveProperty("parametersJsonSchema");
  });

  it("rejects ANY mode and unknown tool kinds by name", () => {
    expect(() =>
      mapNativeTools(
        { tools: [{ functionDeclarations: [] }], toolConfig: { functionCallingConfig: { mode: "ANY" } } },
        "gemini-3.8-flash",
      ),
    ).toThrowError(expect.objectContaining({ field: "toolConfig" }));
    expect(() => mapNativeTools({ tools: [{ codeExecution: {} }] }, "gemini-3.8-flash")).toThrowError(
      expect.objectContaining({ field: "tools[0].codeExecution" }),
    );
  });

  it("drops tools on NONE mode", () => {
    const mapped = mapNativeTools(
      {
        tools: [{ functionDeclarations: [{ name: "f", parameters: { type: "object", properties: {} } }] }],
        toolConfig: { functionCallingConfig: { mode: "NONE" } },
      },
      "gemini-3.8-flash",
    );
    expect(mapped.tools).toBeUndefined();
  });
});

describe("response mapping", () => {
  it("reverse-maps finish reasons", () => {
    expect(reverseFinishReason("length")).toBe("MAX_TOKENS");
    expect(reverseFinishReason("content_filter")).toBe("SAFETY");
    expect(reverseFinishReason("tool_calls")).toBe("STOP");
    expect(reverseFinishReason("stop")).toBe("STOP");
  });

  it("omits usageMetadata when usage is null and subtracts reasoning tokens", () => {
    expect(toNativeUsage(null)).toBeUndefined();
    expect(
      toNativeUsage({
        prompt_tokens: 5,
        completion_tokens: 11,
        total_tokens: 16,
        completion_tokens_details: { reasoning_tokens: 4 },
      }),
    ).toMatchObject({ promptTokenCount: 5, candidatesTokenCount: 7, thoughtsTokenCount: 4, totalTokenCount: 16 });
  });

  it("builds a blocked response with promptFeedback only", () => {
    const out = buildNativeResponse(
      { content: "", finishReason: "content_filter", usage: null, toolCalls: [], blockedReason: "SAFETY" },
      "gemini-2.5-flash",
      "rid-1",
    );
    expect(out).toEqual({ promptFeedback: { blockReason: "SAFETY" } });
  });

  it("reconstructs candidates with thought, text and signed tool-call parts", () => {
    const out = buildNativeResponse(
      {
        content: "",
        finishReason: "tool_calls",
        usage: {
          prompt_tokens: 3,
          completion_tokens: 2,
          total_tokens: 5,
          completion_tokens_details: { reasoning_tokens: 1 },
        },
        reasoningContent: "thinking",
        toolCalls: [
          { id: "c1", name: "get_weather", arguments: '{"city":"Rio"}', thoughtSignature: "sig-1" },
        ],
      },
      "gemini-3.8-flash",
      "rid-2",
    ) as { candidates: Array<Record<string, any>>; modelVersion: string };
    expect(out.modelVersion).toBe("gemini-3.8-flash");
    expect(out.candidates[0]?.content.parts).toEqual([
      { thought: true, text: "thinking" },
      {
        functionCall: { name: "get_weather", args: { city: "Rio" }, id: "c1" },
        thoughtSignature: "sig-1",
      },
    ]);
    expect(out.candidates[0]?.finishReason).toBe("STOP");
  });
});

describe("googleErrorBody", () => {
  it("maps HTTP codes to canonical statuses", () => {
    expect(googleErrorBody(400, "bad")).toEqual({
      error: { code: 400, message: "bad", status: "INVALID_ARGUMENT" },
    });
    expect(googleErrorBody(404, "nope").error.status).toBe("NOT_FOUND");
    expect(googleErrorBody(429, "slow").error.status).toBe("RESOURCE_EXHAUSTED");
    expect(googleErrorBody(503, "down").error.status).toBe("UNAVAILABLE");
  });
});
