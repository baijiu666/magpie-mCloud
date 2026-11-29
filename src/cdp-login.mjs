import fileSystem from "node:fs"
import operatingSystem from "node:os"
import path from "node:path"

let cachedSpawnFunction = null
async function getSpawnFunction() {
  if (cachedSpawnFunction) return cachedSpawnFunction
  const childProcessModule = await import("node:child_process")
  cachedSpawnFunction = childProcessModule.spawn
  return cachedSpawnFunction
}

export const LOGIN_PAGE = "https://yun.139.com/w/#/"

const READ_PAGE_AUTH_SCRIPT = `(() => {
  const collectedState = { auth: null, ls: [], cookie: "" }
  try {
    const authState = window.MCloudVM && window.MCloudVM.$store && window.MCloudVM.$store.state && window.MCloudVM.$store.state.auth
    if (authState) collectedState.auth = {
      token: authState.token || "", authToken: authState.authToken || "",
      accountPhone: authState.accountPhone || "", account: authState.account || "",
      userDomainId: authState.userDomainId || ""
    }
  } catch (readError) {}
  try {
    for (let storageIndex = 0; storageIndex < localStorage.length; storageIndex++) {
      const storageKeyName = localStorage.key(storageIndex)
      const storageValue = localStorage.getItem(storageKeyName) || ""
      if (storageValue && storageValue.length < 8000) collectedState.ls.push([storageKeyName, storageValue])
    }
  } catch (readError) {}
  try { collectedState.cookie = document.cookie || "" } catch (readError) {}
  return JSON.stringify(collectedState)
})()`

const CANDIDATE_BROWSER_PATHS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  path.join(operatingSystem.homedir(), "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"),
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
]

export function findBrowser(env = process.env) {
  const configuredBrowserPath = env.MCLOUD_BROWSER_EXE
  if (configuredBrowserPath) return fileSystem.existsSync(configuredBrowserPath) ? configuredBrowserPath : ""
  return CANDIDATE_BROWSER_PATHS.find((browserPath) => fileSystem.existsSync(browserPath)) || ""
}

export function launchArgs({ port, profile, url = LOGIN_PAGE }) {
  return [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    "--new-window",
    url,
  ]
}

export function credentialFromPageState(state) {
  let pageState = state
  if (typeof pageState === "string") {
    try {
      pageState = JSON.parse(pageState)
    } catch {
      return null
    }
  }
  if (!pageState || typeof pageState !== "object") return null
  const token = String(pageState.token || pageState.authToken || "").trim()
  const phone = String(pageState.accountPhone || pageState.account || "").replace(/[\s-]/g, "")
  if (token.length < 16) return null
  if (!/^1[3-9]\d{9}$/.test(phone)) return null
  return { token, phone, authorization: `Basic ${Buffer.from(`mobile:${phone}:${token}`, "utf8").toString("base64")}` }
}

const PHONE_NUMBER_PATTERN = /1[3-9]\d{9}/
const TOKEN_SHAPED_PATTERN = /^[A-Za-z0-9+/=_.:-]{16,400}$/

function basicAuthorizationOf(phoneNumber, tokenText) {
  return `Basic ${Buffer.from(`mobile:${phoneNumber}:${tokenText}`, "utf8").toString("base64")}`
}

