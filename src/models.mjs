const SDK_PACKAGE = "@ai-sdk/openai-compatible"

export const PROVIDER = "mcloud"
export const PROVIDER_NAME = "移动云盘灵犀"

export const AI_BASE = (process.env.MCLOUD_AI_BASE || "https://ai.yun.139.com").replace(/\/+$/, "")

export const THINK_VARIANTS = Object.freeze({
  low: Object.freeze({ reasoningEffort: "low" }),
  medium: Object.freeze({ reasoningEffort: "medium" }),
  high: Object.freeze({ reasoningEffort: "high" }),
})
export const NO_VARIANTS = Object.freeze({})

const FALLBACK_MODELS = [
  { id: "blian_qwen38_max", name: "Qwen3.8-Max" },
  { id: "huoshan_deepseek_v4_1_flash", name: "DeepSeek-V4.1-Flash" },
  { id: "huoshan_glm_5_3", name: "GLM-5.3" },
  { id: "blian_qwen38_flash", name: "Qwen3.8-Flash" },
  { id: "blian_deepseek_v4_pro", name: "DeepSeek-V4-Pro" },
  { id: "blian_deepseek_v4_flash", name: "DeepSeek-V4-Flash" },
  { id: "blian_qwen37_plus", name: "Qwen3.7-Plus" },
  { id: "blian_qwen36_plus", name: "Qwen3.6-Plus" },
  { id: "blian_qwen35_plus", name: "Qwen3.5-Plus" },
  { id: "vlm_huoshan_2_0_lite_thinking_vision", name: "豆包-2.0-Lite" },
  { id: "vlm_huoshan_2_0_mini_thinking_vision", name: "豆包-2.0-Mini" },
  { id: "moma_glm_5_2", name: "GLM-5.2" },
  { id: "jiutian", name: "九天大模型" },
]

export function modelEntry({ id, name, apiId, supportsThinking = true }) {
  return {
    id,
    name: name || id,
    apiId: apiId || id,
    api: { id: apiId || id, url: AI_BASE, npm: SDK_PACKAGE },
    status: "active",
    variants: supportsThinking ? THINK_VARIANTS : NO_VARIANTS,
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 0, output: 0 },
    modalities: { input: ["text", "image"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: supportsThinking,
      toolcall: true,
      attachment: true,
      input: { text: true, image: true, audio: false, video: false, pdf: true },
      output: { text: true },
    },
  }
}

export function fallbackModels() {
  const catalog = {}
  for (const fallbackModel of FALLBACK_MODELS) catalog[fallbackModel.id] = modelEntry({ id: fallbackModel.id, name: fallbackModel.name })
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
    })
  }
  return catalog
}
