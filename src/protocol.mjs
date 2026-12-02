export const OVER_LIMIT_CODE = "10030301"
export const AUTH_CODE = "01000002"
export const MODEL_UNAVAILABLE_CODE = "01000001"
export const PERMISSION_CODE = "05050006"

export function parseFrame(payload) {
  const framePayload = String(payload ?? "").trim()
  if (!framePayload) return { skip: true }
  if (framePayload === "[DONE]") return { done: true }
  if (!framePayload.startsWith("{")) return { text: framePayload }

  let frameObject
  try {
    frameObject = JSON.parse(framePayload)
  } catch {
    return { skip: true }
  }
  if (frameObject && frameObject.success === false) {
    return {
      error: String(frameObject.message || frameObject.msg || frameObject.code || "上游返回失败"),
      code: String(frameObject.code || ""),
    }
  }

  const frameData = frameObject?.data
  if (!frameData) return { skip: true }
  const flowResult = frameData.flowResult || {}

  const reasoning = typeof flowResult.reasoningContent === "string" ? flowResult.reasoningContent : ""
  let text = typeof flowResult.outContent === "string" ? flowResult.outContent : ""
  if (!text && typeof frameData.content === "string") text = frameData.content
  if (!text && typeof frameData.text === "string") text = frameData.text

  const copy = leadCopyText(frameData.leadCopy)
  const outputCommand = String(
    typeof frameData.outputCommand === "string"
      ? frameData.outputCommand
      : frameData.outputCommand?.command ?? "",
  )
  const finished =
    flowResult.finishReason === "stop" || frameData.finishReason === "stop" || !!frameData.isTypeWriteEnd

  const card =
    !String(text).trim() &&
    !String(reasoning).trim() &&
    (/^(036|021)$/.test(outputCommand) ||
      /推荐以下功能|为您推荐|为你推荐|功能推荐/.test(copy))

  return {
    text,
    reasoning,
    done: finished,
    card,
    copy,
    outputCommand,
    model: typeof flowResult.modelType === "string" ? flowResult.modelType : "",
    error: meaningfulErrorMessage(flowResult.errorMessage),
    sessionId: frameData.sessionId,
    dialogueId: frameData.dialogueId,
  }
}

function leadCopyText(leadCopyValue) {
  if (!leadCopyValue) return ""
  if (typeof leadCopyValue === "string") return leadCopyValue
  if (typeof leadCopyValue !== "object") return ""
  const copyText = leadCopyValue.promptCopy || leadCopyValue.titleCopy || leadCopyValue.content || ""
  return typeof copyText === "string" ? copyText.trim() : ""
}

function meaningfulErrorMessage(errorText) {
  const trimmedText = typeof errorText === "string" ? errorText.trim() : ""
  if (!trimmedText) return ""
  if (/^(请求成功|成功|success|ok)$/i.test(trimmedText)) return ""
  return trimmedText
}

export function appendDelta(previousText, deltaChunk) {
  const deltaText = typeof deltaChunk === "string" ? deltaChunk : ""
  if (!deltaText) return previousText
  return `${previousText || ""}${deltaText}`
}

export async function readSse(body, onPayload) {
  if (!body) return
  const reader = body.getReader()
  const textDecoder = new TextDecoder()
  let lineBuffer = ""
  const handleLine = (line) => {
    const trimmedLine = line.trim()
    if (
      !trimmedLine ||
      trimmedLine.startsWith(":") ||
      trimmedLine.startsWith("event:") ||
      trimmedLine.startsWith("id:") ||
      trimmedLine.startsWith("retry:")
    )
      return
    onPayload(trimmedLine.startsWith("data:") ? trimmedLine.slice(5).trim() : trimmedLine)
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    lineBuffer += textDecoder.decode(value, { stream: true })
    const lines = lineBuffer.split(/\r?\n/)
    lineBuffer = lines.pop() ?? ""
    for (const line of lines) handleLine(line)
  }
  if (lineBuffer.trim()) handleLine(lineBuffer)
}
