// src/tools.mjs —— 工具调用：上游不支持，我们自己把它「约定」出来
//
// 事实（APK 里穷举过）：上游请求体**没有** tools / function calling 字段；
// 工具在协议里只有「服务端 → 客户端」的展示块（blockType:"tool"）。
// 所以想让 magpie 里的 agent 真能用工具，只有一条路：
//
//   客户端声明 tools → 我们把工具清单写进提示词 → 模型按约定吐标记
//   → 我们解析成标准 tool_calls 交给客户端 → 客户端执行 → 结果作为 role:"tool" 回灌提示词
//
// 这个模块负责其中三件纯逻辑：写清单、切增量（别把标记漏给用户）、解析与校验。

/** 标记格式：一行一个，便于模型稳定输出，也便于我们切流 */
export const MARKER_OPEN = "<tool_call>"
export const MARKER_CLOSE = "</tool_call>"
/** 兼容模型偶尔套的包装层 */
const WRAPPER_RE = /<\/?tool_calls\s*>/gi

/** 把工具清单渲染成提示词。描述与参数都要给，否则模型只能瞎猜参数名。 */
export function renderToolManual(tools) {
  if (!Array.isArray(tools) || !tools.length) return ""
  const lines = tools.map((t) => {
    const fn = t?.function || t || {}
    const params = fn.parameters ? JSON.stringify(fn.parameters) : '{"type":"object","properties":{}}'
    return `- ${fn.name}：${String(fn.description || "（无描述）").replace(/\s+/g, " ")}\n  参数 schema：${params}`
  })
  return [
    "## 工具调用",
    "",
    "你可以调用下面这些工具来真正做事。**需要调用时**，直接输出（可连续多行、每行一个）：",
    `${MARKER_OPEN}{"name":"工具名","arguments":{参数对象}}${MARKER_CLOSE}`,
    "",
    "可用的工具：",
    ...lines,
    "",
    "规则：",
    "1. `arguments` 必须是合法 JSON 对象，字段名严格按上面的 schema，必填项不能缺；",
    "2. 标记必须原样写出，不要放进代码块、不要转义、不要在标记前后加解释性的话；",
    "3. 一次可以调用多个工具（每行一个标记）；",
    "4. 不需要动手、只需要回答时，**不要**输出标记；",
    "5. 你会拿到形如 `【工具结果 id=… name=…】` 的回灌内容，据此继续；不要假装自己已经执行过。",
  ].join("\n")
}

/**
 * 流式安全切割器。
 *
 * 难点：模型是逐字吐的，`<tool_call>` 可能在任意位置出现。如果边收边发，
 * 用户会先看到半截标记再被撤掉。所以规则是：
 *   · 一旦出现标记起点，之后的内容一律不再当正文发；
 *   · 末尾可能是「标记的前缀」（如刚收到 `<tool_c`）时先扣住，等下一帧再判。
 */
export function createMarkerSplitter({ enabled = true } = {}) {
  let full = "" // 已收到的全文
  let emitted = 0 // 已作为正文发出的字节数
  let cut = -1 // 标记起点（-1 = 还没出现）

  const isPrefix = (tail) => MARKER_OPEN.startsWith(tail) || "<tool_calls>".startsWith(tail) || "<｜".startsWith(tail)

  return {
    /** 喂一段累计全文，返回这次可以安全发出去的增量（可能为空串） */
    push(text) {
      full = String(text ?? "")
      if (!enabled) {
        // 客户端没声明工具：所有内容都是正文，不切
        if (full.length <= emitted) return ""
        const delta = full.slice(emitted)
        emitted = full.length
        return delta
      }
      if (cut < 0) {
        const i = full.indexOf(MARKER_OPEN)
        const j = full.indexOf("<tool_calls>")
        if (i >= 0 || j >= 0) cut = i >= 0 && (j < 0 || i < j) ? i : j
      }
      let end = cut >= 0 ? cut : full.length
      if (cut < 0) {
        // 末尾可能是标记的前缀：扣住
        for (let k = 1; k <= Math.min(MARKER_OPEN.length - 1, end); k++) {
          if (isPrefix(full.slice(end - k))) {
            end -= k
            break
          }
        }
      }
      if (end <= emitted) return ""
      const delta = full.slice(emitted, end)
      emitted = end
      return delta
    },
    /** 收尾：把还没发的正文补发出去（不含标记部分） */
    flush() {
      const end = enabled && cut >= 0 ? cut : full.length
      if (end <= emitted) return ""
      const delta = full.slice(emitted, end)
      emitted = end
      return delta
    },
    get text() {
      return full
    },
  }
}

