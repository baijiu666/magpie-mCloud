// tests/helpers/fake-upstream.mjs —— 假上游：按灵犀的真实帧形状回 SSE
//
// 为什么值得造这一层：插件里最容易错的不是 HTTP，而是**帧的语义**
// （上游的 outContent 是累计快照、finishReason=stop 才收尾、错误是 200 + SSE 帧）。
// 有假上游，这些都能离线断言，不用真令牌、不碰真账号。

import http from "node:http"

/** 上游一帧（累计内容） */
export function frame(outContent, extra = {}) {
  const flowResult = { outContent, ...extra }
  return `data: ${JSON.stringify({ success: true, data: { flowResult, sessionId: "s-1", dialogueId: "d-1" } })}\n\n`
}

export function stopFrame() {
  return frame("", { finishReason: "stop" })
}

export function errorFrame(message, code = "10030301") {
  return `data: ${JSON.stringify({ success: false, code, message })}\n\n`
}

export function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      let json = null
      try {
        json = JSON.parse(raw)
      } catch {
        /* 非 JSON 就留原文 */
      }
      resolve({ raw, json })
    })
  })
}

const DEFAULT_MODELS = [
  {
    modelType: "huoshan_deepseek_v4_1_flash",
    description: "DeepSeek-V4.1-Flash",
    defaultMode: 1,
    maxInputLength: 40000,
    // 这个模型 App 里没有思考开关（能力位 false），后端却总会思考 —— 经典的误导来源
    enableSetThinking: false,
    enableNetworkSearch: true,
  },
  {
    modelType: "blian_qwen38_max",
    description: "qwen3.8-Max",
    defaultMode: 0,
    maxInputLength: 800000,
    enableSetThinking: true,
    enableNetworkSearch: true,
  },
  {
    modelType: "moma_glm_5_2",
    description: "GLM-5.2",
    defaultMode: 0,
    maxInputLength: 40000,
    enableSetThinking: true,
    enableNetworkSearch: false,
  },
]

const DEFAULT_CATALOG = [
  { code: "moma_kimi_k3_1_pro", name: "Kimi-K3.1-Pro", lengthLimit: 40000 },
]

/**
 * 起一个假上游。
 * @param {{ chat?: (body: any, req: http.IncomingMessage, res: http.ServerResponse) => any,
 *           models?: () => any[], catalog?: () => any[] }} opts
 */
export async function startFakeUpstream(opts = {}) {
  const requests = []
  /** 对话端点的行为可以在用例里临时换掉（默认回「你好！」） */
  let chatHandler = opts.chat || null
  /** 让 config/get 挂掉，用来验证「退回 /v1/models」那条路 */
  let modelsDown = false
  /** 上传走「秒传」还是「预签名 PUT」 */
  let uploadRapid = false
  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": "*" })
      return res.end()
    }
    const { raw, json } = await readBody(req)
    const path = new URL(req.url, "http://localhost").pathname
    requests.push({ path, method: req.method, headers: req.headers, body: json, raw })

    const sendSse = (chunks) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
      for (const c of chunks) res.write(c)
      res.end()
    }

    if (path === "/api/outer/assistant/chat/v2/add") {
      if (chatHandler) return chatHandler(json, req, res)
      return sendSse([frame("你"), frame("你好"), frame("你好！"), stopFrame()])
    }
    // ── 个人云盘上传三步 ──
    if (path === "/hcy/file/create") {
      const host = req.headers.host
      const data = uploadRapid
        ? { fileId: "f-test-1", rapidUpload: true }
        : { fileId: "f-test-1", uploadId: "up-1", partInfos: [{ partNumber: 1, uploadUrl: `http://${host}/put/f-test-1` }] }
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(JSON.stringify({ success: true, data }))
    }
    if (path === "/hcy/file/complete") {
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(JSON.stringify({ success: true, data: { fileId: "f-test-1" } }))
    }
    if (req.method === "PUT" && path.startsWith("/put/")) {
      res.writeHead(200, { "content-type": "text/plain" })
      return res.end("ok")
    }
    // ── 权益平台（额度）：真机上是另一台 host，测试里共用同一个假上游 ──
    if (path === "/isbo2/openApi/queryAvailableBenefitV2") {
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(
        JSON.stringify({
          success: true,
          data: { userAvailableBenefitList: [{ benefitNo: "RHR135", benefitValue: 600000, benefitUsed: 100000 }] },
        }),
      )
    }
    if (path === "/isbo2/openApi/queryMonthlyTokenConsumption") {
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(JSON.stringify({ success: true, data: { totalTokens: 123456 } }))
    }
    if (path === "/user/getUser") {
      // userId 的换取（真实上游是独立 host user-njs.yun.139.com）
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(JSON.stringify({ success: true, data: { userDomainId: "u-test-1" } }))
    }
    if (path === "/api/outer/assistant/chat/config/get") {
      if (modelsDown) {
        res.writeHead(500, { "content-type": "application/json" })
        return res.end(JSON.stringify({ success: false, message: "config/get 暂时挂了" }))
      }
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(
        JSON.stringify({
          success: true,
          data: {
            modelList: (opts.models || (() => DEFAULT_MODELS))(),
            modelThinkingStatus: true,
            networkSearchStatus: false,
          },
        }),
      )
    }
    if (path === "/api/outer/assistant/chat/config") {
      // 切换模型 + 思考开关（账号级）
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(JSON.stringify({ success: true, data: {} }))
    }
    if (path === "/api/outer/assistant/config/get") {
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(JSON.stringify({ success: true, data: { modelConfig: (opts.catalog || (() => DEFAULT_CATALOG))() } }))
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ success: false, message: `fake upstream: 未实现 ${path}` }))
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    /** 只取对话端点那几条，测试里最常用 */
    chats: () => requests.filter((r) => r.path === "/api/outer/assistant/chat/v2/add"),
    /** 换掉对话端点的行为，返回上一个 handler（便于用例结束时还原） */
    setChatHandler: (fn) => {
      const prev = chatHandler
      chatHandler = fn
      return prev
    },
    setModelsDown: (v) => {
      modelsDown = !!v
    },
    setUploadRapid: (v) => {
      uploadRapid = !!v
    },
    uploads: () => requests.filter((r) => r.path.startsWith("/hcy/file/") || (r.method === "PUT" && r.path.startsWith("/put/"))),
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 拼一条看起来真实的灵犀令牌（13 位毫秒时间戳放在 secret 里） */
export function basicToken({ phone = "13800138000", secret = "abcdef0123456789", expiresAt } = {}) {
  const stamp = expiresAt ? `|${new Date(expiresAt).getTime()}` : ""
  return "Basic " + Buffer.from(`mobile:${phone}:${secret}${stamp}`, "utf8").toString("base64")
}
