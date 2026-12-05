import { UpstreamError, postChat } from "./api.mjs"
import { DEFAULT_BUDGET, DEFAULT_HISTORY_BUDGET, buildPromptText, buildTurnPayload } from "./prompt.mjs"
import { OVER_LIMIT_CODE, appendDelta, parseFrame, readSse } from "./protocol.mjs"
import { TOOL_CALL_REMINDER, createMarkerSplitter, extractToolCalls } from "./tools.mjs"

const EMPTY_RETRY_DELAYS_MS = [600, 1500]

function sleepBeforeEmptyRetry(retryIndex) {
  return new Promise((resolve) => setTimeout(resolve, EMPTY_RETRY_DELAYS_MS[retryIndex - 1] || 1500))
}

const HELD_OUTPUT_LIMIT = 64
const BROKEN_MARKUP_PATTERN = /<\/?(?:arg_value|DSML|invoke|parameter)\b/i

function isCjkCodeUnit(codeUnit) {
  return (codeUnit >= 0x3400 && codeUnit <= 0x9fff) || (codeUnit >= 0xf900 && codeUnit <= 0xfaff)
}

export function estimateTokens(text) {
  const sourceText = String(text || "")
  let cjkCount = 0
  for (let characterIndex = 0; characterIndex < sourceText.length; characterIndex++) {
    if (isCjkCodeUnit(sourceText.charCodeAt(characterIndex))) cjkCount++
  }
  return Math.round(cjkCount + (sourceText.length - cjkCount) / 4)
}

export async function errorFromResponse(upstreamResponse) {
  const errorBodyText = await upstreamResponse.text().catch(() => "")
  let errorBodyJson = null
  try {
    errorBodyJson = JSON.parse(errorBodyText)
  } catch {}
  const message = String(
    errorBodyJson?.message ||
      errorBodyJson?.msg ||
      errorBodyJson?.error?.message ||
      errorBodyText.slice(0, 300) ||
      `HTTP ${upstreamResponse.status}`,
  )
  return new UpstreamError(message, {
    status: upstreamResponse.status,
    code: String(errorBodyJson?.code || ""),
    body: errorBodyText.slice(0, 2000),
  })
}

