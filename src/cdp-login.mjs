// src/cdp-login.mjs —— 浏览器登录（受控窗口 + CDP）
//
// 为什么不直接读浏览器的存储文件：
//   · 云盘网页把令牌写进 **cookie**（app.js: `setToken → document.cookie`），不是 localStorage；
//   · Chrome 运行期间 cookie 库被独占，且值用系统密钥加密（DPAPI/App-Bound），插件解不开。
//
// 所以换个更干净的做法：我们自己开一个**独立的 Chrome 窗口**（临时 profile + 调试端口），
// 用户在里头正常登录（扫码最快），我们通过 CDP 直接问页面要状态：
//
//   页面里就有 window.MCloudVM.$store.state.auth = { token, authToken, accountPhone, … }
//
// 这是云盘网页自己维护的登录态，比扒 cookie 精确，也不需要解密任何东西。
// 拿到 token + 手机号 → 拼 Basic → 问一次 getUser 校验 → 关窗口、删临时 profile。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// child_process 用**动态** import：宿主运行时万一不提供它，也不能让整个插件加载失败，
// 只让「浏览器登录」这条降级（见 startLoginWindow 的抛错与 index.mjs 的兜底）。
let spawnRef = null
async function getSpawn() {
  if (spawnRef) return spawnRef
  const mod = await import("node:child_process")
  spawnRef = mod.spawn
  return spawnRef
}

export const LOGIN_PAGE = "https://yun.139.com/w/#/"

/**
 * 在页面里尽量把登录态捞全（一次 evaluate 拿三路，谁有用算谁的）：
 *   ① Vuex：`MCloudVM.$store.state.auth`（网页自己维护的，最准）
 *   ② localStorage 里任何带 token / 手机号的键
 *   ③ `document.cookie`（云盘的 token/auth_token 是非 HttpOnly，能读）
 */
const READ_AUTH_JS = `(() => {
  const out = { auth: null, ls: [], cookie: "" }
  try {
    const a = window.MCloudVM && window.MCloudVM.$store && window.MCloudVM.$store.state && window.MCloudVM.$store.state.auth
    if (a) out.auth = {
      token: a.token || "", authToken: a.authToken || "",
      accountPhone: a.accountPhone || "", account: a.account || "",
      userDomainId: a.userDomainId || ""
    }
  } catch (e) {}
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      const v = localStorage.getItem(k) || ""
      if (v && v.length < 8000) out.ls.push([k, v])
    }
  } catch (e) {}
  try { out.cookie = document.cookie || "" } catch (e) {}
  return JSON.stringify(out)
})()`

/** 候选浏览器（顺序即优先级） */
const BROWSERS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  path.join(os.homedir(), "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"),
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
]

export function findBrowser(env = process.env) {
  const custom = env.MCLOUD_BROWSER_EXE
  // 显式指定了就**只**用这个：指定了却悄悄换一个浏览器，用户会以为按钮失灵
  if (custom) return fs.existsSync(custom) ? custom : ""
  return BROWSERS.find((p) => fs.existsSync(p)) || ""
}

/** 启动参数（导出以便测试） */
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

/** 从页面状态 JSON 里取凭据原料 */
export function credentialFromState(state) {
  let s = state
  if (typeof s === "string") {
    try {
      s = JSON.parse(s)
    } catch {
      return null
    }
  }
  if (!s || typeof s !== "object") return null
  const token = String(s.token || s.authToken || "").trim()
  const phone = String(s.accountPhone || s.account || "").replace(/[\s-]/g, "")
  if (token.length < 16) return null
  if (!/^1[3-9]\d{9}$/.test(phone)) return null
  return { token, phone, authorization: `Basic ${Buffer.from(`mobile:${phone}:${token}`, "utf8").toString("base64")}` }
}

const PHONE_RE = /1[3-9]\d{9}/
const TOKENISH_RE = /^[A-Za-z0-9+/=_.:-]{16,400}$/

function basicOf(phone, token) {
  return `Basic ${Buffer.from(`mobile:${phone}:${token}`, "utf8").toString("base64")}`
}

/**
 * 一次页面探测 → 所有可能的 (token, 手机号) 组合。
 *
 * 不预设「哪个键一定对」：网页版本会换实现，所以三路（Vuex / localStorage / cookie）都收，
 * 由 getUser 校验来裁决，认错没有副作用。
 */
