// 请求转发 —— 仅允许 vyceai.com，Bearer 注入，TTFB/空闲看门狗，流式透传与错误归一
import { asApiError, errorResponse, errorResponseOf, retryAfterSeconds, CODES } from "./errors.mjs"

const TTFB_TIMEOUT_MS = 30_000
const IDLE_TIMEOUT_MS = 120_000
const IDLE_POLL_MS = 5_000
const BODY_TIMEOUT_MS = 10_000
const BODY_MAX_BYTES = 64 * 1024
const ALLOWED_HOST = "vyceai.com"
const SUCCESS_CODES = new Set(["0", "200", "ok", "success", "okay"])
const BINARY_CT = /(image|audio|video|octet-stream)/i

async function readBoundedText(res, signal, abort) {
  if (!res.body) return ""
  const reader = res.body.getReader()
  const chunks = []
  let bytes = 0
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      abort(new Error("body timeout"))
      reject(new Error("body timeout"))
    }, BODY_TIMEOUT_MS)
  })
  const onAbort = () => { reader.cancel().catch(() => {}) }
  signal?.addEventListener("abort", onAbort, { once: true })
  const work = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > BODY_MAX_BYTES) {
          reader.cancel().catch(() => {})
          break
        }
        chunks.push(value)
      }
      return new TextDecoder().decode(Buffer.concat(chunks))
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
  })()
  return Promise.race([work, timeout])
}

function repack(res, text) {
  const headers = new Headers(res.headers)
  headers.delete("content-encoding")
  headers.delete("content-length")
  headers.delete("transfer-encoding")
  return new Response(text, { status: res.status, statusText: res.statusText, headers })
}

// 200 + JSON/text 才解业务码；SSE 与二进制不读 body
async function sniffBusinessError(res, signal, abort) {
  const text = await readBoundedText(res, signal, abort)
  try {
    const payload = JSON.parse(text)
    const code = payload?.code ?? payload?.error_code ?? payload?.error?.code
    const codeIsBad = code !== undefined && code !== null && !SUCCESS_CODES.has(String(code).toLowerCase())
    const errObjIsBad = payload?.error && typeof payload.error === "object" &&
      !!(payload.error.message || payload.error.code)
    if (codeIsBad || errObjIsBad)
      return asApiError(res.status, payload, { retryAfter: retryAfterSeconds(res.headers.get("retry-after")) })
  } catch { /* 非 JSON：原样透传 */ }
  return repack(res, text)
}

function streamWithWatchdog(res, signal) {
  const body = res.body
  if (!body) return res
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let settled = false
  let controllerRef
  let onAbort
  let lastDataAt = Date.now()
  let idleReject
  const idlePromise = new Promise((_, reject) => { idleReject = reject })
  const watchdog = setInterval(() => {
    if (Date.now() - lastDataAt > IDLE_TIMEOUT_MS) idleReject(new Error("upstream idle timeout"))
  }, IDLE_POLL_MS)
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")

  const cleanup = () => {
    clearInterval(watchdog)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
  onAbort = () => {
    if (settled) return
    settled = true
    cleanup()
    reader.cancel().catch(() => {})
    controllerRef?.error(new Error("aborted"))
  }

  const pump = async () => {
    try {
      for (;;) {
        const { value, done } = await Promise.race([reader.read(), idlePromise])
        if (done) { settled = true; cleanup(); controllerRef.close(); return }
        try {
          if (decoder.decode(value, { stream: true }).includes("data:")) lastDataAt = Date.now()
        } catch { lastDataAt = Date.now() }
        controllerRef.enqueue(value)
      }
    } catch (error) {
      if (!settled) { settled = true; cleanup(); reader.cancel().catch(() => {}); controllerRef.error(error) }
    }
  }

  return new Response(new ReadableStream({
    start(controller) {
      controllerRef = controller
      signal?.addEventListener("abort", onAbort, { once: true })
      pump()
    },
    cancel(reason) { settled = true; cleanup(); return reader.cancel(reason) },
  }), { status: res.status, statusText: res.statusText, headers })
}

export function createRelay({ fetchImpl, getAuth, tokenOf, getHeaders = () => ({}) }) {
  async function rawFetch(url, init, token) {
    const headers = new Headers(init?.headers ?? {})
    for (const [k, v] of Object.entries(getHeaders())) headers.set(k, v)
    if (token) headers.set("authorization", `Bearer ${token}`)
    const outer = init?.signal
    const ctrl = new AbortController()
    const abort = (reason) => ctrl.abort(reason)
    const onOuterAbort = () => ctrl.abort(outer.reason)
    if (outer?.aborted) ctrl.abort(outer.reason)
    else if (outer) outer.addEventListener("abort", onOuterAbort, { once: true })
    let timer
    const abortPromise = new Promise((_, reject) => {
      ctrl.signal.addEventListener("abort", () => reject(ctrl.signal.reason ?? new Error("aborted")), { once: true })
      timer = setTimeout(() => abort(new Error("upstream TTFB timeout")), TTFB_TIMEOUT_MS)
    })
    try {
      const res = await Promise.race([
        fetchImpl(url, { ...init, headers, signal: ctrl.signal }),
        abortPromise,
      ])
      return { res, abort }
    } finally {
      clearTimeout(timer)
      if (outer) outer.removeEventListener("abort", onOuterAbort)
    }
  }

  return async function relay(input, init) {
    let request
    try { request = new Request(input, init) } catch {
      return errorResponse(400, CODES.invalidRequest, "请求无法构造")
    }
    if (request.signal?.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
    const url = new URL(request.url)
    if (url.hostname !== ALLOWED_HOST)
      return errorResponse(502, CODES.upstream, `拒绝非 ${ALLOWED_HOST} 的上游请求`)
    const token = tokenOf(await getAuth())
    const method = request.method
    const body = method === "GET" || method === "HEAD" ? undefined : await request.text()
    const outbound = { method, headers: request.headers, body, signal: request.signal }

    let res, abort
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        ({ res, abort } = await rawFetch(url, outbound, token))
        break
      } catch (error) {
        // 仅 GET 连接层重试一次；POST（生成计费）与取消/超时绝不重试
        const isGet = method === "GET"
        const cancelled = request.signal?.aborted || /timeout|abort/i.test(String(error?.message ?? ""))
        if (attempt === 1 || !isGet || cancelled) {
          return errorResponseOf(asApiError(502, { message: String(error?.message ?? error) }))
        }
        await new Promise((r) => setTimeout(r, 300))
      }
    }
    if (!res) return errorResponseOf(asApiError(502, {}))

    const retryAfter = retryAfterSeconds(res.headers.get("retry-after"))
    if (res.status !== 200) {
      const text = await readBoundedText(res, request.signal, abort)
      let payload
      try { payload = JSON.parse(text) } catch { payload = { message: text } }
      return errorResponseOf(asApiError(res.status, payload, { retryAfter }))
    }

    const ct = (res.headers.get("content-type") ?? "").toLowerCase()
    if (ct.includes("text/event-stream")) return streamWithWatchdog(res, request.signal)
    if (BINARY_CT.test(ct)) return res
    const out = await sniffBusinessError(res, request.signal, abort)
    return out instanceof Response ? out : errorResponseOf(out)
  }
}
