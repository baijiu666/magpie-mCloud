// src/chat.mjs —— 一轮对话的编排：组提示词 → 打上游 → 切流 → 收工具调用
//
// 三层各管一件事，别混：
//   protocol.mjs  帧怎么读
//   prompt.mjs    消息怎么变文本
//   chat.mjs      一次请求怎么跑完（含超长降级、工具解析）
//
// 这里没有全局状态：并发请求靠参数传，不靠单例 —— 多账号同时跑不会串号。

import { UpstreamError, postChat } from "./api.mjs"
import { DEFAULT_BUDGET, buildDialogue, buildSystemPrompt } from "./prompt.mjs"
import { OVER_LIMIT_CODE, diffText, parseFrame, readSse } from "./protocol.mjs"
import { createMarkerSplitter, extractToolCalls } from "./tools.mjs"

/** 字符 → token 的粗估（CJK 约 1 字 1 token，其它约 4 字符 1 token） */
export function estimateTokens(text) {
  const s = String(text || "")
  if (!s) return 0
  let cjk = 0
  for (const ch of s) if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cjk++
  return Math.round(cjk + (s.length - cjk) / 4)
}

/** 上游返回了非 SSE / 非 2xx：把错误体读成一个可翻译的 Error */
export async function errorFromResponse(res) {
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* 保留原文 */
  }
  const message = String(json?.message || json?.msg || json?.error?.message || text.slice(0, 300) || `HTTP ${res.status}`)
  return new UpstreamError(message, { status: res.status, code: String(json?.code || ""), body: text.slice(0, 2000) })
}

/**
 * 跑一轮。
 *
 * @param {{
 *   authorization: string, userId: string, messages: Array, tools?: Array,
 *   system?: string, thinking?: boolean, webSearch?: boolean, sessionId?: string,
 *   budget?: number, signal?: AbortSignal, fetchImpl?: typeof fetch,
 *   onDelta?: (t:string)=>void, onReasoning?: (t:string)=>void,
 * }} opts
 * @returns {Promise<{text:string, reasoning:string, toolCalls:Array, model:string,
 *   error:string, code:string, rejected:string[], budget:number, promptText:string}>}
 */
export async function runTurn(opts) {
  const {
    authorization,
    userId,
    messages,
    tools = [],
    system = "",
    thinking = false,
    webSearch = false,
    sessionId = "",
    attachment,
    signal,
    fetchImpl = fetch,
    onDelta = () => {},
    onReasoning = () => {},
  } = opts

  let budget = Number(opts.budget) || DEFAULT_BUDGET
  const maxRetry = 2

  for (let attempt = 0; ; attempt++) {
    const dialogue = buildDialogue(messages, { budget })
    const promptText = buildSystemPrompt({ system, tools })
    const { res } = await postChat({
      authorization,
      userId,
      dialogue,
      prompt: promptText,
      thinking,
      webSearch,
      sessionId,
      attachment,
      signal,
      fetchImpl,
    })

    const ctype = res.headers.get("content-type") || ""
    if (!res.ok || ctype.includes("application/json")) throw await errorFromResponse(res)
    if (!res.body) {
      const err = new Error("上游没有返回流（body 为空）")
      err.status = 502
      throw err
    }

    const splitter = createMarkerSplitter({ enabled: tools.length > 0 })
    let reasoning = ""
    let prevReason = ""
    let error = ""
    let code = ""
    let model = ""
    let emitted = false
    let card = false

    await readSse(res.body, (payload) => {
      const f = parseFrame(payload)
      if (!f || f.skip) return
      if (f.error) {
        error = f.error
        code = f.code || ""
      }
      if (f.model) model = f.model
      if (f.card) card = true
      if (f.reasoning) {
        const d = diffText(prevReason, f.reasoning)
        prevReason = d.prev
        if (d.delta && !error) {
          reasoning += d.delta
          onReasoning(d.delta)
        }
      }
      if (f.text) {
        const delta = splitter.push(f.text)
        if (delta) {
          emitted = true
          onDelta(delta)
        }
      }
    })

    // 超长：上游是 200 + 帧里报错。此时若一个字都还没发出去，就缩预算重来（对客户端无缝）
    if (error && code === OVER_LIMIT_CODE && !emitted && attempt < maxRetry && budget > 2000) {
      budget = Math.max(2000, Math.floor(budget / 2))
      continue
    }

    const tail = splitter.flush()
    if (tail) {
      emitted = true
      onDelta(tail)
    }

    const full = splitter.text
    const { calls, text, rejected } = extractToolCalls(full, tools)

    return {
      // 正文（标记已剥掉）。流式时这部分已经通过 onDelta 发出去了，这里是同一份
      text,
      reasoning,
      toolCalls: error ? [] : calls,
      model,
      error,
      code,
      card: card && !text.trim(),
      rejected,
      budget,
      promptText,
    }
  }
}
