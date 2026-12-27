// 认证与凭据 —— 顶层 key + metadata.cookieHeader（宿主落盘白名单）
// 兼容社区旧插件可能落下的 metadata.cookie / session_cookie / 顶层 cookie 字段。
export function tokenOf(auth) {
  return auth?.key || auth?.access || ""
}

export function normalizeToken(raw) {
  return String(raw ?? "").trim().replace(/^Bearer\s+/i, "")
}

// 站点会话 Cookie 名为 vyce_session；同时接受整条 Cookie 头、裸值、旧版 session=
export function normalizeCookie(raw) {
  let s = String(raw ?? "").trim()
  if (!s || s === "-") return ""
  s = s.replace(/^Cookie:\s*/i, "")
  if (!s.includes("=")) return `vyce_session=${s}`
  if (/(?:^|;\s*)session=/.test(s) && !/(?:^|;\s*)vyce_session=/.test(s)) {
    s = s.replace(/(?:^|;\s*)session=/, (m) => m.includes(";") ? "; vyce_session=" : "vyce_session=")
  }
  return s
}

export function cookieOf(auth) {
  const md = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  return normalizeCookie(
    md.cookieHeader || md.cookie || md.session_cookie || md.sessionCookie || auth?.cookie || auth?.session,
  )
}

// 登录成功项：type:"success" 最后写，防宿主 recordOf 覆盖
export function successOf(creds) {
  const { type: _ignored, ...rest } = creds
  return { ...rest, type: "success" }
}

export function failedOf(error) {
  return { type: "failed", error: String(error?.message ?? error ?? "登录失败").slice(0, 500) }
}
