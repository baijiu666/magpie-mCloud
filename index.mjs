// magpie 插件 · 移动云盘「灵犀」AI
//
// 这个插件只做一件事：把云盘 App 里那个「AI 空间」的对话能力接进 magpie。
//
// ═══ 它面对的是一条什么样的上游 ═══
//   · 对话：POST https://ai.yun.139.com/api/outer/assistant/chat/v2/add，SSE 流
//   · 鉴权：Authorization: Basic base64(前缀:手机号:令牌)
//   · **模型是账号级设置**：请求体里没有 model 字段，切模型要另外调 /chat/config
//   · **没有 tools / function calling 协议**：工具调用靠提示词约定 + 文本标记，
//     由我们在 src/tools.mjs 里解析成标准 tool_calls，交给客户端执行
//
// 这些事实来自对云盘 App 内嵌 AI 前端（ai-helper）的取证，见 docs/AI空间.md。
//
// ═══ 分层 ═══
//   protocol.mjs  帧怎么读（累计全量 → 增量）        prompt.mjs  消息 → 一段文本
//   api.mjs       HTTP/SSE 与端点                   tools.mjs   工具清单 / 切流 / 解析
//   chat.mjs      一轮怎么跑完（含超长降级）        account.mjs userId / 模型 / 账号态
//   usage.mjs     额度查询                          errors.mjs  status+code+message

import { accountModels, ensureModel, ensureUserId, resolveModelType } from "./src/account.mjs"
import { fetchUserId } from "./src/api.mjs"
import { captureFromBrowser } from "./src/browserlogin.mjs"
import { LOGIN_PAGE, findBrowser, startLoginWindow } from "./src/cdp-login.mjs"
import { estimateTokens, runTurn } from "./src/chat.mjs"
import { accountLabel, isExpired, maskPhone, normalizeCredential } from "./src/credential.mjs"
import { CODES, errorResponse, jsonError, notImplemented, signInRequired } from "./src/errors.mjs"
import { ICON } from "./src/icon.mjs"
import { AI_BASE, PROVIDER, PROVIDER_NAME, fallbackModels, fromAccountConfig } from "./src/models.mjs"
import { formatTokens, readTokenBenefit } from "./src/usage.mjs"
import { ATTACH, dataUrlToBuffer, imageUrlOf, uploadName, uploadToCloud } from "./src/upload.mjs"

const SDK = "@ai-sdk/openai-compatible"

/** 单轮附件上限（图片与文档共用；多传也只会拖慢这一轮） */
const MAX_ATTACHMENTS = 8

/**
 * 把「这一轮用户消息里的图片/文件」传进用户自己的云盘，换成上游认的 fileId。
 *
 * 只取**最后一条用户消息**里的附件：历史里的图片每轮重传既慢，又会在云盘里堆一堆同名文件
 * （上游按文件名去重，很容易把旧图当成这一轮的图）。历史里的图片在正文里留 `[图片]` 占位。
 */
async function collectAttachment({ authorization, messages, signal }) {
  const lastUser = [...(messages || [])].reverse().find((m) => m?.role === "user")
  if (!lastUser || !Array.isArray(lastUser.content)) return null

  const fileList = []
  const types = new Set()

  const push = (fileId, name) => {
    if (fileList.length >= MAX_ATTACHMENTS) return
    if (fileList.some((f) => f.fileId === fileId)) return
    fileList.push({ fileId, name })
  }

  for (const part of lastUser.content) {
    if (fileList.length >= MAX_ATTACHMENTS) break
    if (part?.type === "image_url" || part?.type === "image") {
      const file = dataUrlToBuffer(imageUrlOf(part))
      if (!file) continue // 外链图片拿不到内容，上游又只认 fileId，只能放弃
      const up = await uploadToCloud({ authorization, buffer: file.buffer, mime: file.mime, signal })
      push(up.fileId, up.name)
      types.add(ATTACH.image)
      continue
    }
    if (part?.type === "file" || part?.type === "input_file") {
      const name = part.filename || part.file?.filename || part.name || "file"
      const file = dataUrlToBuffer(part.file?.file_data || part.file_data || part.data || part.file?.data)
      if (!file) continue // 纯文本文件已经在提示词里内联，不需要附件
      const up = await uploadToCloud({
        authorization,
        buffer: file.buffer,
        name: uploadName(file.buffer, name),
        mime: file.mime,
        signal,
      })
      push(up.fileId, up.name)
      types.add(ATTACH.document)
    }
  }

  if (!fileList.length) return null
  return { attachmentTypeList: [...types], fileList }
}

