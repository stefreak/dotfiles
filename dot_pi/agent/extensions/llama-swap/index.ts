import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

// Dynamic model discovery for the local llama-swap server.
//
// The model catalog is fetched from GET /v1/models on every model refresh
// (including opening /model), so adding or removing a model in
// llama-swap's config.yaml is enough — no Pi-side list to maintain.
// Name, input modalities, context window, and reasoning metadata come
// from the server when it reports them. Pi-specific policy that the
// server cannot express (maximum output cap, conservative defaults for
// unreported metadata, special thinking maps) lives in models.json as
// per-model overrides for the affected model ids only.

const PROVIDER_ID = "llama-swap";
const DEFAULT_BASE_URL = "http://inference.tail6a6911.ts.net:8080/v1";
const DEFAULT_CONTEXT_WINDOW = 262144;
// Output cap scales with the context window: 81920 at 256K, so 327680 at
// 1M. The server may override per model via meta.llamaswap.max_tokens.
const MAX_TOKENS_PER_CONTEXT = 81920 / 262144;

const PositiveInteger = Type.Integer({ minimum: 1 });

const LlamaSwapModel = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    name: Type.Optional(Type.String()),
    context_window: Type.Optional(PositiveInteger),
    context_length: Type.Optional(PositiveInteger),
    architecture: Type.Optional(
      Type.Object(
        {
          input_modalities: Type.Optional(Type.Array(Type.String())),
          output_modalities: Type.Optional(Type.Array(Type.String())),
        },
        { additionalProperties: true },
      ),
    ),
    capabilities: Type.Optional(
      Type.Object(
        {
          embeddings: Type.Optional(Type.Boolean()),
          reranker: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: true },
      ),
    ),
    reasoning: Type.Optional(
      Type.Object(
        {
          supported_efforts: Type.Optional(Type.Array(Type.String())),
        },
        { additionalProperties: true },
      ),
    ),
    meta: Type.Optional(
      Type.Object(
        {
          n_ctx: Type.Optional(PositiveInteger),
          llamaswap: Type.Optional(
            Type.Object(
              {
                context_window: Type.Optional(PositiveInteger),
                max_tokens: Type.Optional(PositiveInteger),
                reasoning: Type.Optional(
                  Type.Object(
                    {
                      supported: Type.Optional(Type.Boolean()),
                      efforts: Type.Optional(Type.Array(Type.String())),
                    },
                    { additionalProperties: true },
                  ),
                ),
              },
              { additionalProperties: true },
            ),
          ),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
);

const ModelList = Type.Object(
  { data: Type.Array(LlamaSwapModel) },
  { additionalProperties: true },
);

type LlamaSwapModelInfo = Static<typeof LlamaSwapModel>;

function baseUrl(): string {
  const raw = process.env.LLAMA_SWAP_BASE_URL?.trim();
  if (!raw) return DEFAULT_BASE_URL;
  // Accept either the inference base (…/v1) or the server root.
  return raw.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1";
}

function isChatModel(model: LlamaSwapModelInfo): boolean {
  if (model.capabilities?.embeddings || model.capabilities?.reranker) return false;
  const inputs = model.architecture?.input_modalities;
  if (inputs && !inputs.includes("text")) return false;
  const outputs = model.architecture?.output_modalities;
  if (outputs && !outputs.includes("text")) return false;
  return true;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function thinkingLevelMap(efforts: readonly string[] | undefined) {
  if (!efforts || efforts.length === 0) return undefined;
  const map: Record<string, string | null> = {};
  for (const level of THINKING_LEVELS) {
    if (level === "off") {
      map.off = efforts.includes("none") ? "none" : efforts.includes("off") ? "off" : null;
    } else {
      map[level] = efforts.includes(level) ? level : null;
    }
  }
  return Object.values(map).some((value) => value !== null) ? map : undefined;
}

function toPiModel(model: LlamaSwapModelInfo) {
  const contextWindow =
    model.context_window ??
    model.context_length ??
    model.meta?.n_ctx ??
    model.meta?.llamaswap?.context_window ??
    DEFAULT_CONTEXT_WINDOW;
  const efforts = model.meta?.llamaswap?.reasoning?.efforts ?? model.reasoning?.supported_efforts;
  const reasoning =
    model.meta?.llamaswap?.reasoning?.supported ?? model.reasoning !== undefined;
  return {
    id: model.id,
    name: model.name ?? model.id,
    reasoning,
    thinkingLevelMap: reasoning ? thinkingLevelMap(efforts) : undefined,
    input: model.architecture?.input_modalities?.includes("image")
      ? (["text", "image"] as const)
      : (["text"] as const),
    contextWindow,
    maxTokens: Math.min(
      model.meta?.llamaswap?.max_tokens ?? Math.round(contextWindow * MAX_TOKENS_PER_CONTEXT),
      contextWindow,
    ),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

// Thrown only when the server is unreachable or returns an HTTP error at
// startup. Distinguishing this from parse/programming errors lets the
// factory register an empty provider and retry later via refreshModels.
class LlamaSwapUnavailableError extends Error {}

async function fetchModels(signal?: AbortSignal) {
  const response = await fetch(`${baseUrl()}/models`, {
    signal,
    headers: { Authorization: "Bearer ollama" },
  });
  if (!response.ok) {
    throw new LlamaSwapUnavailableError(`llama-swap /v1/models returned HTTP ${response.status}`);
  }
  const payload = Value.Parse(ModelList, await response.json());
  return payload.data.filter(isChatModel).map(toPiModel);
}

async function refreshModels(context: { signal: AbortSignal }) {
  return fetchModels(context.signal);
}

export default async function (pi: ExtensionAPI) {
  // Fetch once at startup so --list-models and the first /model render see
  // the catalog without waiting for a refresh. If the server is down, pi
  // starts with an empty provider and refreshModels repopulates it on the
  // next model refresh.
  let models: ReturnType<typeof fetchModels> extends Promise<infer T> ? T : never = [];
  try {
    models = await fetchModels();
  } catch (error: unknown) {
    // Only an unreachable server at startup is recoverable: register an
    // empty provider and let refreshModels repopulate it on demand.
    // Anything else (bad payload shape, programming errors) must crash.
    if (!(error instanceof LlamaSwapUnavailableError) && !(error instanceof TypeError)) {
      throw error;
    }
  }
  pi.registerProvider(PROVIDER_ID, {
    name: "llama-swap",
    baseUrl: baseUrl(),
    // Placeholder: llama-swap has no auth; pi still requires a key to
    // consider the provider usable.
    apiKey: "ollama",
    api: "openai-completions",
    compat: {
      supportsDeveloperRole: true,
      supportsReasoningEffort: false,
      thinkingFormat: "qwen-chat-template",
    },
    models,
    refreshModels,
  });
}
