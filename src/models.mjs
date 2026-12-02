import { AI_BASE } from "./api.mjs"

const SDK_PACKAGE = "@ai-sdk/openai-compatible"

export const PROVIDER = "mcloud"
export const PROVIDER_NAME = "移动云盘灵犀"

const THINK_VARIANTS = Object.freeze({
  low: Object.freeze({ reasoningEffort: "low" }),
  medium: Object.freeze({ reasoningEffort: "medium" }),
  high: Object.freeze({ reasoningEffort: "high" }),
})
const NO_VARIANTS = Object.freeze({})

const FALLBACK_MODELS = [
  { id: "blian_qwen38_max", name: "Qwen3.8-Max", rate: 1.5 },
  { id: "huoshan_deepseek_v4_1_flash", name: "DeepSeek-V4.1-Flash", rate: 1 },
  { id: "huoshan_glm_5_3", name: "GLM-5.3", rate: 3.5 },
  { id: "blian_qwen38_flash", name: "Qwen3.8-Flash", rate: 0.18 },
  { id: "blian_deepseek_v4_pro", name: "DeepSeek-V4-Pro", rate: 2.5 },
  { id: "blian_deepseek_v4_flash", name: "DeepSeek-V4-Flash", rate: 1 },
  { id: "blian_qwen37_plus", name: "Qwen3.7-Plus", rate: 1.5 },
  { id: "blian_qwen36_plus", name: "Qwen3.6-Plus", rate: 1 },
  { id: "blian_qwen35_plus", name: "Qwen3.5-Plus", rate: 0.6 },
  { id: "vlm_huoshan_2_0_lite_thinking_vision", name: "豆包-2.0-Lite", rate: 1 },
  { id: "vlm_huoshan_2_0_mini_thinking_vision", name: "豆包-2.0-Mini", rate: 1 },
  { id: "moma_glm_5_2", name: "GLM-5.2", rate: 1 },
  { id: "moma_kimi_k3_1_pro", name: "Kimi-K3.1-Pro" },
  { id: "jiutian", name: "九天大模型", rate: 1 },
  { id: "Seedream-5.0-flash", name: "Seedream-5.0-flash", kind: "image" },
  { id: "Wan2.7-Image", name: "Wan2.7-Image", kind: "image" },
  { id: "Seedance-2.0", name: "Seedance2.0", kind: "video" },
  { id: "happyhorse-1.1", name: "HappyHorse1.1", kind: "video" },
  { id: "happyhorse-1.1-r2v", name: "HappyHorse1.1 (r2v)", kind: "video" },
  { id: "wan3.0-video", name: "wan3.0-video", kind: "video" },
]
const FALLBACK_RATE_BY_ID = new Map(FALLBACK_MODELS.map((model) => [model.id, model.rate]))

function rateOf(tokenRatio) {
  const text = String(tokenRatio ?? "").replace(/[~≈～〜∼]/g, "").replace(/\s+/g, "").toLowerCase()
  const match = /^x?([0-9]*\.?[0-9]+)x?$/.exec(text)
  const value = match ? Number(match[1]) : NaN
  return Number.isFinite(value) && value > 0 ? value : undefined
}

export function modelEntry({ id, name, apiId, supportsThinking = true, kind = "chat", rate, context }) {
  const isChat = kind === "chat"
  const multiplier = rateOf(rate)
  return {
    id,
    name: name || id,
    apiId: apiId || id,
    api: { id: apiId || id, url: AI_BASE, npm: SDK_PACKAGE },
    status: "active",
    variants: isChat && supportsThinking ? THINK_VARIANTS : NO_VARIANTS,
    ...(multiplier ? { rate: multiplier } : {}),
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: Number(context) || 0, output: 0 },
    modalities: isChat ? { input: ["text", "image"], output: ["text"] } : { input: ["text"], output: [kind] },
    capabilities: {
      temperature: isChat,
      reasoning: isChat && supportsThinking,
      toolcall: isChat,
      attachment: isChat,
      input: { text: true, image: isChat, audio: false, video: false, pdf: isChat },
      output: { text: isChat, image: kind === "image", video: kind === "video" },
    },
  }
}

export function fallbackModels() {
  const catalog = {}
  for (const fallbackModel of FALLBACK_MODELS) {
    catalog[fallbackModel.id] = modelEntry({
      id: fallbackModel.id,
      name: fallbackModel.name,
      kind: fallbackModel.kind,
      rate: fallbackModel.rate,
    })
  }
  return catalog
}

export function fromAccountConfig(accountConfig) {
  const catalog = {}
  for (const modelItem of accountConfig?.models || []) {
    const modelCode = String(modelItem.code || "").trim()
    if (!modelCode || catalog[modelCode]) continue
    catalog[modelCode] = modelEntry({
      id: modelCode,
      name: modelItem.name || modelCode,
      apiId: modelItem.code,
      supportsThinking: modelItem.thinking !== false,
      kind: modelItem.kind || "chat",
      rate: modelItem.rate ?? FALLBACK_RATE_BY_ID.get(modelCode),
      context: modelItem.context,
    })
  }
  return catalog
}
