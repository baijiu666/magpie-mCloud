import { renderToolManual } from "./tools.mjs"

export const DEFAULT_BUDGET = 14000

export function contentToText(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return String(content)
  const parts = []
  for (const contentPart of content) {
    if (!contentPart || typeof contentPart !== "object") continue
    if (contentPart.type === "text" && typeof contentPart.text === "string") parts.push(contentPart.text)
    else if (contentPart.type === "image_url" || contentPart.type === "image") parts.push("[图片]")
    else if (contentPart.type === "file" || contentPart.type === "input_file") {
      const fileName = contentPart.filename || contentPart.file?.filename || contentPart.name || ""
      const inlineText = contentPart.text || contentPart.content || contentPart.file?.text
      if (typeof inlineText === "string" && inlineText) parts.push(`【文件 ${fileName}】\n${inlineText}`)
      else parts.push(`[文件 ${fileName || "未命名"}]`)
    }
  }
  return parts.join("\n")
}

export function renderMessage(messageRecord) {
  const role = String(messageRecord?.role || "")
  const text = contentToText(messageRecord?.content)
  if (role === "user") return text ? `用户：${text}` : ""
  if (role === "assistant") {
    const toolCallNotes = (messageRecord?.tool_calls || []).map(
      (toolCall) =>
        `【工具调用 id=${toolCall.id} name=${toolCall.function?.name}】${toolCall.function?.arguments || "{}"}`,
    )
    const messageBody = [text, ...toolCallNotes].filter(Boolean).join("\n")
    return messageBody ? `助手：${messageBody}` : ""
  }
  if (role === "tool" || role === "function") {
    const callIdSuffix = messageRecord?.tool_call_id ? ` id=${messageRecord.tool_call_id}` : ""
    const toolNameSuffix = messageRecord?.name ? ` name=${messageRecord.name}` : ""
    return `【工具结果${callIdSuffix}${toolNameSuffix}】\n${text || "（空）"}`
  }
  return text
}

export function buildDialogue(messages, { budget = DEFAULT_BUDGET } = {}) {
  const messageList = (Array.isArray(messages) ? messages : []).filter(
    (messageRecord) => messageRecord && messageRecord.role && messageRecord.role !== "system",
  )
  const renderedMessages = messageList.map(renderMessage).filter(Boolean)
  const lastUser = [...messageList].reverse().find((messageRecord) => messageRecord.role === "user")
  const lastText = lastUser ? renderMessage(lastUser) : ""

  let keptMessages = renderedMessages.slice()
  const totalLength = () => keptMessages.join("\n\n").length
  while (keptMessages.length > 2 && totalLength() > budget) keptMessages.shift()
  let dialogueText = keptMessages.join("\n\n")
  if (dialogueText.length > budget) {
    dialogueText = lastText && lastText.length < budget ? lastText : dialogueText.slice(0, budget)
  }
  return dialogueText
}

export function buildSystemPrompt({ system = "", tools = [] } = {}) {
  const parts = []
  const systemText = String(system || "").trim()
  if (systemText) parts.push(systemText)
  const toolManual = renderToolManual(tools)
  if (toolManual) parts.push(toolManual)
  if (toolManual) {
    parts.push("需要动手时直接输出工具调用标记，不要只描述你要做什么；拿不到工具结果就不要编造结果。")
  }
  return parts.join("\n\n")
}
