// src/models.mjs —— magpie 眼里的「模型」长什么样
//
// 云盘的模型是**账号级**的：能选哪些由 /chat/config/get 的 modelList 决定，
// 每个条目带 modelType（内部码）、description（展示名）、defaultMode（当前生效）、
// enableSetThinking / enableNetworkSearch（这个模型支不支持那两个开关）。
// 所以本文件只负责两件事：把上游条目换成 magpie 的条目形状；在没有账号时给一份兜底表。

const SDK = "@ai-sdk/openai-compatible"

export const PROVIDER = "yun139"
export const PROVIDER_NAME = "移动云盘灵犀"

/** 对话网关（真实请求发这里；loader 会按路径分流） */
export const AI_BASE = (process.env.MCLOUD_AI_BASE || "https://ai.yun.139.com").replace(/\/+$/, "")

/** 思考档位：上游只有布尔开关，档位是客户端概念，三个档都翻成「开」 */
export const THINK_VARIANTS = Object.freeze({
  low: Object.freeze({ reasoningEffort: "low" }),
  medium: Object.freeze({ reasoningEffort: "medium" }),
  high: Object.freeze({ reasoningEffort: "high" }),
})
export const NO_VARIANTS = Object.freeze({})

/**
 * 未登录时的兜底清单。
 *
 * 这些是 App 模型弹层里出现过的名字（展示名照抄）。`apiId` 故意等于 `id`：
 * 没有账号就问不到内部 modelType，编一个只会让「切换模型」带着假码打上游。
 * 登录后 provider.models 会用 /chat/config/get 的真实清单覆盖它。
 */
const FALLBACK = [
  { id: "qwen3.8-max", name: "Qwen3.8-Max" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "glm-5.2", name: "GLM-5.2" },
  { id: "qwen3.8-flash", name: "Qwen3.8-Flash" },
  { id: "qwen3.7-plus", name: "Qwen3.7-Plus" },
  { id: "qwen3.6-plus", name: "Qwen3.6-Plus" },
  { id: "qwen3.5-plus", name: "Qwen3.5-Plus" },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" },
  { id: "deepseek-v4-flash", name: "DeepSeek-V4-Flash" },
  { id: "doubao-seed-2.0-lite", name: "豆包 Seed 2.0 Lite" },
  { id: "kimi-k3", name: "Kimi K3" },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
]

/**
 * 一条 magpie 模型条目。
 *
 * `limit.context / output` 写 0：上游的 maxInputLength 是**标称值**，真实可用长度是
 * 账号级动态额度（同一账号 8k 字符过、12k 被拒都出现过），所以我按字符预算自己裁，
 * 不给宿主一个会骗人的数字。
 */
export function modelEntry({ id, name, apiId, supportsThinking = true }) {
  return {
    id,
    name: name || id,
    apiId: apiId || id,
    api: { id: apiId || id, url: AI_BASE, npm: SDK },
    status: "active",
    // 模型自己支持思考才挂档位；不支持的模型挂上去是误导（选了什么也不会发生）
    variants: supportsThinking ? THINK_VARIANTS : NO_VARIANTS,
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 0, output: 0 },
    modalities: { input: ["text", "image"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: supportsThinking,
      // 工具调用由本插件模拟（上游没有原生协议）：模型吐标记，我们转成标准 tool_calls
      toolcall: true,
      // 图片/文档会先传进用户自己的云盘换 fileId，再作为附件交给上游
      attachment: true,
      input: { text: true, image: true, audio: false, video: false, pdf: true },
      output: { text: true },
    },
  }
}

/** 兜底目录（未登录 / 上游问不到时用，避免那行显示 "0 models"） */
export function fallbackModels() {
  const out = {}
  for (const m of FALLBACK) out[m.id] = modelEntry({ id: m.id, name: m.name })
  return out
}

/**
 * config/get 的 modelList → magpie 目录。
 * @param {{models: Array<{code:string,name:string,thinking:boolean}>}} cfg
 */
export function fromAccountConfig(cfg) {
  const out = {}
  for (const m of cfg?.models || []) {
    const id = String(m.code || "").trim()
    if (!id || out[id]) continue
    out[id] = modelEntry({ id, name: m.name || id, apiId: m.code, supportsThinking: m.thinking !== false })
  }
  return out
}

export function isEmptyCatalog(catalog) {
  return !catalog || Object.keys(catalog).length === 0
}