/**
 * 从整段输出里抠出工具调用。
 *
 * 只认**声明过**的工具：模型偶尔会自己编一个不存在的工具名（或在纯聊天里吐出标记），
 * 那种情况必须留在正文里让用户看见，而不是静默丢掉。
 *
 * @param {string} text 模型完整输出
 * @param {Array} tools 客户端声明的工具
 * @returns {{calls:Array<{id:string,name:string,arguments:string}>, text:string, rejected:string[]}}
 */
export function extractToolCalls(text, tools) {
  const src = String(text ?? "")
  const available = new Set((tools || []).map((t) => (t?.function || t || {}).name).filter(Boolean))
  if (!available.size || !src.includes("<tool_call")) return { calls: [], text: src.replace(WRAPPER_RE, ""), rejected: [] }

  const calls = []
  const rejected = []
  const stripped = src.replace(WRAPPER_RE, "")

  // 标记之间可能夹换行/空白，逐段取
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g
  let m
  while ((m = re.exec(stripped))) {
    const body = m[1].trim()
    let parsed = null
    try {
      parsed = JSON.parse(body)
    } catch {
      // 常见变体：多包一层 {tool_call:{name,arguments}}
      const inner = body.match(/\{[\s\S]*\}/)
      if (inner) {
        try {
          parsed = JSON.parse(inner[0])
        } catch {
          /* 放弃 */
        }
      }
    }
    if (!parsed || typeof parsed !== "object") {
      rejected.push(body.slice(0, 120))
      continue
    }
    const name = String(parsed.name || parsed.tool || parsed.function?.name || "")
    const rawArgs = parsed.arguments ?? parsed.args ?? parsed.parameters ?? parsed.function?.arguments ?? {}
    if (!available.has(name)) {
      rejected.push(`${name || "(无名)"} 不在客户端声明的工具里`)
      continue
    }
    const args = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs)
    const check = validateArguments(args, tools, name)
    if (check) {
      rejected.push(`${name}：${check}`)
      continue
    }
    calls.push({ id: `call_${calls.length + 1}_${Math.random().toString(36).slice(2, 8)}`, name, arguments: args })
  }

  // 剩下的正文：删掉标记块，压缩多余空行
  const rest = stripped
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  return { calls, text: rest, rejected }
}

/**
 * 参数校验（够用版）：必填项齐、基础类型对。
 * 返回错误说明字符串，通过返回空串。
 */
export function validateArguments(argsJson, tools, name) {
  let obj
  try {
    obj = typeof argsJson === "string" ? JSON.parse(argsJson) : argsJson
  } catch {
    return "参数不是合法 JSON 对象"
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "参数必须是 JSON 对象"

  const def = (tools || []).find((t) => (t?.function || t || {}).name === name)
  const schema = (def?.function || def || {}).parameters
  if (!schema || typeof schema !== "object") return ""

  for (const key of schema.required || []) {
    if (obj[key] === undefined) return `缺少必填参数 ${key}`
  }
  for (const [key, prop] of Object.entries(schema.properties || {})) {
    if (obj[key] === undefined || !prop || !prop.type) continue
    const want = String(prop.type)
    const got = Array.isArray(obj[key]) ? "array" : obj[key] === null ? "null" : typeof obj[key]
    const ok =
      want === got ||
      (want === "number" && got === "number") ||
      (want === "integer" && got === "number" && Number.isInteger(obj[key])) ||
      (want === "object" && got === "object") ||
      (want === "string" && got === "string")
    if (!ok) return `参数 ${key} 应为 ${want}，实际是 ${got}`
  }
  return ""
}
