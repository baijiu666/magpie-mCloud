export const TOOL_CALL_REMINDER =
  "上一轮没有给出可执行的工具调用。请只输出 <tool_call>{\"name\":\"工具名\",\"arguments\":{}}</tool_call> 这一种标记。不要使用 DSML 或其他标签。"

export const MARKER_OPEN = "<tool_call>"
export const MARKER_CLOSE = "</tool_call>"
const WRAPPER_RE = /<\/?tool_calls\s*>/gi

export function renderToolManual(tools) {
  if (!Array.isArray(tools) || !tools.length) return ""
  const lines = tools.map((toolDefinition) => {
    const toolFunction = toolDefinition?.function || toolDefinition || {}
    const parameterSchemaJson = toolFunction.parameters
      ? JSON.stringify(toolFunction.parameters)
      : '{"type":"object","properties":{}}'
    return `- ${toolFunction.name}：${String(toolFunction.description || "（无描述）").replace(/\s+/g, " ")}\n  参数 schema：${parameterSchemaJson}`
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
    "6. 只使用上面这一种标记。不要使用 DSML、invoke、parameter、arg_value 等标签。",
  ].join("\n")
}

export function createMarkerSplitter({ enabled = true } = {}) {
  let fullText = ""
  let emittedLength = 0
  let markerIndex = -1

  const isMarkerPrefix = (tailText) =>
    MARKER_OPEN.startsWith(tailText) ||
    "<tool_calls>".startsWith(tailText) ||
    "<｜".startsWith(tailText)

  return {
    push(accumulatedText) {
      fullText = String(accumulatedText ?? "")
      if (!enabled) {
        if (fullText.length <= emittedLength) return ""
        const deltaText = fullText.slice(emittedLength)
        emittedLength = fullText.length
        return deltaText
      }
      if (markerIndex < 0) {
        const openMarkerIndex = fullText.indexOf(MARKER_OPEN)
        const wrapperMarkerIndex = fullText.indexOf("<tool_calls>")
        if (openMarkerIndex >= 0 || wrapperMarkerIndex >= 0)
          markerIndex =
            openMarkerIndex >= 0 && (wrapperMarkerIndex < 0 || openMarkerIndex < wrapperMarkerIndex)
              ? openMarkerIndex
              : wrapperMarkerIndex
      }
      let safeEnd = markerIndex >= 0 ? markerIndex : fullText.length
      if (markerIndex < 0) {
        for (let prefixLength = 1; prefixLength <= Math.min(MARKER_OPEN.length - 1, safeEnd); prefixLength++) {
          if (isMarkerPrefix(fullText.slice(safeEnd - prefixLength))) {
            safeEnd -= prefixLength
            break
          }
        }
      }
      if (safeEnd <= emittedLength) return ""
      const deltaText = fullText.slice(emittedLength, safeEnd)
      emittedLength = safeEnd
      return deltaText
    },
    flush() {
      const safeEnd = enabled && markerIndex >= 0 ? markerIndex : fullText.length
      if (safeEnd <= emittedLength) return ""
      const deltaText = fullText.slice(emittedLength, safeEnd)
      emittedLength = safeEnd
      return deltaText
    },
    get text() {
      return fullText
    },
  }
}

export function extractToolCalls(text, tools) {
  const sourceText = String(text ?? "")
  const availableToolNames = new Set(
    (tools || []).map((toolDefinition) => (toolDefinition?.function || toolDefinition || {}).name).filter(Boolean),
  )
  if (!availableToolNames.size || !sourceText.includes("<tool_call"))
    return { calls: [], text: sourceText.replace(WRAPPER_RE, ""), rejected: [] }

  const calls = []
  const rejected = []
  const strippedText = sourceText.replace(WRAPPER_RE, "")

  const callPattern = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g
  let patternMatch
  while ((patternMatch = callPattern.exec(strippedText))) {
    const markerBody = patternMatch[1].trim()
    let parsedCall = null
    try {
      parsedCall = JSON.parse(markerBody)
    } catch {
      const innerJson = markerBody.match(/\{[\s\S]*\}/)
      if (innerJson) {
        try {
          parsedCall = JSON.parse(innerJson[0])
        } catch {}
      }
    }
    if (!parsedCall || typeof parsedCall !== "object") {
      rejected.push(markerBody.slice(0, 120))
      continue
    }
    const toolName = String(parsedCall.name || parsedCall.tool || parsedCall.function?.name || "")
    const argumentValue =
      parsedCall.arguments ?? parsedCall.args ?? parsedCall.parameters ?? parsedCall.function?.arguments ?? {}
    if (!availableToolNames.has(toolName)) {
      rejected.push(`${toolName || "(无名)"} 不在客户端声明的工具里`)
      continue
    }
    const argumentsJson = typeof argumentValue === "string" ? argumentValue : JSON.stringify(argumentValue)
    const argumentError = validateArguments(argumentsJson, tools, toolName)
    if (argumentError) {
      rejected.push(`${toolName}：${argumentError}`)
      continue
    }
    calls.push({
      id: `call_${calls.length + 1}_${Math.random().toString(36).slice(2, 8)}`,
      name: toolName,
      arguments: argumentsJson,
    })
  }

  const remainingText = strippedText
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  return { calls, text: remainingText, rejected }
}

export function validateArguments(argsJson, tools, name) {
  let argumentObject
  try {
    argumentObject = typeof argsJson === "string" ? JSON.parse(argsJson) : argsJson
  } catch {
    return "参数不是合法 JSON 对象"
  }
  if (!argumentObject || typeof argumentObject !== "object" || Array.isArray(argumentObject))
    return "参数必须是 JSON 对象"

  const toolDefinition = (tools || []).find(
    (toolEntry) => (toolEntry?.function || toolEntry || {}).name === name,
  )
  const parameterSchema = (toolDefinition?.function || toolDefinition || {}).parameters
  if (!parameterSchema || typeof parameterSchema !== "object") return ""

  for (const requiredKey of parameterSchema.required || []) {
    if (argumentObject[requiredKey] === undefined) return `缺少必填参数 ${requiredKey}`
  }
  for (const [propertyKey, propertySchema] of Object.entries(parameterSchema.properties || {})) {
    if (argumentObject[propertyKey] === undefined || !propertySchema || !propertySchema.type) continue
    const declaredType = String(propertySchema.type)
    const actualType = Array.isArray(argumentObject[propertyKey])
      ? "array"
      : argumentObject[propertyKey] === null
        ? "null"
        : typeof argumentObject[propertyKey]
    const typeMatches =
      declaredType === actualType ||
      (declaredType === "number" && actualType === "number") ||
      (declaredType === "integer" && actualType === "number" && Number.isInteger(argumentObject[propertyKey])) ||
      (declaredType === "object" && actualType === "object") ||
      (declaredType === "string" && actualType === "string")
    if (!typeMatches) return `参数 ${propertyKey} 应为 ${declaredType}，实际是 ${actualType}`
  }
  return ""
}
