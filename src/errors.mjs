// 统一错误层 —— 站点错误码 → OpenAI 形状响应
// 401 只给精确认证失败；模型不可用走 404 只搁置该模型；额度/限流走 429 + Retry-After。
export const CODES = {
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  rateLimited: "rate_limited",
  concurrent: "concurrent",
  modelUnavailable: "model_unavailable",
  upstream: "upstream_error",
  invalidRequest: "invalid_request",
  requestCancelled: "request_cancelled",
}

export function retryAfterSeconds(value, nowMs = Date.now()) {
  const s = String(value ?? "").trim()
  if (s !== "") {
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const n = Number(s)
      if (n > 0) return Math.min(60, Math.max(1, Math.round(n)))
    } else if (/[A-Za-z]{3}/.test(s)) {
      const t = Date.parse(s)
      if (Number.isFinite(t)) {
        const sec = Math.ceil((t - nowMs) / 1000)
        if (sec > 0) return Math.min(60, Math.max(1, sec))
      }
    }
  }
  return 60
}

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code)
    this.status = status
    this.code = code
    Object.assign(this, extra)
  }
}

export function errorResponse(status, code, message, headers = {}) {
  const safe = status >= 400 && status < 600 ? status : 502
  return new Response(
    JSON.stringify({ error: { message: message || code, type: "api_error", code, status: safe } }),
    { status: safe, headers: { "content-type": "application/json", ...headers } },
  )
}

// 模型级：只搁置该模型，不动账号
const MODEL_ONLY = /model_not_found|model_unavailable|model_disabled|not_entitled|unsupported_model|temporarily_unavailable|模型不存在|模型不支持/i
// 账号级：vyceai 实测 401 type=invalid_api_key 属于精确认证失败
const AUTH_FAIL = /invalid_api_key|invalid_token|invalid_grant|unauthorized|authentication_failed/i
// 额度/限流：转 429 + retry-after，让宿主换号或退避
const CREDIT = /insufficient_(?:balance|credit|quota|funds)|quota_exceeded|rate_limit|daily_limit|balance_exhausted|额度不足|今日额度/i

export function asApiError(status, payload, { retryAfter } = {}) {
  const code = String(payload?.code ?? payload?.error?.code ?? payload?.error?.type ?? "")
  const msg = String(payload?.message ?? payload?.error?.message ?? "")

  if (MODEL_ONLY.test(code) || MODEL_ONLY.test(msg))
    return new ApiError(404, CODES.modelUnavailable, msg || "模型不可用")

  if (AUTH_FAIL.test(code) && status === 401)
    return new ApiError(401, CODES.sessionExpired, msg || "API key 无效")

  if (status === 429 || status === 402 || CREDIT.test(code) || CREDIT.test(msg))
    return new ApiError(429, CODES.rateLimited, msg || "额度或限流", { retryAfter: retryAfter ?? 60 })

  if (/concurrent/i.test(code)) return new ApiError(429, CODES.concurrent, msg || "并发超限", { retryAfter: 1 })
  if (status >= 500) return new ApiError(status, CODES.upstream, msg || "上游错误")
  return new ApiError(status || 502, code || CODES.invalidRequest, msg || "请求失败")
}

export function errorResponseOf(error) {
  const headers = error.retryAfter ? { "retry-after": String(error.retryAfter) } : {}
  return errorResponse(error.status, error.code, error.message, headers)
}