export function credentialCandidatesFromPageProbe(raw) {
  let probeState = raw
  if (typeof probeState === "string") {
    try {
      probeState = JSON.parse(probeState)
    } catch {
      return []
    }
  }
  if (!probeState || typeof probeState !== "object") return []

  const foundTokens = new Set()
  const foundPhoneNumbers = new Set()
  const candidates = []
  const addCandidate = (phoneCandidate, tokenCandidate) => {
    const tokenText = String(tokenCandidate || "").trim()
    const phoneNumber = String(phoneCandidate || "").replace(/[\s-]/g, "")
    if (!tokenText || tokenText.length < 16 || !/^1[3-9]\d{9}$/.test(phoneNumber)) return
    const candidateKey = `${phoneNumber}|${tokenText}`
    if (candidates.some((existingCandidate) => existingCandidate.key === candidateKey)) return
    candidates.push({
      key: candidateKey,
      phone: phoneNumber,
      token: tokenText,
      authorization: basicAuthorizationOf(phoneNumber, tokenText),
    })
  }

  const authState = probeState.auth
  if (authState && typeof authState === "object") {
    const authTokenValue = authState.token || authState.authToken
    const authPhoneValue = authState.accountPhone || authState.account
    if (authTokenValue) foundTokens.add(String(authTokenValue))
    if (authPhoneValue && PHONE_NUMBER_PATTERN.test(String(authPhoneValue))) {
      foundPhoneNumbers.add(PHONE_NUMBER_PATTERN.exec(String(authPhoneValue))[0])
    }
    addCandidate(authPhoneValue, authTokenValue)
  }

  for (const [storageKey, storageValue] of Array.isArray(probeState.ls) ? probeState.ls : []) {
    if (typeof storageValue !== "string") continue
    let storageRecord = null
    if (storageValue.startsWith("{")) {
      try {
        storageRecord = JSON.parse(storageValue)
      } catch {
        storageRecord = null
      }
    }
    if (storageRecord && typeof storageRecord === "object") {
      const storageToken = storageRecord.token || storageRecord.authToken
      const storagePhone = storageRecord.accountPhone || storageRecord.account || storageRecord.phone || storageRecord.userAccount
      if (storageToken) addCandidate(storagePhone, storageToken)
      if (storageToken && !storagePhone) {
        const phoneMatch = PHONE_NUMBER_PATTERN.exec(storageValue)
        if (phoneMatch) addCandidate(phoneMatch[0], storageToken)
      }
    }
    if (/token/i.test(storageKey)) {
      const phoneMatch = PHONE_NUMBER_PATTERN.exec(storageValue)
      if (phoneMatch && TOKEN_SHAPED_PATTERN.test(storageValue.trim())) addCandidate(phoneMatch[0], storageValue.trim())
    }
  }

  const cookieText = String(probeState.cookie || "")
  if (cookieText) {
    const cookiePairs = cookieText.split(";").map((cookieChunk) => cookieChunk.trim()).filter(Boolean)
    for (const cookiePair of cookiePairs) {
      const separatorIndex = cookiePair.indexOf("=")
      if (separatorIndex < 0) continue
      const cookieName = cookiePair.slice(0, separatorIndex)
      const cookieDecodedValue = decodeURIComponent(cookiePair.slice(separatorIndex + 1))
      if (!cookieDecodedValue) continue
      if (/token/i.test(cookieName) && TOKEN_SHAPED_PATTERN.test(cookieDecodedValue)) foundTokens.add(cookieDecodedValue)
      const phoneMatch = PHONE_NUMBER_PATTERN.exec(cookieDecodedValue)
      if (phoneMatch) foundPhoneNumbers.add(phoneMatch[0])
    }
  }

  for (const tokenText of foundTokens) {
    for (const phoneNumber of foundPhoneNumbers) addCandidate(phoneNumber, tokenText)
  }

  return candidates
}

const sleep = (milliseconds) => new Promise((resolveTimer) => setTimeout(resolveTimer, milliseconds))

function connect(url) {
  return new Promise((resolve, reject) => {
    const websocketClient = new WebSocket(url)
    let lastRequestId = 0
    const pendingCalls = new Map()
    websocketClient.addEventListener("message", (event) => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (message.id && pendingCalls.has(message.id)) {
        const { resolveCall, rejectCall } = pendingCalls.get(message.id)
        pendingCalls.delete(message.id)
        message.error
          ? rejectCall(new Error(message.error.message || JSON.stringify(message.error)))
          : resolveCall(message.result)
      }
    })
    websocketClient.addEventListener("open", () =>
      resolve({
        call: (method, params = {}) =>
          new Promise((resolveCall, rejectCall) => {
            const requestId = ++lastRequestId
            pendingCalls.set(requestId, { resolveCall, rejectCall })
            websocketClient.send(JSON.stringify({ id: requestId, method, params }))
            setTimeout(() => {
              if (pendingCalls.has(requestId)) {
                pendingCalls.delete(requestId)
                rejectCall(new Error(`CDP 超时：${method}`))
              }
            }, 20000)
          }),
        close: () => {
          try {
            websocketClient.close()
          } catch {}
        },
      }),
    )
    websocketClient.addEventListener("error", () => reject(new Error("CDP 连接失败")))
    setTimeout(() => reject(new Error("CDP 连接超时")), 15000)
  })
}

async function cdpVersion(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const versionResponse = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (versionResponse.ok) return versionResponse.json()
    } catch {}
    if (Date.now() > deadline) throw new Error("浏览器调试端口没起来（可能被安全软件拦了）")
    await sleep(250)
  }
}

async function pageTarget(port) {
  try {
    const targetListResponse = await fetch(`http://127.0.0.1:${port}/json/list`)
    const pageTargets = await targetListResponse.json()
    return (
      (pageTargets || []).find((pageTargetEntry) => pageTargetEntry.type === "page" && /139\.com/.test(pageTargetEntry.url || "")) ||
      (pageTargets || []).find((pageTargetEntry) => pageTargetEntry.type === "page")
    )
  } catch {
    return null
  }
}

