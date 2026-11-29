// src/credential.mjs —— 用户粘进来的是什么，我们得都能认
//
// 上游要的是 `Authorization: Basic base64(前缀:手机号:令牌)`。用户在浏览器/抓包里看到的
// 可能是整条 Basic、可能只有 base64 本体、可能是 `mobile:138…:令牌` 这样的明文三段，
// 也可能连着 `curl` 命令一起粘过来。这里全部收敛成一条，认不出就明确说缺什么。

const BASIC_RE = /Basic\s+([A-Za-z0-9+/=]{16,})/i

/** 前缀实测 `mobile` 与 `pc` 都可用 */
const PREFIX_OK = new Set(["mobile", "pc"])

function b64encode(str) {
  // Node 与浏览器都有 Buffer；插件跑在 Node 上
  return Buffer.from(str, "utf8").toString("base64")
}

function b64decode(str) {
  try {
    return Buffer.from(str, "base64").toString("utf8")
  } catch {
    return ""
  }
}

/** 令牌里可能藏着 13 位毫秒时间戳（到期时间），有就取出来做提示 */
function expiresFrom(token) {
  for (const seg of String(token).split(/[|,;]/)) {
    if (/^\d{13}$/.test(seg.trim())) {
      const ms = Number(seg.trim())
      if (ms > Date.UTC(2015, 0, 1) && ms < Date.UTC(2100, 0, 1)) return new Date(ms).toISOString()
    }
  }
  return null
}

/** `Basic xxx` → {prefix, account, token, expiresAt}；不是三段式就 null */
export function parseBasic(value) {
  const m = BASIC_RE.exec(String(value || ""))
  if (!m) return null
  const decoded = b64decode(m[1])
  const parts = decoded.split(":")
  if (parts.length < 3) return null
  const [prefix, account, ...rest] = parts
  if (!account || !rest.length) return null
  const token = rest.join(":")
  return {
    prefix: (prefix || "mobile").toLowerCase(),
    account,
    token,
    authorization: `Basic ${m[1]}`,
    expiresAt: expiresFrom(token),
  }
}

/**
 * 把用户粘的东西归一成一条可用的 Basic。
 * @returns {{ok:true, credential:{authorization:string, prefix:string, account:string, token:string, expiresAt:string|null}}
 *          | {ok:false, message:string}}
 */
export function normalizeCredential(raw) {
  const text = String(raw || "").trim()
  if (!text) return { ok: false, message: "还没有令牌：把云盘登录响应里的 Basic 令牌粘进来" }

  // ① 整条 Basic（可能夹在一大段抓包文本里）
  const direct = parseBasic(text)
  if (direct) return done(direct)

  // ② 裸 base64：自己拼一段 Basic 再试
  const tokenish = text.match(/[A-Za-z0-9+/=]{24,}/)
  if (tokenish && !text.includes(":")) {
    const asBasic = parseBasic(`Basic ${tokenish[0]}`)
    if (asBasic) return done(asBasic)
  }

  // ③ 明文三段 `mobile:13800138000:令牌`
  const parts = text.split(":")
  if (parts.length >= 3) {
    const [prefix, account, ...rest] = parts
    if (/^1[3-9]\d{9}$/.test(account.trim())) {
      const p = PREFIX_OK.has(prefix.trim().toLowerCase()) ? prefix.trim().toLowerCase() : "mobile"
      const token = rest.join(":").trim()
      if (token) {
        const decoded = { prefix: p, account: account.trim(), token, authorization: `Basic ${b64encode(`${p}:${account.trim()}:${token}`)}` }
        return done(decoded)
      }
    }
  }

  // ④ 只给了手机号：说清楚还缺什么
  if (/^1[3-9]\d{9}$/.test(text)) {
    return { ok: false, message: "只看到手机号，还缺令牌：需要整条 `Basic …`，或 `mobile:手机号:令牌`" }
  }
  return {
    ok: false,
    message: "认不出这是哪种令牌：需要整条 `Basic …`（推荐）或 `mobile:手机号:令牌`；README「取令牌」有步骤",
  }
}

function done({ prefix, account, token, authorization }) {
  return {
    ok: true,
    credential: {
      authorization: authorization.startsWith("Basic ") ? authorization : `Basic ${authorization}`,
      prefix,
      account,
      token,
      expiresAt: expiresFrom(token),
    },
  }
}

/** 本地判断是否已过期（省一次注定失败的往返） */
export function isExpired(credential) {
  const at = credential?.expiresAt
  if (!at) return false
  const t = Date.parse(at)
  return Number.isFinite(t) ? t <= Date.now() : false
}

/** 手机号打码，卡片与日志里都不出现完整号码 */
export function maskPhone(value) {
  const m = /1[3-9]\d{9}/.exec(String(value || "").replace(/[\s-]/g, ""))
  if (!m) return ""
  const p = m[0]
  return `${p.slice(0, 3)}****${p.slice(7)}`
}

/** 卡片上显示谁在用 */
export function accountLabel(credential) {
  const masked = maskPhone(credential?.account)
  if (masked) return masked
  const tail = String(credential?.token || "").slice(-4)
  return tail ? `令牌 …${tail}` : ""
}
