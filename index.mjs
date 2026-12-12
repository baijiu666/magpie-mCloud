import { readFileSync } from "node:fs"
import {
  accountModels,
  ensureModel,
  ensureUserId,
  modelSwitchNeeded,
  resolveModelType,
  runAccountExclusive,
} from "./src/account.mjs"
import { AI_BASE, fetchUserId } from "./src/api.mjs"
import { findBrowser, LOGIN_PAGE, startLoginWindow } from "./src/cdp-login.mjs"
import { estimateTokens, runTurn } from "./src/chat.mjs"
import { generateImages } from "./src/images.mjs"
import { accountLabel, isExpired, maskPhone, normalizeCredential } from "./src/credential.mjs"
import { CODES, errorResponse, jsonError, notImplemented, signInRequired } from "./src/errors.mjs"
import { ICON } from "./src/icon.mjs"
import { EXPORT_ACTION_ID, exportAccountsMessage, withExportAction } from "./src/export-accounts.mjs"
import { PROVIDER, PROVIDER_NAME, fallbackModels, fromAccountConfig } from "./src/models.mjs"
import { DEFAULT_BUDGET, DEFAULT_HISTORY_BUDGET } from "./src/prompt.mjs"
import { readTokenBenefit, tokenWindowFromBenefit } from "./src/usage.mjs"
import { ATTACH, dataUrlToBuffer, imageUrlOf, uploadName, uploadToCloud } from "./src/upload.mjs"

const PROVIDER_SDK = "@ai-sdk/openai-compatible"

const BROWSER_MISSING_TEXT = "本机没有可用的 Chrome 或 Edge，登录窗口开不了。请先安装 Chrome 或 Edge，再重试。"

function browserWindowUnavailable(instructionsText = BROWSER_MISSING_TEXT) {
  return {
    url: "",
    opened: true,
    method: "auto",
    instructions: instructionsText,
    async callback() {
      return { type: "failed", error: instructionsText }
    },
  }
}

const BROWSER_DISABLED_TEXT = "浏览器登录被环境变量 MCLOUD_DISABLE_CDP 关掉了。删掉这个环境变量再试。"

const MAX_ATTACHMENTS = 8

const DEFAULT_MAX_CONCURRENCY = 20
const HIGHEST_MAX_CONCURRENCY = 20

function maximumConcurrency() {
  const configuredValue = Number(process.env.MCLOUD_MAX_CONCURRENCY)
  if (Number.isFinite(configuredValue) && configuredValue >= 1 && configuredValue <= HIGHEST_MAX_CONCURRENCY) {
    return Math.floor(configuredValue)
  }
  return DEFAULT_MAX_CONCURRENCY
}

async function collectAttachment({ authorization, messages, signal }) {
  const lastUser = [...(messages || [])].reverse().find((messageEntry) => messageEntry?.role === "user")
  if (!lastUser || !Array.isArray(lastUser.content)) return null

  const fileList = []
  const attachmentTypes = new Set()

  const addFileEntry = (fileId, fileName) => {
    if (fileList.length >= MAX_ATTACHMENTS) return
    if (fileList.some((existingFile) => existingFile.fileId === fileId)) return
    fileList.push({ fileId, name: fileName })
  }

  for (const contentPart of lastUser.content) {
    if (fileList.length >= MAX_ATTACHMENTS) break
    if (contentPart?.type === "image_url" || contentPart?.type === "image") {
      const imageFile = dataUrlToBuffer(imageUrlOf(contentPart))
      if (!imageFile) continue
      const uploadedImage = await uploadToCloud({
        authorization,
        buffer: imageFile.buffer,
        mime: imageFile.mime,
        signal,
      })
      addFileEntry(uploadedImage.fileId, uploadedImage.name)
      attachmentTypes.add(ATTACH.image)
      continue
    }
    if (contentPart?.type === "file" || contentPart?.type === "input_file") {
      const documentName = contentPart.filename || contentPart.file?.filename || contentPart.name || "file"
      const documentFile = dataUrlToBuffer(
        contentPart.file?.file_data || contentPart.file_data || contentPart.data || contentPart.file?.data,
      )
      if (!documentFile) continue
      const uploadedDocument = await uploadToCloud({
        authorization,
        buffer: documentFile.buffer,
        name: uploadName(documentFile.buffer, documentName),
        mime: documentFile.mime,
        signal,
      })
      addFileEntry(uploadedDocument.fileId, uploadedDocument.name)
      attachmentTypes.add(ATTACH.document)
    }
  }

  if (!fileList.length) return null
  return { attachmentTypeList: [...attachmentTypes], fileList }
}