export async function runTurn(opts) {
  const {
    authorization,
    userId,
    messages,
    tools = [],
    system = "",
    thinking = false,
    webSearch = false,
    stripToolMarkers = false,
    sessionId = "",
    attachment,
    signal,
    fetchImpl = fetch,
    onDelta = () => {},
    onReasoning = () => {},
  } = opts

  let budget = Number(opts.budget) || DEFAULT_BUDGET
  let historyBudget = Number(opts.historyBudget) || DEFAULT_HISTORY_BUDGET
  let reminderUsed = false
  let reminderText = ""
  let emptyRetryCount = 0
  const maxRetry = 2

  for (let attempt = 0; ; attempt++) {
    const { historyText, dialogueText } = buildTurnPayload(messages, { historyBudget, turnBudget: budget })
    const promptText = buildPromptText({ system, tools, historyText, reminderText })
    const { res: upstreamResponse } = await postChat({
      authorization,
      userId,
      dialogue: dialogueText,
      prompt: promptText,
      thinking,
      webSearch,
      sessionId,
      attachment,
      signal,
      fetchImpl,
    })

    const contentType = upstreamResponse.headers.get("content-type") || ""
    if (!upstreamResponse.ok || contentType.includes("application/json"))
      throw await errorFromResponse(upstreamResponse)
    if (!upstreamResponse.body) {
      const streamError = new Error("上游没有返回流（body 为空）")
      streamError.status = 502
      throw streamError
    }

    const holdsToolOutput = tools.length > 0 || stripToolMarkers
    const splitter = createMarkerSplitter({ enabled: holdsToolOutput })
    let accumulatedText = ""
    let reasoning = ""
    let error = ""
    let code = ""
    let model = ""
    let emitted = false
    let card = false
    let nonAnswerCommand = ""
    let heldOutput = ""

    const flushHeldOutput = () => {
      if (!heldOutput) return
      onDelta(heldOutput)
      emitted = true
      heldOutput = ""
    }

    await readSse(upstreamResponse.body, (framePayload) => {
      const frame = parseFrame(framePayload)
      if (!frame || frame.skip) return
      if (frame.error) {
        error = frame.error
        code = frame.code || ""
      }
      if (frame.model) model = frame.model
      if (frame.card) card = true
      if (frame.outputCommand && frame.outputCommand !== "000") nonAnswerCommand = frame.outputCommand
      if (frame.reasoning && !error) {
        reasoning = appendDelta(reasoning, frame.reasoning)
        onReasoning(frame.reasoning)
      }
      if (frame.text) {
        accumulatedText = appendDelta(accumulatedText, frame.text)
        const deltaText = splitter.push(accumulatedText)
        if (deltaText) {
          if (!holdsToolOutput) {
            emitted = true
            onDelta(deltaText)
          } else {
            heldOutput += deltaText
            if (heldOutput.length >= HELD_OUTPUT_LIMIT) flushHeldOutput()
          }
        }
      }
    })

    if (error && code === OVER_LIMIT_CODE && !emitted && attempt < maxRetry && budget > 2000) {
      budget = Math.max(2000, Math.floor(budget / 2))
      historyBudget = Math.max(2000, Math.floor(historyBudget / 2))
      continue
    }

    const flushedTail = splitter.flush()
    if (flushedTail) heldOutput += flushedTail

    const fullResponseText = splitter.text
    const { calls, text, rejected } = extractToolCalls(fullResponseText, tools)
    const heldLooksBroken = BROKEN_MARKUP_PATTERN.test(heldOutput)
    const needsReminder =
      !error &&
      tools.length > 0 &&
      calls.length === 0 &&
      rejected.length === 0 &&
      !reminderUsed &&
      !emitted &&
      !card &&
      !nonAnswerCommand &&
      !reasoning.trim() &&
      (heldOutput === "" || heldLooksBroken || !text.trim())

    if (!error && tools.length > 0 && rejected.length > 0 && !reminderUsed) {
      reminderUsed = true
      reminderText = `上一轮工具调用被拒绝：${rejected.join("；")}。请修正参数后只输出一次合法的 <tool_call> 标记。`
      continue
    }

    if (needsReminder) {
      reminderUsed = true
      reminderText = TOOL_CALL_REMINDER
      continue
    }

    if (!error && !card && !nonAnswerCommand && !emitted && !text.trim() && calls.length === 0 && rejected.length === 0 && !reasoning.trim() && emptyRetryCount < 1) {
      emptyRetryCount++
      await sleepBeforeEmptyRetry(emptyRetryCount)
      continue
    }

    if (holdsToolOutput) flushHeldOutput()

    let finalError = error
    if (!finalError && card && !text.trim() && calls.length === 0) {
      finalError = "上游返回功能推荐卡片，没有回答正文"
    }
    if (!finalError && nonAnswerCommand && !text.trim() && calls.length === 0) {
      finalError = `上游返回非回答指令（${nonAnswerCommand}），没有正文`
    }
    if (!finalError && rejected.length > 0) {
      finalError = `工具调用被拒绝：${rejected.join("；")}`
    }
    if (!finalError && !text.trim() && calls.length === 0) {
      finalError = reasoning.trim()
        ? "上游只返回了思考内容，没有回答正文"
        : "上游没有返回正文"
    }

    return {
      text,
      reasoning,
      toolCalls: finalError ? [] : calls,
      model,
      error: finalError,
      code: finalError ? code : "",
      card: card && !text.trim(),
      nonAnswerCommand,
      rejected,
      budget,
      historyBudget,
      promptText,
      dialogueText,
    }
  }
}
