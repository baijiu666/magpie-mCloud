export const TOOL_CALL_REMINDER =
  "上一轮没有给出可执行的工具调用。请只输出 <tool_call>{\"name\":\"工具名\",\"arguments\":{}}</tool_call> 这一种标记。不要使用 DSML 或其他标签。"

export const MARKER_OPEN = "<tool_call>"
export const MARKER_CLOSE = "</tool_call>"
const WRAPPER_RE = /<\/?tool_calls\s*>/gi

function stripToolMarkup(text) {
  return String(text ?? "")
    .replace(/<tool_call(\s[^>]*)?>\s*([\s\S]*?)\s*<\/tool_call>/g, "")
    .replace(/<invoke(\s[^>]*)?>\s*([\s\S]*?)\s*<\/invoke>/g, "")
    .replace(WRAPPER_RE, "")
    .replace(/```[a-zA-Z0-9_-]*[\s]*```/g, "")
    .replace(/(^|\n)[ \t]*```[a-zA-Z0-9_-]*[ \t]*$/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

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
    "<tool_call".startsWith(tailText) ||
    "<tool_calls>".startsWith(tailText) ||
    "<invoke".startsWith(tailText) ||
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
        const markerCandidates = [MARKER_OPEN, "<tool_call", "<tool_calls>", "<invoke"]
          .map((markerText) => fullText.indexOf(markerText))
          .filter((candidateIndex) => candidateIndex >= 0)
        if (markerCandidates.length > 0) markerIndex = Math.min(...markerCandidates)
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

function attributeOf(attributes, name) {
  if (!attributes) return ""
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i")
  const match = pattern.exec(attributes)
  return match ? (match[1] ?? match[2] ?? "") : ""
}

function parsedJsonObject(text) {
  const sourceText = String(text || "").trim()
  try {
    const parsedValue = JSON.parse(sourceText)
    return parsedValue && typeof parsedValue === "object" && !Array.isArray(parsedValue) ? parsedValue : null
  } catch {
    const innerJson = sourceText.match(/\{[\s\S]*\}/)
    if (!innerJson) return null
    try {
      const parsedValue = JSON.parse(innerJson[0])
      return parsedValue && typeof parsedValue === "object" && !Array.isArray(parsedValue) ? parsedValue : null
    } catch {
      return null
    }
  }
}

function parameterValue(text) {
  const sourceText = String(text ?? "").trim()
  if (!sourceText) return ""
  if (/^(?:\{|\[|true$|false$|null$|-?\d)/.test(sourceText)) {
    try {
      return JSON.parse(sourceText)
    } catch {}
  }
  return sourceText
}

export function extractToolCalls(text, tools) {
  const sourceText = String(text ?? "")
  const availableToolNames = new Set(
    (tools || []).map((toolDefinition) => (toolDefinition?.function || toolDefinition || {}).name).filter(Boolean),
  )
  if (!availableToolNames.size || (!sourceText.includes("<tool_call") && !sourceText.includes("<invoke")))
    return { calls: [], text: stripToolMarkup(sourceText), rejected: [] }

  const calls = []
  const rejected = []

  const addCall = (toolName, argumentValue) => {
    const resolvedName = String(toolName || "").trim()
    if (!availableToolNames.has(resolvedName)) {
      rejected.push(`${resolvedName || "(无名)"} 不在客户端声明的工具里`)
      return
    }
    const argumentsJson = typeof argumentValue === "string" ? argumentValue : JSON.stringify(argumentValue ?? {})
    const argumentError = validateArguments(argumentsJson, tools, resolvedName)
    if (argumentError) {
      rejected.push(`${resolvedName}：${argumentError}`)
      return
    }
    calls.push({
      id: `call_${calls.length + 1}_${Math.random().toString(36).slice(2, 8)}`,
      name: resolvedName,
      arguments: argumentsJson,
    })
  }

  const parseInvoke = (attributes, body, fallbackName = "") => {
    const toolName = attributeOf(attributes, "name") || fallbackName
    const argumentsObject = {}
    let parameterCount = 0
    const parameterPattern = /<parameter(\s[^>]*)?>\s*([\s\S]*?)\s*<\/parameter>/g
    let parameterMatch
    while ((parameterMatch = parameterPattern.exec(body))) {
      const parameterName = attributeOf(parameterMatch[1], "name")
      if (!parameterName) continue
      argumentsObject[parameterName] = parameterValue(parameterMatch[2])
      parameterCount++
    }
    if (parameterCount > 0) {
      addCall(toolName, argumentsObject)
      return
    }
    const parsedValue = parsedJsonObject(body)
    if (parsedValue) {
      const argumentValue = parsedValue.arguments ?? parsedValue.args ?? parsedValue.parameters ?? parsedValue
      addCall(toolName || parsedValue.name || parsedValue.tool, argumentValue)
      return
    }
    rejected.push(`${toolName || "(无名)"}：工具调用内容无法解析`)
  }

  let remainingText = sourceText.replace(WRAPPER_RE, "")
  remainingText = remainingText.replace(/<tool_call(\s[^>]*)?>\s*([\s\S]*?)\s*<\/tool_call>/g, (_fullMatch, attributes, body) => {
    const attributeName = attributeOf(attributes, "name")
    if (/<invoke\b/i.test(body)) {
      const invokePattern = /<invoke(\s[^>]*)?>\s*([\s\S]*?)\s*<\/invoke>/g
      let invokeMatch
      while ((invokeMatch = invokePattern.exec(body))) {
        parseInvoke(invokeMatch[1], invokeMatch[2], attributeName)
      }
      return ""
    }
    const parsedValue = parsedJsonObject(body)
    if (!parsedValue) {
      rejected.push(String(body || "").trim().slice(0, 120))
      return ""
    }
    const toolName = parsedValue.name || parsedValue.tool || parsedValue.function?.name || attributeName
    const argumentValue =
      parsedValue.arguments ?? parsedValue.args ?? parsedValue.parameters ?? parsedValue.function?.arguments ?? parsedValue
    addCall(toolName, argumentValue)
    return ""
  })

  remainingText = remainingText.replace(/<invoke(\s[^>]*)?>\s*([\s\S]*?)\s*<\/invoke>/g, (_fullMatch, attributes, body) => {
    parseInvoke(attributes, body)
    return ""
  })

  return {
    calls,
    text: stripToolMarkup(remainingText),
    rejected,
  }
}

function actualTypeOf(value) {
  if (Array.isArray(value)) return "array"
  if (value === null) return "null"
  return typeof value
}

function validateValue(value, schema, path) {
  if (!schema || typeof schema !== "object" || value === undefined) return ""
  const declaredType = schema.type ? String(schema.type) : ""
  const actualType = actualTypeOf(value)
  if (declaredType) {
    const typeMatches =
      declaredType === actualType ||
      (declaredType === "number" && actualType === "number") ||
      (declaredType === "integer" && actualType === "number" && Number.isInteger(value)) ||
      (declaredType === "object" && actualType === "object") ||
      (declaredType === "string" && actualType === "string")
    if (!typeMatches) {
      const label = path || "参数"
      return `参数 ${label} 应为 ${declaredType}，实际是 ${actualType}`
    }
  }
  if (actualType === "object" && schema.properties) {
    for (const requiredKey of schema.required || []) {
      if (value[requiredKey] === undefined) {
        return `缺少必填参数 ${path ? `${path}.${requiredKey}` : requiredKey}`
      }
    }
    for (const [propertyKey, propertySchema] of Object.entries(schema.properties)) {
      const propertyError = validateValue(value[propertyKey], propertySchema, path ? `${path}.${propertyKey}` : propertyKey)
      if (propertyError) return propertyError
    }
  }
  if (actualType === "array" && schema.items) {
    for (let itemIndex = 0; itemIndex < value.length; itemIndex++) {
      const itemError = validateValue(value[itemIndex], schema.items, `${path}[${itemIndex}]`)
      if (itemError) return itemError
    }
  }
  return ""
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
  return validateValue(argumentObject, parameterSchema, "")
}