/** 取 magpie 账号里的那条凭据（api 类型是 key；oauth 类型留作以后） */
function rawOf(auth) {
  if (!auth) return ""
  if (typeof auth === "string") return auth
  for (const f of ["key", "access", "refresh"]) if (typeof auth[f] === "string" && auth[f]) return auth[f]
  return ""
}

/** 令牌 → 可用凭据；三种失败就地变成 401，并说清是哪一种 */
function credentialOf(auth) {
  const raw = rawOf(auth)
  if (!raw) {
    return {
      ok: false,
      response: signInRequired(
        "还没有登录：给「移动云盘灵犀」添加账号，粘贴云盘登录响应里的 Basic 令牌（README 有取法）",
      ),
    }
  }
  const norm = normalizeCredential(raw)
  if (!norm.ok) return { ok: false, response: signInRequired(norm.message) }
  if (isExpired(norm.credential)) {
    return {
      ok: false,
      response: jsonError(
        401,
        `令牌已在 ${norm.credential.expiresAt} 过期：重新登录云盘、粘一条新的 Basic 令牌即可（不用重启）`,
        CODES.sessionExpired,
        "authentication_error",
      ),
    }
  }
  return { ok: true, credential: norm.credential }
}

/** 校验一条 Basic 是否可用（拿 userId 就算通） */
async function verifyCredential(authorization) {
  const userId = await fetchUserId({ authorization })
  return { ok: true, userId }
}

/** 浏览器登录拿到的凭据 → magpie 的 success 形状（accountId 给人看，uid 给宿主认人） */
function successFrom(c) {
  return {
    type: "success",
    access: c.authorization,
    accountId: maskPhone(c.account) || c.account || "云盘账号",
    ...(c.userId ? { uid: c.userId } : {}),
    ...(c.expiresAt ? { expires: c.expiresAt } : {}),
  }
}
/** 从请求体里读「要不要思考」：显式开关优先，其次看客户端给的档位 */
function decideThinking(body, optionOn) {
  if (optionOn("think_off")) return false
  const effort = String(body?.reasoning_effort ?? body?.reasoning?.effort ?? "").toLowerCase()
  if (!effort) return false // App 里「深度思考」默认就是关的
  return !["off", "none", "disable", "disabled"].includes(effort)
}