function readRawCredential(auth) {
  if (!auth) return ""
  if (typeof auth === "string") return auth
  for (const field of ["key", "access", "refresh"]) if (typeof auth[field] === "string" && auth[field]) return auth[field]
  return ""
}

function credentialOf(auth) {
  const rawToken = readRawCredential(auth)
  if (!rawToken) {
    return {
      ok: false,
      response: signInRequired(
        "还没有登录：给「移动云盘灵犀」添加账号，用浏览器登录一次",
      ),
    }
  }
  const normalizedCredential = normalizeCredential(rawToken)
  if (!normalizedCredential.ok) return { ok: false, response: signInRequired(normalizedCredential.message) }
  if (isExpired(normalizedCredential.credential)) {
    return {
      ok: false,
      response: jsonError(
        401,
        `令牌已在 ${normalizedCredential.credential.expiresAt} 过期：重新登录云盘、粘一条新的 Basic 令牌即可（不用重启）`,
        CODES.sessionExpired,
        "authentication_error",
      ),
    }
  }
  return { ok: true, credential: normalizedCredential.credential }
}

async function verifyCredential(authorization) {
  const userId = await fetchUserId({ authorization })
  return { ok: true, userId }
}

function successFrom(loginResult) {
  return {
    type: "success",
    access: loginResult.authorization,
    accountId: maskPhone(loginResult.account) || loginResult.account || "云盘账号",
    ...(loginResult.userId ? { uid: loginResult.userId } : {}),
    ...(loginResult.expiresAt ? { expires: loginResult.expiresAt } : {}),
  }
}

async function modelSettings({ authorization, modelType, signal }) {
  if (!modelType) return { thinking: true, context: 0 }
  const catalog = await accountModels({ authorization, signal }).catch(() => [])
  const matchingModel = catalog.find((modelEntry) => modelEntry.code === modelType)
  return {
    thinking: matchingModel ? matchingModel.thinking !== false : true,
    context: Number(matchingModel?.context) || 0,
  }
}

function dialogueBudgetFor(contextLimit) {
  if (!Number.isFinite(contextLimit) || contextLimit <= 0) return DEFAULT_BUDGET
  return Math.max(5000, Math.min(60000, Math.floor(contextLimit * 0.7)))
}

function usageOf(turnResult) {
  const promptTokens = estimateTokens(turnResult.dialogueText) + estimateTokens(turnResult.promptText)
  const completionTokens = estimateTokens(turnResult.text) + estimateTokens(turnResult.reasoning)
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
}

function turnFailure(turnResult) {
  if (turnResult.error) {
    return {
      message: turnResult.error,
      code: turnResult.code || CODES.upstreamError,
      status: turnResult.status || 502,
    }
  }
  if (turnResult.card) {
    return {
      message: "上游返回功能推荐卡片，没有回答正文",
      code: CODES.upstreamError,
      status: 502,
    }
  }
  return null
}

function attachmentFailure(attachmentError) {
  return jsonError(
    502,
    `附件上传失败：${String(attachmentError?.message || attachmentError)}`,
    CODES.upstreamError,
  )
}

