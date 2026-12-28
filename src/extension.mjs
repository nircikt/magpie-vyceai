// 方式⑤：浏览器扩展桥 —— 扩展把本机登录态的 cookie 发给 127.0.0.1 上的临时服务，插件建 Key
// 扩展侧（extension/popup.js）按 EXT_PORTS 顺序 POST；这里从 17999 往下最多试 3 个端口。
import http from "node:http"
import { failedOf } from "./auth.mjs"
import { successItem, me, createApiKey, KEY_NAME } from "./console.mjs"
import { vyceCookieHeader } from "./browser.mjs"
import { defaultSleep } from "./cdp.mjs"

// 端口基准：extension/popup.js 里 PORTS 必须与 [EXT_PORT_BASE, EXT_PORT_BASE-1, EXT_PORT_BASE-2] 对应
export const EXT_PORT_BASE = 17999
export const EXT_PORTS = [EXT_PORT_BASE, EXT_PORT_BASE - 1, EXT_PORT_BASE - 2]
export const EXT_TIMEOUT_MS = 120_000
export const EXT_MAX_BODY = 64 * 1024

export function corsHeaders(extra = {}) {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "POST, OPTIONS",
    "cache-control": "no-store",
    ...extra,
  }
}

function sendJson(res, status, body) {
  try {
    res.writeHead(status, corsHeaders({ "content-type": "application/json; charset=utf-8" }))
    res.end(JSON.stringify(body))
  } catch {}
}

function readBody(req, limit = EXT_MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0
    let done = false
    const chunks = []
    req.on("data", (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        try { req.pause?.() } catch {}
        reject(new Error("请求体过大（超过 64KB）"))
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString("utf8")) } })
    req.on("error", (error) => { if (!done) { done = true; reject(error) } })
  })
}

function listenOnce(createServer, port) {
  return new Promise((resolve, reject) => {
    let server
    try { server = createServer() } catch (error) { reject(error); return }
    const onError = (error) => reject(error)
    server.once("error", onError)
    try {
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", onError)
        resolve(server)
      })
    } catch (error) { reject(error) }
  })
}

// 主入口：等扩展 POST /vyce（最多 timeoutMs）；拿到有效 vyce_session 就建 Key 并结束
export async function extensionBridgeLogin({ signal, deps = {} } = {}) {
  const {
    fetchImpl = globalThis.fetch, ports = EXT_PORTS, timeoutMs = EXT_TIMEOUT_MS,
    createServer = http.createServer, sleep = defaultSleep,
  } = deps
  void sleep
  if (signal?.aborted) return failedOf("登录已取消")

  const failedPorts = []
  let server = null
  let port = 0
  for (const p of ports) {
    try {
      server = await listenOnce(createServer, p)
      port = p
      break
    } catch (error) {
      failedPorts.push(`${p}：${String(error?.code ?? error?.message ?? error)}`)
    }
  }
  if (!server) return failedOf(`扩展桥端口都被占用（17999 往下 3 个）：${failedPorts.join("；")}`)

  return await new Promise((resolve) => {
    let settled = false
    const finish = (out) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { signal?.removeEventListener?.("abort", onAbort) } catch {}
      try { server.close() } catch {}
      try { server.closeAllConnections?.() } catch {}
      resolve(out)
    }
    const timer = setTimeout(() => finish(failedOf("等待扩展超时：确认已加载扩展并点了按钮")), timeoutMs)
    const onAbort = () => finish(failedOf("登录已取消"))
    try { signal?.addEventListener?.("abort", onAbort, { once: true }) } catch {}

    server.on("request", (req, res) => {
      const address = req.socket?.remoteAddress ?? ""
      // 只接受本机回环请求（扩展桥只监听 127.0.0.1）
      if (address && !/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(address)) {
        sendJson(res, 403, { ok: false, error: "只接受本机请求" })
        return
      }
      const url = String(req.url ?? "/")
      if (req.method === "OPTIONS") {
        try { res.writeHead(204, corsHeaders()); res.end() } catch {}
        return
      }
      if (req.method !== "POST" || url.split("?")[0] !== "/vyce") {
        sendJson(res, 404, { ok: false, error: "not found" })
        return
      }
      ;(async () => {
        let raw
        try { raw = await readBody(req) }
        catch (error) {
          sendJson(res, 413, { ok: false, error: String(error?.message ?? error) })
          try { res.once?.("finish", () => { try { req.destroy() } catch {} }) } catch {}
          return
        }
        let payload = null
        try { payload = JSON.parse(raw) } catch { sendJson(res, 400, { ok: false, error: "请求体不是 JSON" }); return }
        const cookies = Array.isArray(payload?.cookies) ? payload.cookies : []
        const header = vyceCookieHeader(cookies)
        if (!header) {
          sendJson(res, 200, { ok: false, error: "没有给到 vyce_session：请先在浏览器里登录 vyceai.com 后再点一次" })
          return
        }
        try {
          const { user } = await me(header, { fetchImpl })
          if (!user) {
            sendJson(res, 200, { ok: false, error: "vyceai 会话已失效：请在浏览器里重新登录后再点一次" })
            return
          }
          const { secret, id } = await createApiKey(header, KEY_NAME, { fetchImpl })
          sendJson(res, 200, { ok: true })
          finish(successItem({
            secret, id, user, cookieHeader: header,
            source: "extension-bridge", extra: { extension: true },
          }))
        } catch (error) {
          sendJson(res, 200, { ok: false, error: `处理失败：${String(error?.message ?? error).slice(0, 200)}` })
        }
      })().catch((error) => sendJson(res, 500, { ok: false, error: String(error?.message ?? error) }))
    })
  })
}
