// src/protocol.mjs —— 上游的线格式：SSE 帧怎么读、一帧说了什么
//
// 证据来源：云盘 13.4.1 内嵌的 AI 前端（`ai-helper/assets/index0adf787a.js`）+ 真实报文形状。
// 一帧 `data:` 长这样（成功）：
//
//   { success:true, data:{
//       flowResult:{ outContent, reasoningContent, finishReason, modelType, modelName, errorMessage },
//       leadCopy:{ promptCopy, titleCopy, linkName… },
//       outputCommand:{ command },
//       sessionId, dialogueId, isTypeWriteEnd } }
//
// 两个必须记住的坑（踩过才知道）：
//   ① `outContent` / `reasoningContent` 是**累计全文**，不是这一帧的增量 → 必须自己切；
//   ② 失败也可能是 HTTP 200：`{ success:false, code, message }`（超长就是 10030301）。

/** 上游把「输入超长」放在这个码上，且 HTTP 仍是 200 */
export const OVER_LIMIT_CODE = "10030301"
/** 鉴权失败：带 x-yun-api-version 时上游回 HTTP 406（不是 401） */
export const AUTH_CODE = "01000002"
/** 模型不在白名单 */
export const MODEL_UNAVAILABLE_CODE = "01000001"

/**
 * 解析一帧负载。
 * @param {string} payload 已去掉 `data:` 前缀的字符串
 */
export function parseFrame(payload) {
  const p = String(payload ?? "").trim()
  if (!p) return { skip: true }
  if (p === "[DONE]") return { done: true }
  // 上游偶尔直接吐纯文本（不是 JSON）
  if (!p.startsWith("{")) return { text: p }

  let o
  try {
    o = JSON.parse(p)
  } catch {
    return { skip: true }
  }
  if (o && o.success === false) {
    return { error: String(o.message || o.msg || o.code || "上游返回失败"), code: String(o.code || "") }
  }

  const d = o?.data
  if (!d) return { skip: true }
  const fr = d.flowResult || {}

  const reasoning = typeof fr.reasoningContent === "string" ? fr.reasoningContent : ""
  let text = typeof fr.outContent === "string" ? fr.outContent : ""
  if (!text && typeof d.content === "string") text = d.content
  if (!text && typeof d.text === "string") text = d.text

  const copy = leadCopyText(d.leadCopy)
  const finished = fr.finishReason === "stop" || d.finishReason === "stop" || !!d.isTypeWriteEnd

  // 上游对「该有卡片在旁边」的问题会回一张功能推荐卡：正文与思考都空，只有 leadCopy
  const card =
    !String(text).trim() &&
    !String(reasoning).trim() &&
    (/^(036|021)$/.test(String(d.outputCommand?.command ?? "")) || /推荐以下功能|为您推荐|为你推荐|功能推荐/.test(copy))

  return {
    text,
    reasoning,
    done: finished,
    card,
    copy,
    model: typeof fr.modelType === "string" ? fr.modelType : "",
    error: realError(fr.errorMessage),
    sessionId: d.sessionId,
    dialogueId: d.dialogueId,
  }
}

/** `leadCopy` 可能是对象也可能是字符串，里面真正能当正文的是这几个字段 */
export function leadCopyText(lc) {
  if (!lc) return ""
  if (typeof lc === "string") return lc
  if (typeof lc !== "object") return ""
  const t = lc.promptCopy || lc.titleCopy || lc.content || ""
  return typeof t === "string" ? t.trim() : ""
}

/**
 * `flowResult.errorMessage` 在**正常响应里也可能是状态描述**（"请求成功"），
 * 所以只有当它明显是失败时才当错误。
 */
function realError(raw) {
  const s = typeof raw === "string" ? raw.trim() : ""
  if (!s) return ""
  return /失败|错误|异常|超时|拒绝|无效|error|fail|timeout|denied|invalid/i.test(s) ? s : ""
}

/**
 * 累计全文 → 增量。上游给的是「到目前为止的全文」。
 * @returns {{delta:string, prev:string}}
 */
export function diffText(prev, next) {
  const cur = String(next ?? "")
  if (!cur || cur === prev) return { delta: "", prev }
  if (cur.startsWith(prev)) return { delta: cur.slice(prev.length), prev: cur }
  // 上游把前面的内容改了：整段当新内容（宁可重复，不可丢字）
  return { delta: cur, prev: cur }
}

/**
 * 逐行读 SSE，把每帧负载交给回调。
 * @param {ReadableStream<Uint8Array>} body
 * @param {(payload:string)=>void} onPayload
 */
export async function readSse(body, onPayload) {
  if (!body) return
  const reader = body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  const eat = (line) => {
    const t = line.trim()
    if (!t || t.startsWith(":") || t.startsWith("event:") || t.startsWith("id:") || t.startsWith("retry:")) return
    onPayload(t.startsWith("data:") ? t.slice(5).trim() : t)
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    const lines = buf.split(/\r?\n/)
    buf = lines.pop() ?? ""
    for (const line of lines) eat(line)
  }
  if (buf.trim()) eat(buf)
}
