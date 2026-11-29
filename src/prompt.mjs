// src/prompt.mjs —— 把 OpenAI 的 messages 渲染成上游要的那一段文本
//
// 上游只吃一个 `dialogue` 字符串（没有 messages 数组），历史、工具结果都得压成文本。
// 另一条通道 `dialogueInput.prompt` 是自由提示词位（App 拿它放命令模板），我们用它放
// 系统提示 + 工具清单：既不会污染对话正文，也不会被当成用户说的话。

import { renderToolManual } from "./tools.mjs"

/** 单轮字符预算默认值：上游真实上限是账号级动态值（同账号 8k 过、12k 被拒都出现过） */
export const DEFAULT_BUDGET = 14000

/** 从 OpenAI 的 content（字符串或分片数组）里取文本；图片先留占位 */
export function contentToText(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return String(content)
  const parts = []
  for (const p of content) {
    if (!p || typeof p !== "object") continue
    if (p.type === "text" && typeof p.text === "string") parts.push(p.text)
    else if (p.type === "image_url" || p.type === "image") parts.push("[图片]")
    else if (p.type === "file" || p.type === "input_file") {
      const name = p.filename || p.file?.filename || p.name || ""
      // 纯文本文件可以内联；二进制只留文件名，避免把乱码塞进提示词
      const text = p.text || p.content || p.file?.text
      if (typeof text === "string" && text) parts.push(`【文件 ${name}】\n${text}`)
      else parts.push(`[文件 ${name || "未命名"}]`)
    }
  }
  return parts.join("\n")
}

/** 一条消息 → 一段文本（assistant 的工具调用也要写成模型看得懂的样子） */
export function renderMessage(m) {
  const role = String(m?.role || "")
  const text = contentToText(m?.content)
  if (role === "user") return text ? `用户：${text}` : ""
  if (role === "assistant") {
    const calls = (m?.tool_calls || []).map(
      (c) => `【工具调用 id=${c.id} name=${c.function?.name}】${c.function?.arguments || "{}"}`,
    )
    const body = [text, ...calls].filter(Boolean).join("\n")
    return body ? `助手：${body}` : ""
  }
  if (role === "tool" || role === "function") {
    const id = m?.tool_call_id ? ` id=${m.tool_call_id}` : ""
    const name = m?.name ? ` name=${m.name}` : ""
    return `【工具结果${id}${name}】\n${text || "（空）"}`
  }
  return text // system 由调用方单独处理
}

/**
 * 组装对话正文。
 *
 * 预算策略：**从最老的开始丢**，但最后一条用户消息永远保留（它是这一轮的正文，
 * 从中间挖空会出现「模型看不到问题却照答」的怪现象）。
 */
export function buildDialogue(messages, { budget = DEFAULT_BUDGET } = {}) {
  const list = (Array.isArray(messages) ? messages : []).filter((m) => m && m.role && m.role !== "system")
  const rendered = list.map(renderMessage).filter(Boolean)
  const lastUser = [...list].reverse().find((m) => m.role === "user")
  const lastText = lastUser ? renderMessage(lastUser) : ""

  let kept = rendered.slice()
  const total = () => kept.join("\n\n").length
  while (kept.length > 2 && total() > budget) kept.shift()
  let out = kept.join("\n\n")
  if (out.length > budget) {
    // 还是超（单条就巨大）：优先保住最后一条用户消息的尾部
    out = lastText && lastText.length < budget ? lastText : out.slice(0, budget)
  }
  return out
}

/**
 * 系统提示 + 工具清单。
 *
 * @param {{system?:string, tools?:Array}} opts
 */
export function buildSystemPrompt({ system = "", tools = [] } = {}) {
  const parts = []
  const sys = String(system || "").trim()
  if (sys) parts.push(sys)
  const manual = renderToolManual(tools)
  if (manual) parts.push(manual)
  // 上游会自己注入产品人格（「你是中国移动云盘的 AI 助手」），压不住也去不掉；
  // 所以只做一件事：明确本轮要靠工具时，先把「别只说不做」讲清楚。
  if (manual) {
    parts.push("需要动手时直接输出工具调用标记，不要只描述你要做什么；拿不到工具结果就不要编造结果。")
  }
  return parts.join("\n\n")
}
