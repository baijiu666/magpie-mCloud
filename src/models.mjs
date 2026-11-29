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
 * 抄的是**真实账号的 config/get 白名单**（2026-11-29 真令牌实测，13 个，含型号名）。
 * 注意 Kimi / MiniMax 只在「完整目录 28 个」里，不在任何可切换白名单里：
 * 切过去上游回 `01000001 参数错误`，所以这里也不能列 —— 让用户选到一个必然失败的模型最糟。
 * 登录后 provider.models 会用账号的真实清单覆盖这份。
 */
const FALLBACK = [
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
