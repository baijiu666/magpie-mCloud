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

const MESSAGE_SEPARATOR = "\n\n"

function joinedLengthOf(renderedEntries) {
  if (!renderedEntries.length) return 0
  const characterCount = renderedEntries.reduce(
    (lengthSum, renderedEntry) => lengthSum + renderedEntry.messageText.length,
    0,
  )
  return characterCount + MESSAGE_SEPARATOR.length * (renderedEntries.length - 1)
}

export function buildDialogue(messages, { budget = DEFAULT_BUDGET } = {}) {
  const messageList = (Array.isArray(messages) ? messages : []).filter(
    (messageRecord) => messageRecord && messageRecord.role && messageRecord.role !== "system",
  )
  const lastMessage = messageList.at(-1)
  if (lastMessage?.role === "tool" || lastMessage?.role === "function") {
    messageList.push({ role: "user", content: "请根据上面的工具结果回答我。" })
  }
  const renderedEntries = messageList
    .map((messageRecord) => renderMessage(messageRecord))
    .map((messageText, messageIndex) => ({ messageIndex, messageText }))
    .filter((renderedEntry) => renderedEntry.messageText)
  if (!renderedEntries.length) return ""

  const lastUserIndex = messageList.findLastIndex((messageRecord) => messageRecord.role === "user")
  const lastUserPosition = renderedEntries.findIndex(
    (renderedEntry) => renderedEntry.messageIndex === lastUserIndex,
  )
  const keptEntries = renderedEntries.slice()
  let totalLength = joinedLengthOf(keptEntries)
  let firstKeptPosition = 0
  const lastDroppablePosition = lastUserPosition >= 0 ? lastUserPosition - 1 : keptEntries.length - 2
  while (keptEntries.length > 2 && totalLength > budget && firstKeptPosition <= lastDroppablePosition) {
    totalLength -= keptEntries[0].messageText.length + MESSAGE_SEPARATOR.length
    keptEntries.shift()
    firstKeptPosition++
  }

  const keptText = keptEntries.map((renderedEntry) => renderedEntry.messageText).join(MESSAGE_SEPARATOR)
  if (totalLength <= budget) return keptText

  const lastUserEntryPosition = keptEntries.findIndex(
    (renderedEntry) => renderedEntry.messageIndex === lastUserIndex,
  )
  if (lastUserEntryPosition < 0) return keptText.slice(-budget)

  const lastUserText = keptEntries[lastUserEntryPosition].messageText
  if (lastUserText.length >= budget) return lastUserText

  const prefixEntries = keptEntries.slice(0, lastUserEntryPosition)
  const userStart = prefixEntries.length ? joinedLengthOf(prefixEntries) + MESSAGE_SEPARATOR.length : 0
  const userEnd = userStart + lastUserText.length
  const overflow = totalLength - budget
  const prefixCut = Math.min(overflow, userStart)
  const trimmedText = keptText.slice(prefixCut)
  const remainingOverflow = overflow - prefixCut
  if (remainingOverflow <= 0) return trimmedText
  const userEndAfterCut = userEnd - prefixCut
  return trimmedText.slice(0, Math.max(userEndAfterCut, trimmedText.length - remainingOverflow))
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
