import { execFileSync } from "node:child_process"
import fileSystem from "node:fs"
import operatingSystem from "node:os"
import path from "node:path"
import { findChromiumBrowser, prepareBrowserPage } from "./browser-runtime.mjs"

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
      accountPhone: authState.accountPhone || authState.phone || authState.mobile || "",
      account: authState.account || authState.userAccount || "",
      userDomainId: authState.userDomainId || ""
    }
  } catch (readError) {}
  for (const storageName of ["localStorage", "sessionStorage"]) {
    try {
      const storage = window[storageName]
      for (let storageIndex = 0; storageIndex < storage.length; storageIndex++) {
        const storageKeyName = storage.key(storageIndex)
        const storageValue = storage.getItem(storageKeyName) || ""
        if (storageValue && storageValue.length < 8000) collectedState.ls.push([storageKeyName, storageValue])
      }
    } catch (readError) {}
  }
  try { collectedState.cookie = document.cookie || "" } catch (readError) {}
  return JSON.stringify(collectedState)
})()`

const DESKTOP_SESSION_NAMES = [
  "xfce4-session",
  "gnome-session",
  "gnome-session-binary",
  "plasmashell",
  "mate-session",
  "lxqt-session",
  "cinnamon-session",
]

const GRAPHICAL_VARIABLE_NAMES = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]

const WINDOWS_BROWSER_EXECUTABLES = [
  "chrome.exe",
  "360ChromeX.exe",
  "360chrome.exe",
  "360se.exe",
  "QQBrowser.exe",
  "Brave.exe",
  "vivaldi.exe",
  "opera.exe",
  "SogouExplorer.exe",
  "2345Explorer.exe",
  "liebao.exe",
  "Maxthon.exe",
  "UCBrowser.exe",
  "Quark.exe",
  "msedge.exe",
  "browser.exe",
  "whale.exe",
  "Arc.exe",
]

const LINUX_BROWSER_PATHS = [
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-beta",
  "/usr/bin/google-chrome-unstable",
  "/opt/google/chrome/chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/usr/bin/microsoft-edge-stable",
  "/usr/bin/microsoft-edge",
  "/usr/bin/microsoft-edge-beta",
  "/usr/bin/microsoft-edge-dev",
  "/usr/bin/brave-browser",
  "/usr/bin/brave-browser-stable",
  "/usr/bin/brave",
  "/usr/bin/vivaldi",
  "/usr/bin/vivaldi-stable",
  "/usr/bin/opera",
  "/usr/bin/yandex-browser",
  "/usr/bin/yandex-browser-stable",
  "/var/lib/flatpak/exports/bin/com.google.Chrome",
  "/var/lib/flatpak/exports/bin/com.microsoft.Edge",
  "/var/lib/flatpak/exports/bin/org.chromium.Chromium",
  "/var/lib/flatpak/exports/bin/com.brave.Browser",
  "/var/lib/flatpak/exports/bin/com.vivaldi.Vivaldi",
  "/var/lib/flatpak/exports/bin/com.opera.Opera",
  "/var/lib/flatpak/exports/bin/ru.yandex.Browser",
]

const DARWIN_BROWSER_BUNDLES = [
  ["Google Chrome", "Google Chrome"],
  ["Google Chrome Canary", "Google Chrome Canary"],
  ["Chromium", "Chromium"],
  ["Microsoft Edge", "Microsoft Edge"],
  ["Brave Browser", "Brave Browser"],
  ["Vivaldi", "Vivaldi"],
  ["Opera", "Opera"],
  ["Yandex", "Yandex"],
  ["Whale", "Whale"],
  ["Arc", "Arc"],
]

const LINUX_FLATPAK_APPLICATIONS = [
  "com.google.Chrome",
  "com.microsoft.Edge",
  "org.chromium.Chromium",
  "com.brave.Browser",
  "com.vivaldi.Vivaldi",
  "com.opera.Opera",
  "ru.yandex.Browser",
]

const UNIX_PATH_BROWSER_NAMES = [
  "google-chrome",
  "google-chrome-stable",
  "google-chrome-beta",
  "google-chrome-unstable",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
  "microsoft-edge-stable",
  "microsoft-edge-beta",
  "microsoft-edge-dev",
  "brave-browser",
  "brave-browser-stable",
  "brave",
  "vivaldi",
  "vivaldi-stable",
  "opera",
  "yandex-browser",
  "yandex-browser-stable",
  "chrome",
  "msedge",
]

let windowsRegistryCache = null

function windowsRegistryBrowserPaths() {
  if (windowsRegistryCache) return windowsRegistryCache
  const registryBrowsers = new Map()
  if (process.platform === "win32") {
    const registryTails = [
      "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
      "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths",
    ]
    for (const registryRoot of ["HKCU", "HKLM"]) {
      for (const registryTail of registryTails) {
        let registryOutput = ""
        try {
          registryOutput = execFileSync("reg", ["query", `${registryRoot}\\${registryTail}`, "/s"], {
            encoding: "utf8",
            timeout: 15_000,
            stdio: ["ignore", "pipe", "ignore"],
          })
        } catch {
          continue
        }
        let currentExecutable = ""
        for (const registryLine of registryOutput.split(/\r?\n/)) {
          const trimmedLine = registryLine.trim()
          if (/^HKEY_/i.test(trimmedLine)) {
            const appPathMarker = trimmedLine.toLowerCase().lastIndexOf("app paths\\")
            currentExecutable = appPathMarker >= 0 ? trimmedLine.slice(appPathMarker + "app paths\\".length).trim() : ""
            continue
          }
          if (!currentExecutable || !/\bREG_SZ\b/i.test(registryLine)) continue
          const executablePath = (registryLine.split(/\bREG_SZ\b/i)[1]?.trim() || "").replace(/^"|"$/g, "")
          const executableKey = currentExecutable.toLowerCase()
          if (executablePath && /\.exe$/i.test(executablePath) && fileSystem.existsSync(executablePath) && !registryBrowsers.has(executableKey)) {
            registryBrowsers.set(executableKey, executablePath)
          }
        }
      }
    }
  }
  windowsRegistryCache = registryBrowsers
  return registryBrowsers
}

export function windowsRegistryBrowserPath(executableName) {
  return windowsRegistryBrowserPaths().get(String(executableName || "").toLowerCase()) || ""
}

function darwinBrowserPaths(homeDirectory) {
  return DARWIN_BROWSER_BUNDLES.flatMap(([bundleName, executableName]) => [
    `/Applications/${bundleName}.app/Contents/MacOS/${executableName}`,
    path.join(homeDirectory, "Applications", `${bundleName}.app`, "Contents", "MacOS", executableName),
  ])
}

function linuxFlatpakUserPaths(homeDirectory) {
  return LINUX_FLATPAK_APPLICATIONS.map((applicationId) =>
    path.join(homeDirectory, ".local", "share", "flatpak", "exports", "bin", applicationId),
  )
}

function windowsBrowserEntries(env, homeDirectory) {
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files"
  const programFilesX86 = env["ProgramFiles(x86)"] || env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)"
  const localAppData = env.LOCALAPPDATA || path.join(homeDirectory, "AppData", "Local")
  const roamingAppData = env.APPDATA || path.join(homeDirectory, "AppData", "Roaming")
  return [
    ["Chrome", path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe")],
    ["Chrome", path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe")],
    ["Chrome", path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")],
    ["Chrome Canary", path.join(localAppData, "Google", "Chrome SxS", "Application", "chrome.exe")],
    ["Chromium", path.join(localAppData, "Chromium", "Application", "chrome.exe")],
    ["Chromium", path.join(programFiles, "Chromium", "Application", "chrome.exe")],
    ["Chromium", path.join(programFilesX86, "Chromium", "Application", "chrome.exe")],
    ["360极速浏览器X", path.join(localAppData, "360ChromeX", "Chrome", "Application", "360ChromeX.exe")],
    ["360浏览器", path.join(localAppData, "360Chrome", "Chrome", "Application", "360chrome.exe")],
    ["360浏览器", path.join(programFiles, "360Chrome", "Chrome", "Application", "360chrome.exe")],
    ["360安全浏览器", path.join(roamingAppData, "secoresdk", "360se6", "Application", "360se.exe")],
    ["360安全浏览器", path.join(localAppData, "360se", "Application", "360se.exe")],
    ["QQ浏览器", path.join(localAppData, "Tencent", "QQBrowser", "Application", "QQBrowser.exe")],
    ["QQ浏览器", path.join(programFiles, "Tencent", "QQBrowser", "QQBrowser.exe")],
    ["Brave", path.join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")],
    ["Brave", path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")],
    ["Vivaldi", path.join(localAppData, "Vivaldi", "Application", "vivaldi.exe")],
    ["Opera", path.join(localAppData, "Programs", "Opera", "opera.exe")],
    ["Opera", path.join(roamingAppData, "Opera Software", "Opera Stable", "opera.exe")],
    ["搜狗浏览器", path.join(localAppData, "SogouExplorer", "SogouExplorer.exe")],
    ["2345浏览器", path.join(localAppData, "2345Explorer", "2345Explorer.exe")],
    ["猎豹浏览器", path.join(localAppData, "liebao", "liebao.exe")],
    ["Maxthon", path.join(roamingAppData, "Maxthon3", "Bin", "Maxthon.exe")],
    ["UC浏览器", path.join(localAppData, "UCBrowser", "Application", "UCBrowser.exe")],
    ["夸克浏览器", path.join(localAppData, "Quark", "Quark.exe")],
    ["Edge", path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe")],
    ["Edge", path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe")],
    ["Edge", path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe")],
    ["Yandex", path.join(localAppData, "Yandex", "YandexBrowser", "Application", "browser.exe")],
    ["Whale", path.join(localAppData, "Naver", "Naver Whale", "Application", "whale.exe")],
    ["Arc", path.join(localAppData, "Arc", "Arc.exe")],
  ]
}

function dedupeBrowserCandidates(candidateList) {
  const seenPaths = new Set()
  return candidateList.filter((candidateEntry) => {
    const candidateKey = candidateEntry.path.toLowerCase()
    if (seenPaths.has(candidateKey)) return false
    seenPaths.add(candidateKey)
    return true
  })
}

export function isUsableBrowserPath(candidatePath) {
  try {
    if (!fileSystem.statSync(candidatePath).isFile()) return false
    fileSystem.accessSync(candidatePath, fileSystem.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function browserCandidates({
  platform = process.platform,
  env = process.env,
  homeDirectory = operatingSystem.homedir(),
  lookup = windowsRegistryBrowserPath,
} = {}) {
  const candidateList = []
  const addCandidate = (name, candidatePath) => {
    if (candidatePath) candidateList.push({ name, path: candidatePath })
  }
  if (platform === "win32") {
    for (const browserExecutable of WINDOWS_BROWSER_EXECUTABLES) {
      const registryPath = lookup(browserExecutable)
      addCandidate(browserExecutable.replace(/\.exe$/i, ""), registryPath)
    }
    for (const [browserName, browserPath] of windowsBrowserEntries(env, homeDirectory)) {
      addCandidate(browserName, browserPath)
    }
    const pathValue = env.Path || env.PATH || ""
    for (const pathDirectory of pathValue.split(";")) {
      if (!pathDirectory) continue
      for (const browserExecutable of WINDOWS_BROWSER_EXECUTABLES) {
        addCandidate(browserExecutable.replace(/\.exe$/i, ""), path.join(pathDirectory, browserExecutable))
      }
    }
    return dedupeBrowserCandidates(candidateList)
  }
  const listedPaths = platform === "darwin" ? darwinBrowserPaths(homeDirectory) : [...LINUX_BROWSER_PATHS, ...linuxFlatpakUserPaths(homeDirectory)]
  for (const listedPath of listedPaths) addCandidate(path.basename(listedPath), listedPath)
  for (const pathDirectory of (env.PATH || "").split(":")) {
    if (!pathDirectory) continue
    for (const browserName of UNIX_PATH_BROWSER_NAMES) addCandidate(browserName, path.join(pathDirectory, browserName))
  }
  return dedupeBrowserCandidates(candidateList)
}

export function browserCandidatePaths({ platformName, env, homeDirectory, lookup }) {
  return browserCandidates({ platform: platformName, env, homeDirectory, lookup }).map((candidateEntry) => candidateEntry.path)
}

export function findBrowser(env = process.env, options = {}) {
  const fileExists = options.fileExists || isUsableBrowserPath
  const platformName = options.platform || process.platform
  const homeDirectory = options.homeDirectory || operatingSystem.homedir()
  const configuredBrowserPath = String(env.MCLOUD_BROWSER_EXE || "").trim()
  if (configuredBrowserPath) return fileExists(configuredBrowserPath) ? configuredBrowserPath : ""
  if (env === process.env && !options.platform && !options.fileExists) {
    const unified = findChromiumBrowser({ platform: platformName, env, homeDirectory, overridePath: configuredBrowserPath })
    if (unified) return unified
  }
  const candidateEntry = browserCandidates({
    platform: platformName,
    env,
    homeDirectory,
    lookup: options.lookup,
  }).find((candidateBrowser) => fileExists(candidateBrowser.path))
  return candidateEntry?.path || ""
}

export function environmentRecordFromBlock(environmentBlock) {
  const record = {}
  const blockText = Buffer.isBuffer(environmentBlock) ? environmentBlock.toString("utf8") : String(environmentBlock || "")
  for (const environmentLine of blockText.split("\0")) {
    const separatorIndex = environmentLine.indexOf("=")
    if (separatorIndex <= 0) continue
    const variableName = environmentLine.slice(0, separatorIndex)
    if (!GRAPHICAL_VARIABLE_NAMES.includes(variableName)) continue
    record[variableName] = environmentLine.slice(separatorIndex + 1)
  }
  return record
}

export function pickDesktopSession(sessionRecords) {
  const namedSession = sessionRecords.find(
    (sessionRecord) => sessionRecord.isDesktopSession && (sessionRecord.DISPLAY || sessionRecord.WAYLAND_DISPLAY),
  )
  if (namedSession) return namedSession
  return sessionRecords.find((sessionRecord) => sessionRecord.DISPLAY || sessionRecord.WAYLAND_DISPLAY) || null
}

export function launchEnvironment(baseEnvironment, sessionRecord) {
  const nextEnvironment = { ...baseEnvironment }
  if (nextEnvironment.DISPLAY || nextEnvironment.WAYLAND_DISPLAY || !sessionRecord) return nextEnvironment
  for (const variableName of GRAPHICAL_VARIABLE_NAMES) {
    if (sessionRecord[variableName]) nextEnvironment[variableName] = sessionRecord[variableName]
  }
  return nextEnvironment
}

function readDesktopSessionEnvironment() {
  if (process.platform !== "linux" || typeof process.getuid !== "function") return null
  const ownUserId = String(process.getuid())
  let processEntries
  try {
    processEntries = fileSystem.readdirSync("/proc")
  } catch {
    return null
  }
  const sessionRecords = []
  for (const processEntry of processEntries) {
    if (!/^\d+$/.test(processEntry)) continue
    const processDirectory = path.join("/proc", processEntry)
    let statusText = ""
    try {
      statusText = fileSystem.readFileSync(path.join(processDirectory, "status"), "utf8")
    } catch {
      continue
    }
    const userIdLine = statusText.split("\n").find((statusLine) => statusLine.startsWith("Uid:"))
    if (!userIdLine || userIdLine.trim().split(/\s+/)[1] !== ownUserId) continue
    let commandText = ""
    try {
      commandText = fileSystem.readFileSync(path.join(processDirectory, "cmdline"), "utf8")
    } catch {
      commandText = ""
    }
    let environmentBlock
    try {
      environmentBlock = fileSystem.readFileSync(path.join(processDirectory, "environ"))
    } catch {
      continue
    }
    const sessionRecord = environmentRecordFromBlock(environmentBlock)
    sessionRecord.isDesktopSession = DESKTOP_SESSION_NAMES.some((sessionName) => commandText.includes(sessionName))
    if (sessionRecord.DISPLAY || sessionRecord.WAYLAND_DISPLAY) sessionRecords.push(sessionRecord)
  }
  const pickedSession = pickDesktopSession(sessionRecords)
  if (!pickedSession) return null
  if (!pickedSession.XAUTHORITY) {
    const defaultAuthority = path.join(operatingSystem.homedir(), ".Xauthority")
    if (fileSystem.existsSync(defaultAuthority)) pickedSession.XAUTHORITY = defaultAuthority
  }
  return pickedSession
}

export function launchArgs({ port, profile, url = LOGIN_PAGE }) {
  return [
    `--remote-debugging-port=${port}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${profile}`,
    "--exclude-switches=enable-automation",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    "--new-window",
    url,
  ]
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
    const authPhoneValue =
      authState.accountPhone || authState.account || authState.phone || authState.mobile || authState.userAccount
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

async function readDevToolsEndpoint(profile, browserProcess) {
  const activePortPath = path.join(profile, "DevToolsActivePort")
  const deadline = Date.now() + 20000
  let launcherExitedAt = 0
  for (;;) {
    try {
      const [portLine = "", websocketPathLine = ""] = fileSystem.readFileSync(activePortPath, "utf8").split(/\r?\n/)
      const debugPort = Number(portLine)
      const websocketPath = websocketPathLine.trim()
      if (Number.isInteger(debugPort) && debugPort > 0 && websocketPath) return { debugPort, websocketPath }
    } catch {}
    if (browserProcess.exitCode !== null) {
      if (!launcherExitedAt) launcherExitedAt = Date.now()
      if (Date.now() - launcherExitedAt > 1500) throw new Error("浏览器调试端口没起来：浏览器进程已退出")
    }
    if (Date.now() > deadline) throw new Error("浏览器调试端口没起来（可能被安全软件拦了）")
    await sleep(250)
  }
}

async function pageTargets(port) {
  try {
    const targetListResponse = await fetch(`http://127.0.0.1:${port}/json/list`)
    const targetList = await targetListResponse.json()
    const pages = (targetList || []).filter(
      (targetEntry) => targetEntry.type === "page" && targetEntry.webSocketDebuggerUrl,
    )
    return [
      ...pages.filter((targetEntry) => /139\.com/.test(targetEntry.url || "")),
      ...pages.filter((targetEntry) => !/139\.com/.test(targetEntry.url || "")),
    ]
  } catch {
    return []
  }
}

