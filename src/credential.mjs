const BASIC_RE = /Basic\s+([A-Za-z0-9+/=]{16,})/i

const ALLOWED_PREFIXES = new Set(["mobile", "pc"])

function base64Encode(text) {
  return Buffer.from(text, "utf8").toString("base64")
}

function base64Decode(text) {
  try {
    return Buffer.from(text, "base64").toString("utf8")
  } catch {
    return ""
  }
}

function expiryFromToken(token) {
  for (const segment of String(token).split(/[|,;]/)) {
    if (/^\d{13}$/.test(segment.trim())) {
      const epochMillis = Number(segment.trim())
      if (epochMillis > Date.UTC(2015, 0, 1) && epochMillis < Date.UTC(2100, 0, 1)) return new Date(epochMillis).toISOString()
    }
  }
  return null
}

export function parseBasic(value) {
  const basicMatch = BASIC_RE.exec(String(value || ""))
  if (!basicMatch) return null
  const decodedValue = base64Decode(basicMatch[1])
  const parts = decodedValue.split(":")
  if (parts.length < 3) return null
  const [prefix, account, ...rest] = parts
  if (!account || !rest.length) return null
  const token = rest.join(":")
  return {
    prefix: (prefix || "mobile").toLowerCase(),
    account,
    token,
    authorization: `Basic ${basicMatch[1]}`,
    expiresAt: expiryFromToken(token),
  }
}

export function normalizeCredential(rawInput) {
  const pastedText = String(rawInput || "").trim()
  if (!pastedText) return { ok: false, message: "还没有令牌：把云盘登录响应里的 Basic 令牌粘进来" }

  const directCredential = parseBasic(pastedText)
  if (directCredential) return acceptedCredential(directCredential)

  const base64Candidate = pastedText.match(/[A-Za-z0-9+/=]{24,}/)
  if (base64Candidate && !pastedText.includes(":")) {
    const decodedCandidate = parseBasic(`Basic ${base64Candidate[0]}`)
    if (decodedCandidate) return acceptedCredential(decodedCandidate)
  }

  const textParts = pastedText.split(":")
  if (textParts.length >= 3) {
    const [prefix, account, ...rest] = textParts
    if (/^1[3-9]\d{9}$/.test(account.trim())) {
      const normalizedPrefix = ALLOWED_PREFIXES.has(prefix.trim().toLowerCase()) ? prefix.trim().toLowerCase() : "mobile"
      const token = rest.join(":").trim()
      if (token) {
        const plainCredential = {
          prefix: normalizedPrefix,
          account: account.trim(),
          token,
          authorization: `Basic ${base64Encode(`${normalizedPrefix}:${account.trim()}:${token}`)}`,
        }
        return acceptedCredential(plainCredential)
      }
    }
  }

  if (/^1[3-9]\d{9}$/.test(pastedText)) {
    return { ok: false, message: "只看到手机号，还缺令牌：需要整条 `Basic …`，或 `mobile:手机号:令牌`" }
  }
  return {
    ok: false,
    message: "认不出这是哪种令牌：需要整条 `Basic …`（推荐）或 `mobile:手机号:令牌`；README「取令牌」有步骤",
  }
}

function acceptedCredential({ prefix, account, token, authorization }) {
  return {
    ok: true,
    credential: {
      authorization: authorization.startsWith("Basic ") ? authorization : `Basic ${authorization}`,
      prefix,
      account,
      token,
      expiresAt: expiryFromToken(token),
    },
  }
}

export function isExpired(credential) {
  const expiresAt = credential?.expiresAt
  if (!expiresAt) return false
  const expiryTime = Date.parse(expiresAt)
  return Number.isFinite(expiryTime) ? expiryTime <= Date.now() : false
}

export function maskPhone(value) {
  const phoneMatch = /1[3-9]\d{9}/.exec(String(value || "").replace(/[\s-]/g, ""))
  if (!phoneMatch) return ""
  const phoneDigits = phoneMatch[0]
  return `${phoneDigits.slice(0, 3)}****${phoneDigits.slice(7)}`
}

export function accountLabel(credential) {
  const maskedPhone = maskPhone(credential?.account)
  if (maskedPhone) return maskedPhone
  const tokenTail = String(credential?.token || "").slice(-4)
  return tokenTail ? `令牌 …${tokenTail}` : ""
}
