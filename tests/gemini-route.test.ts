import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { AccountStore } from "../src/lib/accounts/store.js";
import { applyCatalog, resetRegistryForTests } from "../src/config/models.js";
import { CATALOG } from "./fixtures/catalog.js";
import { resetConversationRegistryForTests } from "../src/lib/chat/identity.js";

const ENV = { ANTIGRAVITY_CLIENT_ID: "c", ANTIGRAVITY_CLIENT_SECRET: "s" };
let app: FastifyInstance;
let store: AccountStore;

function seed(id = "a1") {
  store.upsertAccount({
    id,
    email: `${id}@x.com`,
    refreshToken: "r",
    accessToken: "tok",
    accessExpiresAt: Date.now() + 3_600_000,
    projectId: "aicode-consumers",
  });
}

const TEXT_SSE = [
  'data: {"response":{"candidates":[{"content":{"parts":[{"text":"ola"}]}}]}}\n\n',
  'data: {"response":{"candidates":[{"content":{"parts":[]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":1,"totalTokenCount":6}}}\n\n',
  "data: [DONE]\n\n",
].join("");

function fetchOk(body = TEXT_SSE): typeof fetch {
  return vi.fn(async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(body));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
}

function fetchCapture(): { fetchImpl: typeof fetch; envelope: () => Record<string, unknown> | null } {
  let captured: Record<string, unknown> | null = null;
  const impl = vi.fn(async (_url: string, init?: RequestInit) => {
    captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(TEXT_SSE));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return { fetchImpl: impl, envelope: () => captured };
}

const BODY = { contents: [{ role: "user", parts: [{ text: "oi" }] }] };

beforeEach(() => {
  store = new AccountStore(":memory:");
  applyCatalog(CATALOG);
  resetConversationRegistryForTests();
  seed();
});

afterEach(async () => {
  await app.close();
  store.close();
  resetRegistryForTests();
});

describe("native Gemini routes", () => {
  it("generateContent returns a native-shaped response via x-goog-api-key", async () => {
    app = buildServer("test-key", { store, env: ENV, fetchImpl: fetchOk(), logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/gemini-3.8-flash:generateContent",
      headers: { "x-goog-api-key": "test-key" },
      payload: BODY,
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.candidates[0].content.parts[0].text).toBe("ola");
    expect(json.candidates[0].finishReason).toBe("STOP");
    expect(json.modelVersion).toContain("gemini-3.8-flash");
    expect(json.usageMetadata).toMatchObject({ promptTokenCount: 5, totalTokenCount: 6 });
  });

  it("accepts a models/ prefixed model param in the URL", async () => {
    app = buildServer("test-key", { store, env: ENV, fetchImpl: fetchOk(), logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/models/gemini-3.8-flash:generateContent",
      headers: { "x-goog-api-key": "test-key" },
      payload: BODY,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().candidates[0].content.parts[0].text).toBe("ola");
  });

  it("accepts a root model field in the body and lets the URL model win", async () => {
    const { fetchImpl, envelope } = fetchCapture();
    app = buildServer("test-key", { store, env: ENV, fetchImpl, logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/gemini-3.8-flash:generateContent",
      headers: { "x-goog-api-key": "test-key" },
      payload: { model: "gemini-4-hydrogen", ...BODY },
    });
    expect(res.statusCode).toBe(200);
    expect(envelope()?.model).toContain("gemini-3.8-flash");
  });

  it("also accepts the Bearer credential", async () => {
    app = buildServer("test-key", { store, env: ENV, fetchImpl: fetchOk(), logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/gemini-3.8-flash:generateContent",
      headers: { authorization: "Bearer test-key" },
      payload: BODY,
    });
    expect(res.statusCode).toBe(200);
  });

  it("rejects a wrong x-goog-api-key with 401", async () => {
    app = buildServer("test-key", { store, env: ENV, fetchImpl: fetchOk(), logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/gemini-3.8-flash:generateContent",
      headers: { "x-goog-api-key": "wrong" },
      payload: BODY,
    });
    expect(res.statusCode).toBe(401);
  });

  it("returns a Google-shaped 404 for an unknown model", async () => {
    app = buildServer("test-key", { store, env: ENV, fetchImpl: fetchOk(), logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/does-not-exist:generateContent",
      headers: { "x-goog-api-key": "test-key" },
      payload: BODY,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 404, status: "NOT_FOUND" } });
  });

  it("forwards unknown top-level and generationConfig fields to the upstream envelope", async () => {
    const { fetchImpl, envelope } = fetchCapture();
    app = buildServer("test-key", { store, env: ENV, fetchImpl, logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/gemini-3.8-flash:generateContent",
      headers: { "x-goog-api-key": "test-key" },
      payload: {
        ...BODY,
        safetySettings: [{ category: "HARM_CATEGORY_HATE_SPEECH" }],
        generationConfig: { candidateCount: 2 },
      },
    });
    expect(res.statusCode).toBe(200);
    const request = (envelope()?.request ?? {}) as Record<string, any>;
    expect(request.safetySettings).toEqual([{ category: "HARM_CATEGORY_HATE_SPEECH" }]);
    expect(request.generationConfig.candidateCount).toBe(2);
  });

  it("rejects streaming without alt=sse", async () => {
    app = buildServer("test-key", { store, env: ENV, fetchImpl: fetchOk(), logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/gemini-3.8-flash:streamGenerateContent",
      headers: { "x-goog-api-key": "test-key" },
      payload: BODY,
    });
    expect(res.statusCode).toBe(400);
  });

  it("streams native SSE events without [DONE]", async () => {
    app = buildServer("test-key", { store, env: ENV, fetchImpl: fetchOk(), logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
      headers: { "x-goog-api-key": "test-key" },
      payload: BODY,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.body).toContain('"text":"ola"');
    expect(res.body).not.toContain("[DONE]");
    expect(res.body).toContain('"finishReason":"STOP"');
  });

  it("returns 404 for an unknown action", async () => {
    app = buildServer("test-key", { store, env: ENV, fetchImpl: fetchOk(), logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/gemini-3.8-flash:countTokens",
      headers: { "x-goog-api-key": "test-key" },
      payload: BODY,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.status).toBe("NOT_FOUND");
  });

  it("lists models in Google shape", async () => {
    app = buildServer("test-key", { store, env: ENV, fetchImpl: fetchOk(), logger: false });
    const res = await app.inject({
      method: "GET",
      url: "/v1beta/models",
      headers: { "x-goog-api-key": "test-key" },
    });
    expect(res.statusCode).toBe(200);
    const names = (res.json().models as Array<{ name: string }>).map((m) => m.name);
    expect(names).toContain("models/gemini-3.8-flash");
  });

  it("sends contents upstream verbatim and honors client thinkingConfig", async () => {
    const { fetchImpl, envelope } = fetchCapture();
    app = buildServer("test-key", { store, env: ENV, fetchImpl, logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/gemini-3.8-flash:generateContent",
      headers: { "x-goog-api-key": "test-key" },
      payload: {
        contents: [{ role: "user", parts: [{ text: "oi" }] }],
        systemInstruction: { parts: [{ text: "be brief" }] },
        generationConfig: { thinkingConfig: { thinkingLevel: "XHIGH" } },
      },
    });
    expect(res.statusCode).toBe(200);
    const request = (envelope()?.request ?? {}) as {
      contents: unknown;
      systemInstruction?: { parts?: Array<{ text?: string }> };
      generationConfig?: { thinkingConfig?: unknown };
    };
    expect(request.contents).toEqual([{ role: "user", parts: [{ text: "oi" }] }]);
    expect(request.systemInstruction?.parts?.[0]?.text).toBe("be brief");
    expect(request.generationConfig?.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: "XHIGH",
    });
  });

  it("aborts the upstream stream when the client disconnects mid-stream", async () => {
    let upstreamSignal: AbortSignal | undefined;
    const hanging = vi.fn(async (_url: string, init?: RequestInit) => {
      upstreamSignal = init?.signal ?? undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(TEXT_SSE.split("\n")[0] + "\n\n"));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    app = buildServer("test-key", { store, env: ENV, fetchImpl: hanging, logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("no ephemeral port");
    const payload = JSON.stringify(BODY);
    const req = http.request(
      {
        host: "127.0.0.1",
        port: address.port,
        method: "POST",
        path: "/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
        headers: {
          "x-goog-api-key": "test-key",
          "content-type": "application/json",
          "content-length": String(payload.length),
        },
      },
      () => undefined,
    );
    req.on("error", () => undefined);
    req.write(payload);
    req.end();
    const deadline = Date.now() + 3_000;
    while (!upstreamSignal && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(upstreamSignal).toBeDefined();
    req.destroy();
    const abortDeadline = Date.now() + 3_000;
    while (upstreamSignal && !upstreamSignal.aborted && Date.now() < abortDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(upstreamSignal?.aborted).toBe(true);
  });

  it("maps an upstream definite rejection of signature-less functionCall history to Google 400", async () => {
    const rejecting = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "missing thought signature" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    ) as unknown as typeof fetch;
    app = buildServer("test-key", { store, env: ENV, fetchImpl: rejecting, logger: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1beta/models/gemini-3.8-flash:generateContent",
      headers: { "x-goog-api-key": "test-key" },
      payload: {
        contents: [
          { role: "user", parts: [{ text: "weather?" }] },
          { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Rio" } } }] },
          {
            role: "user",
            parts: [{ functionResponse: { name: "get_weather", response: { output: "sun" } } }],
          },
        ],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 400, status: "INVALID_ARGUMENT" } });
  });
});