export const LingxiPlugin = async (input = {}) => {
  const optionOn = (key) => input?.magpie?.option?.(PROVIDER, key) === true

  const options = [
    {
      key: "web_search",
      label: "联网搜索",
      description:
        "开着时每轮都要求上游联网搜索；关着跟随你在云盘 App 里设的账号开关（推荐关：更省额度，也不容易被路由成功能卡片）",
      default: false,
    },
    {
      key: "think_off",
      label: "关闭深度思考",
      description: "开着时每轮都要求上游不思考，回答更快；关着按模型是否支持、以及客户端给的档位决定",
      default: false,
    },
  ]

  return {
    // ═══ ① provider 与兜底模型表 ═══
    config(cfg) {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: AI_BASE, // 真实请求由 loader 接管，这里只是占位
        models: fallbackModels(),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      // 模型与两个开关都是账号级：两个不同模型同时跑会互相切走，所以并发给 2 而不是更大
      maxConcurrency: 2,
      options,

      // 云盘没有 OAuth：它的登录是「自己那套」（滑块/短信/扫码）。所以不做代跑，
      // 而是把登录交给用户自己的浏览器，插件只负责在登完之后把登录态读走。
      // 两种登录方式：
      //   ① 浏览器登录（推荐）：插件开一个**独立的浏览器窗口**（临时 profile + 调试端口），
      //      用户在里面照常登录（扫码/短信/滑块都行），然后我们从页面状态里把令牌取走。
      //      为什么要开自己的窗口：云盘网页把令牌写进 cookie，而运行中的 Chrome 的 cookie 库
      //      被独占且加密，插件解不开；自己开的窗口能用 CDP 直接问页面，不碰任何磁盘加密。
      //   ② 粘贴令牌：没有浏览器 / 读不到时的兜底。
      methods: [
        {
          type: "oauth",
          label: "浏览器登录（推荐）",
          async authorize() {
            // 快路：本机浏览器 localStorage 里已经有登录态（有的版本会存这里）
            const already = await captureFromBrowser({ verify: verifyCredential }).catch(() => ({ ok: false }))
            if (already.ok) {
              return {
                url: "",
                opened: true,
                method: "auto",
                instructions: `已从浏览器读到云盘登录态（${maskPhone(already.account) || "已登录"}），不需要再登录。`,
                async callback() {
                  return successFrom(already)
                },
              }
            }

            // 主路：开受控窗口，用 CDP 读页面里的登录态
            const canCmd = process.env.MCLOUD_DISABLE_CDP !== "1" && !!findBrowser(process.env)
            let session = null
            if (canCmd) {
              session = await startLoginWindow().catch(() => null)
            }
            if (!session) {
              // 没浏览器可用：退回「让用户在自己的浏览器里登，然后扫 localStorage」
              return {
                url: LOGIN_PAGE,
                opened: false,
                method: "auto",
                instructions:
                  "在弹出的页面里正常登录云盘，登录成功后回到这里点「继续」；" +
                  "如果读不到，用下面那条「粘贴令牌」也能登录。",
                async callback() {
                  const got = await captureFromBrowser({ verify: verifyCredential }).catch(() => ({ ok: false }))
                  if (got.ok) return successFrom(got)
                  return { type: "failed", error: `${got.reason || "没读到登录态"}。改用「粘贴令牌」也能登录。` }
                },
              }
            }

            return {
              url: "",
              opened: true,
              method: "auto",
              instructions:
                "已经打开一个专门的登录窗口：在里面用**扫码**（最快）或短信登录云盘，" +
                "登录成功后回到这里点「继续」。这个窗口是临时的，取完令牌会自动关掉。",
              async callback() {
                try {
                  const got = await session.waitForLogin({ verify: verifyCredential })
                  if (got.ok) {
                    return successFrom({
                      authorization: got.authorization,
                      account: got.account,
                      userId: got.userId,
                      expiresAt: normalizeCredential(got.authorization).credential?.expiresAt || null,
                    })
                  }
                  return { type: "failed", error: `${got.reason}。改用「粘贴令牌」也能登录。` }
                } finally {
                  session.stop()
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "粘贴令牌（备用）",
          placeholder: "Basic bW9iaWxlOjEzODAwMDAwMDAwOjEyMzQ1Njc4OTA…",
        },
      ],

      // 没有续期通路：云盘重新登录会顶掉 App 侧的旧令牌，只能重贴
      // （契约里没有 expires 的账号本来也永不续期，所以这里连 refresh 都不提供）

      // ═══ ② 请求接管 ═══
      async loader(getAuth) {
        return {
          baseURL: `${AI_BASE}/v1`,
          apiKey: "", // 鉴权走 Authorization: Basic，由下面注入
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

            const ready = credentialOf(await getAuth())
            if (!ready.ok) return ready.response
            const credential = ready.credential

            // ── /models：给不认识 magpie 的客户端留一条 ──
            if (/\/models$/.test(pathname)) {
              try {
                const models = await accountModels({ authorization: credential.authorization })
                return Response.json({
                  object: "list",
                  data: models.map((m) => ({ id: m.code, object: "model", owned_by: PROVIDER_NAME })),
                })
              } catch (e) {
                return errorResponse(e)
              }
            }

            if (!/\/chat\/completions$/.test(pathname)) return notImplemented(pathname || url)

            // ── 请求体 ──
            let bodyText = init?.body
            if (bodyText == null && reqInput instanceof Request) bodyText = await reqInput.text()
            if (bodyText instanceof Uint8Array) bodyText = new TextDecoder().decode(bodyText)
            if (typeof bodyText !== "string" || !bodyText.trim()) {
              return jsonError(400, "请求体为空或不是 JSON 字符串", CODES.invalidRequest)
            }
            let parsed
            try {
              parsed = JSON.parse(bodyText)
            } catch {
              return jsonError(400, "请求体不是合法 JSON", CODES.invalidRequest)
            }

            const wantsStream = parsed.stream !== false
            const modelId = String(parsed.model ?? "")
            const tools = Array.isArray(parsed.tools) ? parsed.tools : []

            const ac = new AbortController()
            const outerSignal = init?.signal ?? (reqInput instanceof Request ? reqInput.signal : undefined)
            if (outerSignal) {
              if (outerSignal.aborted) ac.abort()
              else outerSignal.addEventListener("abort", () => ac.abort(), { once: true })
            }

            // ── 账号级准备：userId + 切到客户端要的模型 ──
            let userId
            try {
              userId = await ensureUserId({ authorization: credential.authorization, signal: ac.signal })
              if (modelId) {
                const modelType = await resolveModelType({
                  authorization: credential.authorization,
                  modelId,
                  signal: ac.signal,
                }).catch(() => "")
                if (modelType) {
                  await ensureModel({
                    authorization: credential.authorization,
                    modelType,
                    signal: ac.signal,
                  })
                }
              }
            } catch (e) {
              return errorResponse(e)
            }

            // ── 这一轮的附件（图片/文档先传进用户云盘换 fileId） ──
            const attachment = await collectAttachment({
              authorization: credential.authorization,
              messages: parsed.messages || [],
              signal: ac.signal,
            }).catch(() => null)

            const run = (hooks) =>
              runTurn({
                authorization: credential.authorization,
                userId,
                messages: parsed.messages || [],
                tools,
                attachment,
                system: (parsed.messages || [])
                  .filter((m) => m?.role === "system")
                  .map((m) => String(m.content ?? ""))
                  .join("\n\n"),
                thinking: decideThinking(parsed, optionOn),
                webSearch: optionOn("web_search"),
                signal: ac.signal,
                ...hooks,
              })

            if (!wantsStream) {
              try {
                const r = await run({})
                if (r.error) {
                  return errorResponse({ message: r.error, code: r.code, status: r.code === "10030301" ? 502 : 502 })
                }
                if (r.card && !r.text) {
                  return jsonError(
                    502,
                    "上游把这句话当成了功能请求，返回了推荐卡片（没有真正回答）。换个说法再试一次。",
                    CODES.upstreamError,
                  )
                }
                const usage = {
                  prompt_tokens: estimateTokens(r.promptText),
                  completion_tokens: estimateTokens(r.text) + estimateTokens(r.reasoning),
                  total_tokens: estimateTokens(r.promptText) + estimateTokens(r.text) + estimateTokens(r.reasoning),
                }
                return Response.json({
                  id: `chatcmpl-${crypto.randomUUID()}`,
                  object: "chat.completion",
                  created: Math.floor(Date.now() / 1000),
                  model: modelId || r.model,
                  choices: [
                    {
                      index: 0,
                      message: {
                        role: "assistant",
                        content: r.text || (r.toolCalls.length ? null : ""),
                        ...(r.reasoning ? { reasoning_content: r.reasoning } : {}),
                        ...(r.toolCalls.length
                          ? {
                              tool_calls: r.toolCalls.map((c) => ({
                                id: c.id,
                                type: "function",
                                function: { name: c.name, arguments: c.arguments },
                              })),
                            }
                          : {}),
                      },
                      finish_reason: r.toolCalls.length ? "tool_calls" : "stop",
                    },
                  ],
                  usage,
                })
              } catch (e) {
                return errorResponse(e)
              }
            }

            // ── 流式 ──
            const id = `chatcmpl-${crypto.randomUUID()}`
            const created = Math.floor(Date.now() / 1000)
            const enc = new TextEncoder()
            let closed = false
            const stream = new ReadableStream({
              async start(ctrl) {
                const raw = (s) => {
                  if (closed) return
                  try {
                    ctrl.enqueue(enc.encode(s))
                  } catch {
                    closed = true
                  }
                }
                const send = (obj) => raw(`data: ${JSON.stringify(obj)}\n\n`)
                const chunk = (delta, finish = null) =>
                  send({
                    id,
                    object: "chat.completion.chunk",
                    created,
                    model: modelId,
                    choices: [{ index: 0, delta, finish_reason: finish }],
                  })

                try {
                  chunk({ role: "assistant", content: "" })
                  const r = await run({
                    onDelta: (t) => chunk({ content: t }),
                    onReasoning: (t) => chunk({ reasoning_content: t }),
                  })
                  if (r.error) {
                    // 已经 200 开头了，只能用错误帧表达语义（带 code + status 供宿主决策）
                    const mapped = errorResponse({ message: r.error, code: r.code, status: 502 })
                    const payload = await mapped.json().catch(() => ({ error: { message: r.error } }))
                    send(payload)
                  } else {
                    r.toolCalls.forEach((c, i) =>
                      chunk({
                        tool_calls: [{ index: i, id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } }],
                      }),
                    )
                    chunk({}, r.toolCalls.length ? "tool_calls" : "stop")
                  }
                  send({
                    id,
                    object: "chat.completion.chunk",
                    created,
                    model: modelId,
                    choices: [],
                    usage: {
                      prompt_tokens: estimateTokens(r.promptText),
                      completion_tokens: estimateTokens(r.text) + estimateTokens(r.reasoning),
                      total_tokens:
                        estimateTokens(r.promptText) + estimateTokens(r.text) + estimateTokens(r.reasoning),
                    },
                  })
                  raw("data: [DONE]\n\n")
                } catch (e) {
                  const mapped = errorResponse(e)
                  const payload = await mapped.json().catch(() => ({ error: { message: String(e?.message || e) } }))
                  send(payload)
                  raw("data: [DONE]\n\n")
                } finally {
                  closed = true
                  try {
                    ctrl.close()
                  } catch {
                    /* 已关闭 */
                  }
                }
              },
              cancel() {
                closed = true
                ac.abort()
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

      // ═══ ③ 用量卡片 ═══
      // 额度是权益平台给的（RHR135），读不到就只报令牌有效期 —— 绝不编「已用 0 / 无限」。
      async usage(getAuth) {
        const ready = credentialOf(await getAuth())
        if (!ready.ok) {
          const text = await ready.response.text().catch(() => "")
          let message = ""
          try {
            message = JSON.parse(text)?.error?.message || ""
          } catch {
            /* 忽略 */
          }
          return { error: message || "灵犀令牌不可用，请重新登录", signIn: "expired" }
        }
        const cred = ready.credential
        const expired = isExpired(cred)
        const until = cred.expiresAt || undefined
        const left = until ? Math.round((Date.parse(until) - Date.now()) / 86_400_000) : null
        const expiryDisplay = expired
          ? "已过期"
          : left == null
            ? "到期时间未知（令牌里没有时间戳）"
            : left <= 0
              ? "今天到期"
              : `剩余 ${left} 天`

        let tokenWindow = null
        try {
          const userId = await ensureUserId({ authorization: cred.authorization })
          const b = await readTokenBenefit({ authorization: cred.authorization, userId })
          if (b.granted > 0) {
            tokenWindow = {
              name: "本月 Token",
              used: b.used,
              limit: b.granted,
              display:
                `剩余 ${formatTokens(b.balance)}` + (b.monthly != null ? `（本月已用 ${formatTokens(b.monthly)}）` : ""),
            }
          }
        } catch {
          /* 权益接口不可用：只报有效期 */
        }

        return {
          plan: PROVIDER_NAME,
          user: accountLabel(cred) || undefined,
          until,
          renew: "off",
          signIn: expired ? "expired" : "kept",
          windows: [
            ...(tokenWindow ? [tokenWindow] : []),
            { name: "令牌有效期", used: 0, aside: true, display: expiryDisplay, ...(until ? { resetsAt: until } : {}) },
          ],
        }
      },
    },

    // ═══ ④ 每账号的模型目录 ═══
    provider: {
      id: PROVIDER,

      async models(_provider, { auth } = {}) {
        const ready = credentialOf(auth)
        if (!ready.ok) return fallbackModels()
        if (isExpired(ready.credential)) {
          throw Object.assign(new Error("灵犀令牌已过期：重新登录云盘，粘一条新的 Basic 令牌"), { signIn: "expired" })
        }
        try {
          const models = await accountModels({ authorization: ready.credential.authorization })
          const catalog = fromAccountConfig({ models })
          return Object.keys(catalog).length ? catalog : fallbackModels()
        } catch {
          // 拉不到（离线 / 上游抽风）不该让整行模型消失
          return fallbackModels()
        }
      },
    },
  }
}

/** 给测试用 */
export const _internal = { decideThinking, rawOf, credentialOf }