export async function startLoginWindow({ url = LOGIN_PAGE, env = process.env } = {}) {
  const browserExecutable = findBrowser(env)
  if (!browserExecutable) throw new Error("没找到 Chrome/Edge：装一个，或用 MCLOUD_BROWSER_EXE 指定路径")

  const port = 9200 + Math.floor(Math.random() * 600)
  const profile = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), "yun139-login-"))
  let spawnFunction
  try {
    spawnFunction = await getSpawnFunction()
  } catch {
    throw new Error("当前运行环境不提供子进程能力，无法启动登录窗口。请检查系统设置后重试")
  }
  const browserProcess = spawnFunction(browserExecutable, launchArgs({ port, profile, url }), {
    stdio: "ignore",
    windowsHide: false,
  })
  let browserExited = false
  browserProcess.on("exit", () => {
    browserExited = true
  })

  const stopWindow = () => {
    try {
      if (process.platform === "win32" && browserProcess.pid) {
        spawnFunction("taskkill", ["/PID", String(browserProcess.pid), "/T", "/F"], { stdio: "ignore" })
      } else {
        browserProcess.kill("SIGKILL")
      }
    } catch {}
    setTimeout(() => {
      try {
        fileSystem.rmSync(profile, { recursive: true, force: true })
      } catch {}
    }, 1500)
  }

  const debuggerVersion = await cdpVersion(port).catch((startupError) => {
    stopWindow()
    throw startupError
  })
  const browserLevelClient = await connect(debuggerVersion.webSocketDebuggerUrl)

  return {
    port,
    profile,
    stop: stopWindow,
    async waitForLogin({ timeoutMs = 300_000, intervalMs = 1500, verify } = {}) {
      const deadline = Date.now() + timeoutMs
      let lastFailureReason = "还没读到登录态"
      let pageLevelClient = null
      try {
        for (;;) {
          if (browserExited) return { ok: false, reason: "登录窗口被关闭了，登录没完成" }
          if (Date.now() > deadline) return { ok: false, reason: `等了 ${Math.round(timeoutMs / 1000)} 秒还没登录成功` }

          if (!pageLevelClient) {
            const pageTargetInfo = await pageTarget(port)
            if (pageTargetInfo?.webSocketDebuggerUrl) {
              try {
                pageLevelClient = await connect(pageTargetInfo.webSocketDebuggerUrl)
                await pageLevelClient.call("Runtime.enable")
              } catch {
                pageLevelClient = null
              }
            }
          }

          let probePayload = ""
          if (pageLevelClient) {
            try {
              const evaluateResult = await pageLevelClient.call("Runtime.evaluate", {
                expression: READ_PAGE_AUTH_SCRIPT,
                returnByValue: true,
              })
              probePayload = evaluateResult?.result?.value || ""
            } catch {
              pageLevelClient.close()
              pageLevelClient = null
            }
          }

          const credentialCandidates = credentialCandidatesFromPageProbe(probePayload)

          if (credentialCandidates.length < 4) {
            try {
              const { cookies } = await browserLevelClient.call("Storage.getCookies", {})
              const yun139Cookies = (cookies || []).filter((cookieEntry) => String(cookieEntry.domain || "").includes("139.com"))
              const joinedCookieHeader = yun139Cookies.map((cookieEntry) => `${cookieEntry.name}=${cookieEntry.value}`).join("; ")
              for (const probeCandidate of credentialCandidatesFromPageProbe({ cookie: joinedCookieHeader })) {
                if (!credentialCandidates.some((existingCandidate) => existingCandidate.key === probeCandidate.key)) {
                  credentialCandidates.push(probeCandidate)
                }
              }
            } catch {}
          }

          for (const candidateEntry of credentialCandidates.slice(0, 8)) {
            if (typeof verify !== "function") {
              return { ok: true, authorization: candidateEntry.authorization, account: candidateEntry.phone, token: candidateEntry.token }
            }
            const verificationResult = await verify(candidateEntry.authorization).catch((verifyError) => ({
              ok: false,
              reason: String(verifyError?.message || verifyError),
            }))
            if (verificationResult?.ok) {
              return {
                ok: true,
                authorization: candidateEntry.authorization,
                account: candidateEntry.phone,
                token: candidateEntry.token,
                userId: verificationResult.userId,
              }
            }
            lastFailureReason = verificationResult?.reason || "令牌没通过校验"
          }
          await sleep(intervalMs)
        }
      } finally {
        pageLevelClient?.close()
        browserLevelClient.close()
      }
    },
  }
}