async function pageCredentialCandidates(port) {
  const candidates = []
  for (const targetEntry of await pageTargets(port)) {
    let pageLevelClient
    try {
      pageLevelClient = await connect(targetEntry.webSocketDebuggerUrl)
      await pageLevelClient.call("Runtime.enable")
      const evaluateResult = await pageLevelClient.call("Runtime.evaluate", {
        expression: READ_PAGE_AUTH_SCRIPT,
        returnByValue: true,
      })
      for (const candidateEntry of credentialCandidatesFromPageProbe(evaluateResult?.result?.value || "")) {
        if (!candidates.some((existingCandidate) => existingCandidate.key === candidateEntry.key)) {
          candidates.push(candidateEntry)
        }
      }
    } catch {
    } finally {
      pageLevelClient?.close()
    }
  }
  return candidates
}

export async function startLoginWindow({ url = LOGIN_PAGE, env = process.env, spawnBrowser } = {}) {
  const browserExecutable = findBrowser(env)
  if (!browserExecutable) throw new Error("没找到 Chrome/Edge：装一个，或用 MCLOUD_BROWSER_EXE 指定路径")

  const profile = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), "yun139-login-"))
  let spawnFunction
  try {
    spawnFunction = spawnBrowser || (await getSpawnFunction())
  } catch {
    fileSystem.rmSync(profile, { recursive: true, force: true })
    throw new Error("当前运行环境不提供子进程能力，无法启动登录窗口。请检查系统设置后重试")
  }
  let browserProcess
  try {
    browserProcess = spawnFunction(browserExecutable, launchArgs({ port: 0, profile, url }), {
      stdio: "ignore",
      windowsHide: false,
      env: launchEnvironment(env, readDesktopSessionEnvironment()),
    })
  } catch (spawnError) {
    fileSystem.rmSync(profile, { recursive: true, force: true })
    throw spawnError
  }
  let debugPort
  let browserLevelClient
  let stealthPage
  const stopWindow = () => {
    try { stealthPage?.close() } catch {}
    try { browserLevelClient?.close() } catch {}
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

  try {
    const debuggerEndpoint = await readDevToolsEndpoint(profile, browserProcess)
    debugPort = debuggerEndpoint.debugPort
    browserLevelClient = await connect(`ws://127.0.0.1:${debugPort}${debuggerEndpoint.websocketPath}`)
    stealthPage = await prepareBrowserPage({ port: debugPort, url })
  } catch (startupError) {
    stopWindow()
    throw startupError
  }

  let closedConnectionCount = 0
  const debugPortAlive = async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`)
      return response.ok
    } catch {
      return false
    }
  }

  return {
    port: debugPort,
    profile,
    stop: stopWindow,
    async waitForLogin({ timeoutMs = 300_000, intervalMs = 1500, verify } = {}) {
      const deadline = Date.now() + timeoutMs
      let lastFailureReason = "还没读到登录态"
      try {
        for (;;) {
          if (!(await debugPortAlive())) {
            closedConnectionCount += 1
            if (closedConnectionCount >= 2) return { ok: false, reason: "登录窗口被关闭了，登录没完成" }
          } else {
            closedConnectionCount = 0
          }
          if (Date.now() > deadline) return { ok: false, reason: `等了 ${Math.round(timeoutMs / 1000)} 秒还没登录成功` }

          const credentialCandidates = await pageCredentialCandidates(debugPort)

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
        browserLevelClient.close()
      }
    },
  }
}