export const LingxiPlugin = async (_input = {}, options = {}) => {
  return {
    async config(providerConfig) {
      providerConfig.provider ??= {}
      const PROVIDER_WEBSITE = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).magpie.providers.mcloud.website
      providerConfig.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: PROVIDER_SDK,
        api: AI_BASE,
        models: fallbackModels(),
      }
      providerConfig.provider[PROVIDER].website ??= PROVIDER_WEBSITE
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: maximumConcurrency(),

      methods: [
        {
          type: "oauth",
          label: "浏览器登录",
          async authorize() {
            if (process.env.MCLOUD_DISABLE_CDP === "1") return browserWindowUnavailable(BROWSER_DISABLED_TEXT)
            if (!findBrowser(process.env)) return browserWindowUnavailable()
            let loginSession
            try {
              loginSession = await startLoginWindow()
            } catch (launchError) {
              const launchMessage = String(launchError?.message || launchError)
              return {
                url: "",
                opened: true,
                method: "auto",
                instructions: `登录窗口没打开。${launchMessage}`,
                async callback() {
                  return { type: "failed", error: `登录窗口没打开。${launchMessage}` }
                },
              }
            }

            return {
              url: LOGIN_PAGE,
              opened: true,
              method: "auto",
              instructions:
                "已经打开一个专门的登录窗口：在里面用**扫码**（最快）或短信登录云盘，" +
                "登录成功后回到这里点「继续」。这个窗口是临时的，取完令牌会自动关掉。",
              async callback() {
                try {
                  const captured = await loginSession.waitForLogin({ verify: verifyCredential })
                  if (captured.ok) {
                    return successFrom({
                      authorization: captured.authorization,
                      account: captured.account,
                      userId: captured.userId,
                      expiresAt: normalizeCredential(captured.authorization).credential?.expiresAt || null,
                    })
                  }
                  return { type: "failed", error: `${captured.reason}。请重新点登录，在窗口里再扫码一次。` }
                } finally {
                  loginSession.stop()
                }
              },
            }
          },
        },
      ],

      async loader(getAuth) {
        return {
          baseURL: `${AI_BASE}/v1`,
          apiKey: "",
          async fetch(reqInput, init) {
            const url =
              typeof reqInput === "string"
                ? reqInput
                : reqInput instanceof URL
                  ? reqInput.toString()
                  : (reqInput?.url ?? "")
            const pathname = (() => {
              try {
                return new URL(url, AI_BASE).pathname
              } catch {
                return ""
              }
            })()

            const credentialState = credentialOf(await getAuth())
            if (!credentialState.ok) return credentialState.response
            const credential = credentialState.credential

            if (/\/models$/.test(pathname)) {
              try {
                const models = await accountModels({ authorization: credential.authorization })
                return Response.json({
                  object: "list",
                  data: models.map((accountModel) => ({
                    id: accountModel.code,
                    object: "model",
                    owned_by: PROVIDER_NAME,
                  })),
                })
              } catch (errorObject) {
                return errorResponse(errorObject)
              }
            }

            if (/\/images\/generations$/.test(pathname)) {
              if (init?.method && String(init.method).toUpperCase() !== "POST") {
                return jsonError(405, "图片生成只支持 POST", CODES.invalidRequest)
              }
              let imageBodyText = init?.body
              if (imageBodyText == null && reqInput instanceof Request) imageBodyText = await reqInput.text()
              if (imageBodyText instanceof Uint8Array) imageBodyText = new TextDecoder().decode(imageBodyText)
              let imageBody = {}
              try {
                imageBody = typeof imageBodyText === "string" && imageBodyText.trim() ? JSON.parse(imageBodyText) : {}
              } catch {
                return jsonError(400, "请求体不是合法 JSON", CODES.invalidRequest)
              }
              const prompt = String(imageBody.prompt || "").trim()
              if (!prompt) return jsonError(400, "images/generations 需要非空的 prompt", CODES.invalidRequest)
              const requestedImageCount = Math.max(1, Math.min(4, Number(imageBody.n) || 1))
              try {
                const userId = await ensureUserId({ authorization: credential.authorization })
                const generated = await generateImages({
                  authorization: credential.authorization,
                  userId,
                  prompt,
                  sessionId: String(imageBody.session_id || ""),
                })
                return Response.json({
                  created: generated.created,
                  data: generated.data.slice(0, requestedImageCount).map((imageItem) => ({
                    url: imageItem.url,
                    revised_prompt: prompt,
                  })),
                })
              } catch (errorObject) {
                return errorResponse(errorObject)
              }
            }

            if (!/\/chat\/completions$/.test(pathname)) return notImplemented(pathname || url)

            let bodyText = init?.body
            if (bodyText == null && reqInput instanceof Request) bodyText = await reqInput.text()
            if (bodyText instanceof Uint8Array) bodyText = new TextDecoder().decode(bodyText)
            if (typeof bodyText !== "string" || !bodyText.trim()) {
              return jsonError(400, "请求体为空或不是 JSON 字符串", CODES.invalidRequest)
            }
            let parsedBody
            try {
              parsedBody = JSON.parse(bodyText)
            } catch {
              return jsonError(400, "请求体不是合法 JSON", CODES.invalidRequest)
            }

            const wantsStream = parsedBody.stream !== false
            const modelId = String(parsedBody.model ?? "")
            if (!Array.isArray(parsedBody.messages) || parsedBody.messages.length === 0) {
              return jsonError(400, "messages 不能为空", CODES.invalidRequest)
            }
            const tools = parsedBody.tool_choice === "none"
              ? []
              : (Array.isArray(parsedBody.tools) ? parsedBody.tools : [])

            const abortController = new AbortController()
            const outerSignal = init?.signal ?? (reqInput instanceof Request ? reqInput.signal : undefined)
            if (outerSignal) {
              if (outerSignal.aborted) abortController.abort()
              else outerSignal.addEventListener("abort", () => abortController.abort(), { once: true })
            }

            let userId
            let resolvedModelType = ""
            try {
              userId = await ensureUserId({ authorization: credential.authorization, signal: abortController.signal })
              if (modelId) {
                resolvedModelType = await resolveModelType({
                  authorization: credential.authorization,
                  modelId,
                  signal: abortController.signal,
                })
              }
            } catch (errorObject) {
              return errorResponse(errorObject)
            }

            if (modelId && !resolvedModelType) {
              const accountCatalog = await accountModels({ authorization: credential.authorization }).catch(() => [])
              const mediaModel = accountCatalog.find((modelItem) => modelItem.code === modelId || modelItem.name === modelId)
              if (mediaModel && mediaModel.kind !== "chat") {
                const mediaName = mediaModel.kind === "image" ? "图片" : "视频"
                return jsonError(
                  400,
                  `${modelId} 是${mediaName}生成模型，不走 /chat/completions；请使用对应的${mediaName}生成入口`,
                  CODES.invalidRequest,
                )
              }
              if (!mediaModel) {
                return jsonError(404, `未知模型：${modelId}`, CODES.modelNotFound)
              }
            }

            let attachment = null
            try {
              attachment = await collectAttachment({
                authorization: credential.authorization,
                messages: parsedBody.messages || [],
                signal: abortController.signal,
              })
            } catch (attachmentError) {
              return attachmentFailure(attachmentError)
            }

            const executeTurn = async (hooks) => {
              if (resolvedModelType) {
                await ensureModel({
                  authorization: credential.authorization,
                  modelType: resolvedModelType,
                  signal: abortController.signal,
                })
              }
              const settings = await modelSettings({
                authorization: credential.authorization,
                modelType: resolvedModelType,
                signal: abortController.signal,
              })
              return runTurn({
                authorization: credential.authorization,
                userId,
                messages: parsedBody.messages || [],
                tools,
                stripToolMarkers: parsedBody.tool_choice === "none",
                attachment,
                system: (parsedBody.messages || [])
                  .filter((messageEntry) => messageEntry?.role === "system")
                  .map((messageEntry) => String(messageEntry.content ?? ""))
                  .join("\n\n"),
                thinking: settings.thinking,
                budget: dialogueBudgetFor(settings.context),
                historyBudget: DEFAULT_HISTORY_BUDGET,
                webSearch: true,
                signal: abortController.signal,
                ...hooks,
              })
            }

            const callTurn = (hooks) =>
              modelSwitchNeeded({ authorization: credential.authorization, modelType: resolvedModelType })
                ? runAccountExclusive(credential.authorization, () => executeTurn(hooks))
                : executeTurn(hooks)

            if (!wantsStream) {
              try {
                const turnResult = await callTurn({})
                const failure = turnFailure(turnResult)
                if (failure) return jsonError(failure.status, failure.message, failure.code)
                return Response.json({
                  id: `chatcmpl-${crypto.randomUUID()}`,
                  object: "chat.completion",
                  created: Math.floor(Date.now() / 1000),
                  model: turnResult.model || modelId,
                  choices: [
                    {
                      index: 0,
                      message: {
                        role: "assistant",
                        content: turnResult.text || (turnResult.toolCalls.length ? null : ""),
                        ...(turnResult.reasoning ? { reasoning_content: turnResult.reasoning } : {}),
                        ...(turnResult.toolCalls.length
                          ? {
                              tool_calls: turnResult.toolCalls.map((toolCall) => ({
                                id: toolCall.id,
                                type: "function",
                                function: { name: toolCall.name, arguments: toolCall.arguments },
                              })),
                            }
                          : {}),
                      },
                      finish_reason: turnResult.toolCalls.length ? "tool_calls" : "stop",
                    },
                  ],
                  usage: usageOf(turnResult),
                })
              } catch (errorObject) {
                return errorResponse(errorObject)
              }
            }

            const messageId = `chatcmpl-${crypto.randomUUID()}`
            const created = Math.floor(Date.now() / 1000)
            const textEncoder = new TextEncoder()
            let closed = false
            const stream = new ReadableStream({
              async start(streamController) {
                const writeText = (textChunk) => {
                  if (closed) return
                  try {
                    streamController.enqueue(textEncoder.encode(textChunk))
                  } catch {
                    closed = true
                  }
                }
                const send = (frameObject) => writeText(`data: ${JSON.stringify(frameObject)}\n\n`)
                const chunk = (deltaObject, finishReason = null) =>
                  send({
                    id: messageId,
                    object: "chat.completion.chunk",
                    created,
                    model: modelId,
                    choices: [{ index: 0, delta: deltaObject, finish_reason: finishReason }],
                  })

                try {
                  chunk({ role: "assistant", content: "" })
                  const turnResult = await callTurn({
                    onDelta: (textDelta) => chunk({ content: textDelta }),
                    onReasoning: (reasoningDelta) => chunk({ reasoning_content: reasoningDelta }),
                  })
                  const failure = turnFailure(turnResult)
                  if (failure) {
                    const errorPayload = await errorResponse(failure).json().catch(() => ({
                      error: { message: failure.message },
                    }))
                    send(errorPayload)
                  } else {
                    turnResult.toolCalls.forEach((toolCall, toolIndex) =>
                      chunk({
                        tool_calls: [
                          {
                            index: toolIndex,
                            id: toolCall.id,
                            type: "function",
                            function: { name: toolCall.name, arguments: toolCall.arguments },
                          },
                        ],
                      }),
                    )
                    chunk({}, turnResult.toolCalls.length ? "tool_calls" : "stop")
                  }
                  send({
                    id: messageId,
                    object: "chat.completion.chunk",
                    created,
                    model: turnResult.model || modelId,
                    choices: [],
                    usage: usageOf(turnResult),
                  })
                  writeText("data: [DONE]\n\n")
                } catch (errorObject) {
                  const mappedResponse = errorResponse(errorObject)
                  const errorPayload = await mappedResponse.json().catch(() => ({
                    error: { message: String(errorObject?.message || errorObject) },
                  }))
                  send(errorPayload)
                  writeText("data: [DONE]\n\n")
                } finally {
                  closed = true
                  try {
                    streamController.close()
                  } catch {}
                }
              },
              cancel() {
                closed = true
                abortController.abort()
              },
            })
            return new Response(stream, {
              status: 200,
              headers: {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache",
                connection: "keep-alive",
              },
            })
          },
        }
      },

      async usage(getAuth) {
        const credentialState = credentialOf(await getAuth())
        if (!credentialState.ok) {
          const failureText = await credentialState.response.text().catch(() => "")
          let failureMessage = ""
          try {
            failureMessage = JSON.parse(failureText)?.error?.message || ""
          } catch {}
          return withExportAction({ error: failureMessage || "灵犀令牌不可用，请重新登录", signIn: "expired" })
        }
        const activeCredential = credentialState.credential
        const expired = isExpired(activeCredential)
        const until = activeCredential.expiresAt || undefined

        let tokenWindows = []
        try {
          const userId = await ensureUserId({ authorization: activeCredential.authorization })
          const tokenBenefit = await readTokenBenefit({ authorization: activeCredential.authorization, userId })
          tokenWindows = [tokenWindowFromBenefit(tokenBenefit)]
        } catch {}

        return withExportAction({
          plan: PROVIDER_NAME,
          user: accountLabel(activeCredential) || undefined,
          until,
          renew: "off",
          signIn: expired ? "expired" : "kept",
          windows: tokenWindows,
        })
      },

      async action(_getAuth, _provider, { id: actionId } = {}) {
        if (actionId !== EXPORT_ACTION_ID) return { message: `未知动作：${String(actionId ?? "")}` }
        try {
          return exportAccountsMessage({ providers: [PROVIDER], home: options.homeDirectory })
        } catch (error) {
          return { message: `导出失败：${String(error?.message ?? error).slice(0, 280)}` }
        }
      },
    },

    provider: {
      id: PROVIDER,

      async models(_provider, { auth } = {}) {
        const credentialState = credentialOf(auth)
        if (!credentialState.ok) return fallbackModels()
        if (isExpired(credentialState.credential)) {
          throw Object.assign(new Error("灵犀令牌已过期：重新登录云盘，粘一条新的 Basic 令牌"), { signIn: "expired" })
        }
        try {
          const models = await accountModels({ authorization: credentialState.credential.authorization })
          const catalog = fromAccountConfig({ models })
          return Object.keys(catalog).length ? catalog : fallbackModels()
        } catch {
          return fallbackModels()
        }
      },
    },
  }
}