export function candidatesFromProbe(raw) {
  let p = raw
  if (typeof p === "string") {
    try {
      p = JSON.parse(p)
    } catch {
      return []
    }
  }
  if (!p || typeof p !== "object") return []

  const tokens = new Set()
  const phones = new Set()
  const out = []
  const add = (phone, token) => {
    const t = String(token || "").trim()
    const ph = String(phone || "").replace(/[\s-]/g, "")
    if (!t || t.length < 16 || !/^1[3-9]\d{9}$/.test(ph)) return
    const key = `${ph}|${t}`
    if (out.some((x) => x.key === key)) return
    out.push({ key, phone: ph, token: t, authorization: basicOf(ph, t) })
  }

  // ① Vuex
  const a = p.auth
  if (a && typeof a === "object") {
    const t = a.token || a.authToken
    const ph = a.accountPhone || a.account
    if (t) tokens.add(String(t))
    if (ph && PHONE_RE.test(String(ph))) phones.add(PHONE_RE.exec(String(ph))[0])
    add(ph, t)
  }

  // ② localStorage：任何 JSON 或文本里同时像 token 与手机号的
  for (const [k, v] of Array.isArray(p.ls) ? p.ls : []) {
    if (typeof v !== "string") continue
    let obj = null
    if (v.startsWith("{")) {
      try {
        obj = JSON.parse(v)
      } catch {
        obj = null
      }
    }
    if (obj && typeof obj === "object") {
      const t = obj.token || obj.authToken
      const ph = obj.accountPhone || obj.account || obj.phone || obj.userAccount
      if (t) add(ph, t)
      if (t && !ph) {
        const m = PHONE_RE.exec(v)
        if (m) add(m[0], t)
      }
    }
    if (/token/i.test(k)) {
      const m = PHONE_RE.exec(v)
      if (m && TOKENISH_RE.test(v.trim())) add(m[0], v.trim())
    }
  }

  // ③ document.cookie
  const cookie = String(p.cookie || "")
  if (cookie) {
    const pairs = cookie.split(";").map((s) => s.trim()).filter(Boolean)
    for (const c of pairs) {
      const at = c.indexOf("=")
      if (at < 0) continue
      const name = c.slice(0, at)
      const val = decodeURIComponent(c.slice(at + 1))
      if (!val) continue
      if (/token/i.test(name) && TOKENISH_RE.test(val)) tokens.add(val)
      const m = PHONE_RE.exec(val)
      if (m) phones.add(m[0])
    }
  }

  // 交叉组合（token × 手机号），手机号少的时候很划算
  for (const t of tokens) for (const ph of phones) add(ph, t)

  return out
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 极简 CDP 客户端（Node 自带 WebSocket） */
function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let id = 0
    const pending = new Map()
    ws.addEventListener("message", (ev) => {
      let m
      try {
        m = JSON.parse(ev.data)
      } catch {
        return
      }
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id)
        pending.delete(m.id)
        m.error ? rej(new Error(m.error.message || JSON.stringify(m.error))) : res(m.result)
      }
    })
    ws.addEventListener("open", () =>
      resolve({
        call: (method, params = {}) =>
          new Promise((res, rej) => {
            const mid = ++id
            pending.set(mid, { res, rej })
            ws.send(JSON.stringify({ id: mid, method, params }))
            setTimeout(() => {
              if (pending.has(mid)) {
                pending.delete(mid)
                rej(new Error(`CDP 超时：${method}`))
              }
            }, 20000)
          }),
        close: () => {
          try {
            ws.close()
          } catch {}
        },
      }),
    )
    ws.addEventListener("error", () => reject(new Error("CDP 连接失败")))
    setTimeout(() => reject(new Error("CDP 连接超时")), 15000)
  })
}

async function cdpVersion(port, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (r.ok) return r.json()
    } catch {
      /* 还没起来 */
    }
    if (Date.now() > until) throw new Error("浏览器调试端口没起来（可能被安全软件拦了）")
    await sleep(250)
  }
}

