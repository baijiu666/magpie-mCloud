import { renderToolManual } from "./tools.mjs"

export const DEFAULT_BUDGET = 14000
export const DEFAULT_HISTORY_BUDGET = 840000
export const HISTORY_OMITTED_MARK = "…[更早的历史已省略]…"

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

function truncatedText(text, maxLength) {
  if (text.length <= maxLength) return text
  const marker = "\n…[内容已截断]…\n"
  const availableLength = Math.max(0, maxLength - marker.length)
  const headLength = Math.ceil(availableLength * 0.6)
  const tailLength = Math.max(0, availableLength - headLength)
  return `${text.slice(0, headLength)}${marker}${tailLength ? text.slice(-tailLength) : ""}`
}

function fitEntriesToBudget(entries, budget) {
  const fittedEntries = entries.map((renderedEntry) => ({ ...renderedEntry }))
  for (let trimAttempt = 0; trimAttempt < 12; trimAttempt++) {
    const totalLength = joinedLengthOf(fittedEntries)
    if (totalLength <= budget) break
    const largestEntry = fittedEntries
      .filter((renderedEntry) => renderedEntry.messageText.length > 200)
      .sort((leftEntry, rightEntry) => rightEntry.messageText.length - leftEntry.messageText.length)[0]
    if (!largestEntry) break
    const targetLength = Math.max(200, largestEntry.messageText.length - (totalLength - budget) - 8)
    if (targetLength >= largestEntry.messageText.length) break
    largestEntry.messageText = truncatedText(largestEntry.messageText, targetLength)
  }
  return fittedEntries
}

export function buildDialogue(messages, { budget = DEFAULT_BUDGET } = {}) {
  const characterBudget = Math.max(1, Number(budget) || DEFAULT_BUDGET)
  const messageList = (Array.isArray(messages) ? messages : []).filter(
    (messageRecord) => messageRecord && messageRecord.role && messageRecord.role !== "system",
  )
  const firstUserIndex = messageList.findIndex((messageRecord) => messageRecord.role === "user")
  const lastRealUserIndex = messageList.findLastIndex((messageRecord) => messageRecord.role === "user")
  const originalLastMessageIndex = messageList.length - 1
  const lastMessage = messageList.at(-1)
  if (lastMessage?.role === "tool" || lastMessage?.role === "function") {
    messageList.push({ role: "user", content: "请根据上面的工具结果回答我。" })
  }
  const renderedEntries = messageList
    .map((messageRecord) => renderMessage(messageRecord))
    .map((messageText, messageIndex) => ({ messageIndex, messageText }))
    .filter((renderedEntry) => renderedEntry.messageText)
  if (!renderedEntries.length) return ""

  const requiredMessageIndexes = new Set([
    firstUserIndex,
    lastRealUserIndex,
    originalLastMessageIndex,
    messageList.length - 1,
  ])
  const requiredEntries = renderedEntries.filter((renderedEntry) =>
    requiredMessageIndexes.has(renderedEntry.messageIndex),
  )
  const requiredIndexSet = new Set(requiredEntries.map((renderedEntry) => renderedEntry.messageIndex))
  const selectedEntries = requiredEntries.slice()
  let selectedLength = joinedLengthOf(selectedEntries)

  for (let entryPosition = renderedEntries.length - 1; entryPosition >= 0; entryPosition--) {
    const renderedEntry = renderedEntries[entryPosition]
    if (requiredIndexSet.has(renderedEntry.messageIndex)) continue
    const addedLength = renderedEntry.messageText.length + (selectedEntries.length ? MESSAGE_SEPARATOR.length : 0)
    if (selectedLength + addedLength > characterBudget) continue
    selectedEntries.push(renderedEntry)
    selectedLength += addedLength
  }

  selectedEntries.sort((leftEntry, rightEntry) => leftEntry.messageIndex - rightEntry.messageIndex)
  const fittedEntries = fitEntriesToBudget(selectedEntries, characterBudget)
  return fittedEntries.map((renderedEntry) => renderedEntry.messageText).join(MESSAGE_SEPARATOR)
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

export function buildHistoryText(messages, { budget = DEFAULT_HISTORY_BUDGET } = {}) {
  const characterBudget = Math.max(1, Number(budget) || DEFAULT_HISTORY_BUDGET)
  const messageList = (Array.isArray(messages) ? messages : []).filter(
    (messageRecord) => messageRecord && messageRecord.role && messageRecord.role !== "system",
  )
  const lastUserIndex = messageList.findLastIndex((messageRecord) => messageRecord.role === "user")
  if (lastUserIndex <= 0) return ""
  const historyMessages = messageList.slice(0, lastUserIndex)
  const historyText = historyMessages.map((messageRecord) => renderMessage(messageRecord)).filter(Boolean).join(MESSAGE_SEPARATOR)
  if (historyText.length <= characterBudget) return historyText
  const availableLength = Math.max(0, characterBudget - HISTORY_OMITTED_MARK.length - MESSAGE_SEPARATOR.length)
  if (!availableLength) return HISTORY_OMITTED_MARK.slice(0, characterBudget)
  return `${HISTORY_OMITTED_MARK}${MESSAGE_SEPARATOR}${historyText.slice(-availableLength)}`
}

export function buildCurrentTurnText(messages, { budget = DEFAULT_BUDGET } = {}) {
  const messageList = (Array.isArray(messages) ? messages : []).filter(
    (messageRecord) => messageRecord && messageRecord.role && messageRecord.role !== "system",
  )
  const lastUserIndex = messageList.findLastIndex((messageRecord) => messageRecord.role === "user")
  const currentTurnStart = lastUserIndex < 0 ? 0 : lastUserIndex
  return buildDialogue(messageList.slice(currentTurnStart), { budget })
}

export function buildTurnPayload(messages, { historyBudget = DEFAULT_HISTORY_BUDGET, turnBudget = DEFAULT_BUDGET } = {}) {
  return {
    historyText: buildHistoryText(messages, { budget: historyBudget }),
    dialogueText: buildCurrentTurnText(messages, { budget: turnBudget }),
  }
}

export function buildPromptText({ system = "", tools = [], historyText = "", reminderText = "" } = {}) {
  return [buildSystemPrompt({ system, tools }), String(historyText || "").trim(), String(reminderText || "").trim()]
    .filter(Boolean)
    .join("\n\n")
}
