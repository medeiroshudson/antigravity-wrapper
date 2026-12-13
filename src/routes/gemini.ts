import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getPublicModels, resolveRuntimeModel } from "../config/models.js";
import type { AccountStore } from "../lib/accounts/store.js";
import { AccountService } from "../lib/accounts/service.js";
import { ClientDisconnectedError } from "../lib/antigravity/errors.js";
import { AllAccountsFailedError, TurnRunner } from "../lib/chat/turn.js";
import { getConversationRegistry } from "../lib/chat/identity.js";
import { getAccountService, getStore } from "../lib/runtime.js";
import {
  NativeRequestError,
  buildNativeDeltaChunk,
  buildNativeResponse,
  extractContents,
  extractNativeExtras,
  extractSystemInstruction,
  googleErrorBody,
  mapGenerationConfig,
  mapNativeTools,
  reverseFinishReason,
  splitModelAction,
  toNativeUsage,
} from "../lib/gemini/format.js";
import { mapTurnError, poolDetailMessage, wireClientDisconnect } from "./chat.js";

interface GeminiDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  store?: AccountStore;
}

function sendGoogleError(reply: FastifyReply, status: number, message: string): void {
  reply.status(status).send(googleErrorBody(status, message));
}

export async function geminiRoutes(app: FastifyInstance, deps: GeminiDeps = {}): Promise<void> {
  app.get("/v1beta/models", async (request, reply) => {
    const store = deps.store ?? getStore(deps.env);
    const activeIds = new Set(
      store
        .listAccounts()
        .filter((account) => account.enabled && account.status !== "invalid")
        .map((account) => account.id),
    );
    const models = getPublicModels(activeIds, Date.now()).map((model) => ({
      name: `models/${model.id}`,
      displayName: model.label,
      ...(model.contextWindow > 0 ? { inputTokenLimit: model.contextWindow } : {}),
      ...(model.maxTokens > 0 ? { outputTokenLimit: model.maxTokens } : {}),
      supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
    }));
    reply.status(200).send({ models });
  });

  const handlePost = async (
    request: FastifyRequest<{ Querystring: { alt?: string } }>,
    reply: FastifyReply,
    modelAction: string,
  ): Promise<void> => {
      const log = request.log;
      const body = request.body as unknown;
      const split = splitModelAction(modelAction);
      if (!split) {
        sendGoogleError(reply, 404, `model action not found: ${modelAction}`);
        return;
      }
      const { model, action } = split;
      const streaming = action === "streamGenerateContent";
      if (streaming && request.query.alt !== "sse") {
        sendGoogleError(reply, 400, "streamGenerateContent requires ?alt=sse");
        return;
      }

      const store = deps.store ?? getStore(deps.env);
      const activeIds = new Set(
        store
          .listAccounts()
          .filter((account) => account.enabled && account.status !== "invalid")
          .map((account) => account.id),
      );
      const publicModels = getPublicModels(activeIds, Date.now());
      const known =
        publicModels.some((candidate) => candidate.id === model) ||
        publicModels.some((candidate) => candidate.variants.some((v) => v.runtimeId === model));
      if (!known) {
        sendGoogleError(reply, 404, `model not found: ${model}`);
        return;
      }

      let contents;
      let systemInstruction: string;
      let generation;
      let mappedTools;
      try {
        contents = extractContents(body);
        systemInstruction = extractSystemInstruction(body);
        const record = body as { generationConfig?: unknown; tools?: unknown; toolConfig?: unknown };
        generation = mapGenerationConfig(record.generationConfig);
        const isVariant = publicModels.some((candidate) =>
          candidate.variants.some((v) => v.runtimeId === model),
        );
        const runtimeModel = isVariant
          ? model
          : resolveRuntimeModel(model, generation.effort, activeIds, Date.now());
        mappedTools = { ...mapNativeTools(record, runtimeModel), runtimeModel };
      } catch (error) {
        if (error instanceof NativeRequestError) {
          sendGoogleError(reply, 400, error.message);
          return;
        }
        throw error;
      }

      const runtimeModel = mappedTools.runtimeModel;
      const accounts = deps.store
        ? new AccountService({ store: deps.store, env: deps.env, fetchImpl: deps.fetchImpl, logger: log })
        : getAccountService(deps.env, log);
      const allDenied =
        activeIds.size > 0 &&
        [...activeIds].every((id) => accounts.getModelAccess(id, runtimeModel) === "denied");

      const runner = new TurnRunner({
        accounts,
        env: deps.env,
        fetchImpl: deps.fetchImpl,
        logger: log,
        identities: getConversationRegistry(),
      });
      const turnInput = {
        runtimeModel,
        contents,
        systemInstruction,
        effort: generation.effort,
        thinkingConfigOverride: generation.thinkingConfigOverride,
        tools: mappedTools.tools,
        maxTokens: generation.maxTokens,
        temperature: generation.temperature,
        topP: generation.topP,
        topK: generation.topK,
        stopSequences: generation.stopSequences,
        responseMimeType: generation.responseMimeType,
        responseSchema: generation.responseSchema,
        enableWebSearch: mappedTools.enableWebSearch,
        extraTools: mappedTools.extraTools,
        toolConfig: mappedTools.toolConfig,
        extraRequestFields: extractNativeExtras(body).request,
        extraGenerationConfigFields: generation.extraFields,
      };

      const fail = (error: unknown): boolean => {
        if (error instanceof ClientDisconnectedError) {
          log.info({ model, runtimeModel }, "client disconnected");
          return true;
        }
        const poolDetail = poolDetailMessage(
          model,
          accounts.poolSummary(runtimeModel).soonestCooldownUntil,
        );
        const mapped = mapTurnError(
          error,
          model,
          error instanceof AllAccountsFailedError ? 503 : 502,
          poolDetail,
          error instanceof AllAccountsFailedError && error.failures.length === 0 && allDenied,
        );
        const message =
          ((mapped.body.error as { message?: string }).message ?? "error") as string;
        sendGoogleError(reply, mapped.status, message);
        return false;
      };

      if (!streaming) {
        try {
          const { result } = await runner.run(turnInput);
          reply.status(200).send(buildNativeResponse(result, runtimeModel, randomUUID()));
        } catch (error) {
          if (error instanceof ClientDisconnectedError) {
            log.info({ model, runtimeModel }, "client disconnected");
            return;
          }
          fail(error);
        }
        return;
      }

      const disconnect = new AbortController();
      wireClientDisconnect(reply.raw, disconnect);
      let started = false;
      const flushHead = (): void => {
        if (started) return;
        started = true;
        reply.hijack();
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          "x-accel-buffering": "no",
        });
      };
      const writeEvent = (payload: unknown): void => {
        flushHead();
        reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      try {
        const { result } = await runner.run(turnInput, {
          signal: disconnect.signal,
          onDelta: (text) => {
            if (disconnect.signal.aborted || reply.raw.destroyed) {
              throw new ClientDisconnectedError("client disconnected");
            }
            writeEvent(buildNativeDeltaChunk([{ text }]));
          },
          onReasoningDelta: (text) => {
            if (disconnect.signal.aborted || reply.raw.destroyed) {
              throw new ClientDisconnectedError("client disconnected");
            }
            writeEvent(buildNativeDeltaChunk([{ thought: true, text }]));
          },
        });
        if (result.blockedReason) {
          writeEvent({ promptFeedback: { blockReason: result.blockedReason } });
        } else {
          const toolParts = result.toolCalls.map((call) => {
            let args: unknown = {};
            try {
              args = JSON.parse(call.arguments) as unknown;
            } catch {
              args = {};
            }
            return {
              functionCall: { name: call.name, args, ...(call.id ? { id: call.id } : {}) },
              ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
            };
          });
          const usage = toNativeUsage(result.usage);
          writeEvent({
            candidates: [
              {
                content: { role: "model", parts: toolParts },
                index: 0,
                finishReason: reverseFinishReason(result.finishReason),
                ...(result.groundingMetadata ? { groundingMetadata: result.groundingMetadata } : {}),
              },
            ],
            ...(usage ? { usageMetadata: usage } : {}),
          });
        }
      } catch (error) {
        if (error instanceof ClientDisconnectedError) {
          log.info({ model, runtimeModel }, "client disconnected");
          return;
        }
        if (!started) {
          fail(error);
          return;
        }
        const poolDetail = poolDetailMessage(
          model,
          accounts.poolSummary(runtimeModel).soonestCooldownUntil,
        );
        const mapped = mapTurnError(
          error,
          model,
          error instanceof AllAccountsFailedError ? 503 : 502,
          poolDetail,
          error instanceof AllAccountsFailedError && error.failures.length === 0 && allDenied,
        );
        const message =
          ((mapped.body.error as { message?: string }).message ?? "error") as string;
        writeEvent(googleErrorBody(mapped.status, message));
      } finally {
        if (started) reply.raw.end();
      }
  };

  app.post<{ Params: { modelAction: string }; Querystring: { alt?: string } }>(
    "/v1beta/models/:modelAction",
    async (request, reply) => handlePost(request, reply, request.params.modelAction),
  );
  // Some clients embed the resource-name prefix in the path itself.
  app.post<{ Params: { modelAction: string }; Querystring: { alt?: string } }>(
    "/v1beta/models/models/:modelAction",
    async (request, reply) => handlePost(request, reply, `models/${request.params.modelAction}`),
  );
}