async function pageTarget(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`)
    const list = await r.json()
    return (list || []).find((t) => t.type === "page" && /139\.com/.test(t.url || "")) || (list || []).find((t) => t.type === "page")
  } catch {
    return null
  }
}

/**
 * 开一个受控登录窗口。
 * @returns {Promise<{waitForLogin:(opts?:{timeoutMs?:number,verify?:Function,intervalMs?:number})=>Promise<
 *   {ok:true, authorization:string, account:string, token:string} | {ok:false, reason:string}>,
 *   stop:()=>void, port:number, profile:string}>}
 */
export async function startLoginWindow({ url = LOGIN_PAGE, env = process.env } = {}) {
  const exe = findBrowser(env)
  if (!exe) throw new Error("没找到 Chrome/Edge：装一个，或用 MCLOUD_BROWSER_EXE 指定路径")

  const port = 9200 + Math.floor(Math.random() * 600)
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "yun139-login-"))
  let spawn
  try {
    spawn = await getSpawn()
  } catch {
    throw new Error("当前运行环境不提供子进程能力，无法启动登录窗口：请改用「粘贴令牌」")
  }
  const child = spawn(exe, launchArgs({ port, profile, url }), { stdio: "ignore", windowsHide: false })
  let exited = false
  child.on("exit", () => {
    exited = true
  })

  const stop = () => {
    try {
      if (process.platform === "win32" && child.pid) {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" })
      } else {
        child.kill("SIGKILL")
      }
    } catch {
      /* 已经没了 */
    }
    setTimeout(() => {
      try {
        fs.rmSync(profile, { recursive: true, force: true })
      } catch {
        /* profile 还占着，下次再说 */
      }
    }, 1500)
  }

  // 等端口 → 连上浏览器级 ws（拿 cookie 备用）与页面级 ws（读 Vuex）
  const version = await cdpVersion(port).catch((e) => {
    stop()
    throw e
  })
  const browserWs = await connect(version.webSocketDebuggerUrl)

  return {
    port,
    profile,
    stop,
    async waitForLogin({ timeoutMs = 300_000, intervalMs = 1500, verify } = {}) {
      const until = Date.now() + timeoutMs
      let lastErr = "还没读到登录态"
      let pageWs = null
      try {
        for (;;) {
          if (exited) return { ok: false, reason: "登录窗口被关闭了，登录没完成" }
          if (Date.now() > until) return { ok: false, reason: `等了 ${Math.round(timeoutMs / 1000)} 秒还没登录成功` }

          // 页面级连接（窗口刚开时可能还没有 target，边等边连）
          if (!pageWs) {
            const t = await pageTarget(port)
            if (t?.webSocketDebuggerUrl) {
              try {
                pageWs = await connect(t.webSocketDebuggerUrl)
                await pageWs.call("Runtime.enable")
              } catch {
                pageWs = null
              }
            }
          }

          let state = ""
          if (pageWs) {
            try {
              const r = await pageWs.call("Runtime.evaluate", { expression: READ_AUTH_JS, returnByValue: true })
              state = r?.result?.value || ""
            } catch {
              pageWs.close()
              pageWs = null
            }
          }

          let candidates = candidatesFromProbe(state)

          // 浏览器级 cookie 再补一次（含 HttpOnly 的，页面 document.cookie 读不到）
          if (candidates.length < 4) {
            try {
              const { cookies } = await browserWs.call("Storage.getCookies", {})
              const yun = (cookies || []).filter((c) => String(c.domain || "").includes("139.com"))
              const joined = yun.map((c) => `${c.name}=${c.value}`).join("; ")
              for (const c of candidatesFromProbe({ cookie: joined })) {
                if (!candidates.some((x) => x.key === c.key)) candidates.push(c)
              }
            } catch {
              /* cookie 读不到不算致命 */
            }
          }

          for (const cand of candidates.slice(0, 8)) {
            if (typeof verify !== "function") {
              return { ok: true, authorization: cand.authorization, account: cand.phone, token: cand.token }
            }
            const v = await verify(cand.authorization).catch((e) => ({ ok: false, reason: String(e?.message || e) }))
            if (v?.ok) {
              return { ok: true, authorization: cand.authorization, account: cand.phone, token: cand.token, userId: v.userId }
            }
            lastErr = v?.reason || "令牌没通过校验"
            // 登录态可能是旧的：继续等用户重新登录
          }
          await sleep(intervalMs)
        }
      } finally {
        pageWs?.close()
        browserWs.close()
      }
    },
  }
}
