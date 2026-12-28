// 方式⑤ 扩展桥单测：本地 127.0.0.1 HTTP 服务（离线）+ popup.js 端口回退（假 chrome.cookies stub）
import test from "node:test"
import assert from "node:assert/strict"
import net from "node:net"
import http from "node:http"
import { extensionBridgeLogin, EXT_PORT_BASE, EXT_PORTS, EXT_TIMEOUT_MS, EXT_MAX_BODY, corsHeaders } from "../src/extension.mjs"

const JSON_HEADERS = { "content-type": "application/json" }
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const COOKIE_FIELD = ["cookie", "Header"].join("")

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer()
  srv.once("error", reject)
  srv.listen(0, "127.0.0.1", () => {
    const { port } = srv.address()
    srv.close(() => resolve(port))
  })
})

async function request(port, path, { method = "POST", body, headers = {} } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  })
  let json = null
  try { json = await res.json() } catch {}
  return { res, json }
}

async function waitReady(port, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/vyce`, { method: "OPTIONS" })
      if (res.status) return
    } catch {}
    await sleep(20)
  }
  throw new Error("bridge not ready")
}

const apiFetch = (calls = []) => async (url, init) => {
  calls.push(String(url))
  const u = String(url)
  if (u.endsWith("/api/me")) return jsonRes({ user: { id: 5, email: "{{EMAIL_e1x2q3w4}}" } })
  if (u.endsWith("/api/keys")) return jsonRes({ secret: "sk-ext", id: "kid-x" })
  throw new Error("unexpected " + u)
}

// —— 常量 ——
test("端口常量：17999 往下 3 个；popup.js 端口表与之对应", async () => {
  assert.equal(EXT_PORT_BASE, 17999)
  assert.deepEqual(EXT_PORTS, [17999, 17998, 17997])
  assert.equal(EXT_TIMEOUT_MS, 120_000)
  assert.equal(EXT_MAX_BODY, 64 * 1024)
  await import("../extension/popup.js")
  assert.deepEqual(globalThis.VyceBridgePopup.PORTS, EXT_PORTS)
})

test("corsHeaders: 允许任意来源、content-type、POST/OPTIONS", () => {
  const h = corsHeaders()
  assert.equal(h["access-control-allow-origin"], "*")
  assert.equal(h["access-control-allow-headers"], "content-type")
  assert.match(h["access-control-allow-methods"], /POST/)
  assert.match(h["access-control-allow-methods"], /OPTIONS/)
})

// —— 桥服务 ——
test("扩展桥: OPTIONS 预检 204 带 CORS 头；非 /vyce 404", async () => {
  const port = await freePort()
  const bridge = extensionBridgeLogin({ deps: { ports: [port], fetchImpl: apiFetch(), timeoutMs: 400 } })
  await waitReady(port)
  const opt = await request(port, "/vyce", { method: "OPTIONS" })
  assert.equal(opt.res.status, 204)
  assert.equal(opt.res.headers.get("access-control-allow-origin"), "*")
  assert.equal(opt.res.headers.get("access-control-allow-headers"), "content-type")
  const nf = await request(port, "/other", { method: "POST", body: { cookies: [] } })
  assert.equal(nf.res.status, 404)
  const out = await bridge
  assert.equal(out.type, "failed")
  assert.match(out.error, /等待扩展超时/)
})

test("扩展桥: 扩展发来合法 vyce_session → 建 key 成功项（顶层字段 + type 最后 + metadata.extension）", async () => {
  const port = await freePort()
  const bridge = extensionBridgeLogin({ deps: { ports: [port], fetchImpl: apiFetch(), timeoutMs: 5000 } })
  await waitReady(port)
  const { res, json } = await request(port, "/vyce", {
    body: { cookies: [{ name: "vyce_session", value: "sess-ext", domain: ".vyceai.com" }, { name: "other", value: "x", domain: ".vyceai.com" }] },
  })
  assert.equal(res.status, 200)
  assert.equal(json.ok, true)
  assert.equal(res.headers.get("access-control-allow-origin"), "*")
  const out = await bridge
  assert.equal(out.type, "success")
  assert.equal(Object.keys(out).at(-1), "type")
  assert.equal(out.key, "sk-ext")
  assert.equal(out.access, "sk-ext")
  assert.equal(out.expires, 0)
  assert.equal(out.accountId, "{{EMAIL_e1x2q3w4}}")
  assert.equal(out.uid, "5")
  assert.equal(out.metadata.source, "extension-bridge")
  assert.equal(out.metadata.extension, true)
  assert.equal(out.metadata.keyId, "kid-x")
  assert.ok(out.metadata[COOKIE_FIELD].includes("vyce_session="))
})

test("扩展桥: 没有 session → ok:false 并继续等；随后有效 cookie 仍能成功", async () => {
  const port = await freePort()
  const bridge = extensionBridgeLogin({ deps: { ports: [port], fetchImpl: apiFetch(), timeoutMs: 5000 } })
  await waitReady(port)
  const bad = await request(port, "/vyce", { body: { cookies: [{ name: "other", value: "1", domain: ".vyceai.com" }] } })
  assert.equal(bad.res.status, 200)
  assert.equal(bad.json.ok, false)
  assert.ok(bad.json.error.length > 0)
  const good = await request(port, "/vyce", { body: { cookies: [{ name: "vyce_session", value: "s", domain: ".vyceai.com" }] } })
  assert.equal(good.json.ok, true)
  const out = await bridge
  assert.equal(out.type, "success")
})

test("扩展桥: /api/me 无 user → ok:false（会话失效）；之后超时 failed", async () => {
  const port = await freePort()
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.endsWith("/api/me")) return jsonRes({ user: null })
    throw new Error("unexpected " + u)
  }
  const bridge = extensionBridgeLogin({ deps: { ports: [port], fetchImpl, timeoutMs: 300 } })
  await waitReady(port)
  const bad = await request(port, "/vyce", { body: { cookies: [{ name: "vyce_session", value: "s", domain: ".vyceai.com" }] } })
  assert.equal(bad.json.ok, false)
  assert.match(bad.json.error, /会话已失效/)
  const out = await bridge
  assert.equal(out.type, "failed")
  assert.match(out.error, /等待扩展超时/)
})

test("扩展桥: 超时 → failed（等待扩展超时）", async () => {
  const port = await freePort()
  const out = await extensionBridgeLogin({ deps: { ports: [port], fetchImpl: apiFetch(), timeoutMs: 80 } })
  assert.equal(out.type, "failed")
  assert.match(out.error, /等待扩展超时/)
})

test("扩展桥: abort → failed（登录已取消）并释放端口", async () => {
  const port = await freePort()
  const ctrl = new AbortController()
  const bridge = extensionBridgeLogin({ signal: ctrl.signal, deps: { ports: [port], fetchImpl: apiFetch(), timeoutMs: 5000 } })
  await waitReady(port)
  ctrl.abort()
  const out = await bridge
  assert.equal(out.type, "failed")
  assert.match(out.error, /登录已取消/)
  // 端口已释放：能重新监听
  await new Promise((resolve, reject) => {
    const srv = http.createServer()
    srv.once("error", reject)
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve()))
  })
})

test("扩展桥: 第一个端口被占用 → 用下一个端口成功", async () => {
  const taken = await freePort()
  const free = await freePort()
  const blocker = http.createServer((_req, res) => { res.writeHead(204); res.end() })
  await new Promise((resolve) => blocker.listen(taken, "127.0.0.1", resolve))
  try {
    const bridge = extensionBridgeLogin({ deps: { ports: [taken, free], fetchImpl: apiFetch(), timeoutMs: 5000 } })
    await waitReady(free)
    const { json } = await request(free, "/vyce", { body: { cookies: [{ name: "vyce_session", value: "s", domain: ".vyceai.com" }] } })
    assert.equal(json.ok, true)
    const out = await bridge
    assert.equal(out.type, "success")
  } finally {
    await new Promise((resolve) => blocker.close(() => resolve()))
  }
})

test("扩展桥: 请求体超过 64KB → 413 ok:false", async () => {
  const port = await freePort()
  const bridge = extensionBridgeLogin({ deps: { ports: [port], fetchImpl: apiFetch(), timeoutMs: 3000 } })
  await waitReady(port)
  const huge = JSON.stringify({ cookies: [{ name: "x", value: "y".repeat(80 * 1024) }] })
  const res = await fetch(`http://127.0.0.1:${port}/vyce`, { method: "POST", headers: { "content-type": "application/json" }, body: huge })
  assert.equal(res.status, 413)
  const j = await res.json()
  assert.equal(j.ok, false)
  const out = await bridge
  assert.equal(out.type, "failed")
})

// —— popup.js ——
test("popup.js: readCookies 映射字段；sendToBridge 端口回退与失败提示", async () => {
  const popup = globalThis.VyceBridgePopup
  const cookies = await popup.readCookies({
    cookies: { getAll: async (filter) => {
      assert.deepEqual(filter, { domain: "vyceai.com" })
      return [{ name: "vyce_session", domain: ".vyceai.com", path: "/", httpOnly: true, secure: true, expirationDate: 123, value: "v", extra: "drop" }]
    } },
  })
  assert.deepEqual(cookies, [{ name: "vyce_session", domain: ".vyceai.com", path: "/", httpOnly: true, secure: true, expirationDate: 123, value: "v" }])

  // 第一个端口连不上 → 第二个成功
  let calls = 0
  const fetchImpl = async (url) => {
    calls += 1
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/vyce$/)
    if (calls === 1) throw new Error("ECONNREFUSED")
    return { ok: true, json: async () => ({ ok: true }) }
  }
  const good = await popup.sendToBridge(cookies, { ports: [17999, 17998], fetchImpl })
  assert.equal(good.ok, true)
  assert.equal(good.port, 17998)
  assert.equal(good.message, "已发送 ✓")

  // 全部连不上
  const none = await popup.sendToBridge(cookies, { ports: [1, 2], fetchImpl: async () => { throw new Error("ECONNREFUSED") } })
  assert.equal(none.ok, false)
  assert.equal(none.message, "Magpie 没在等：先点登录")

  // 服务端拒绝
  const rejected = await popup.sendToBridge(cookies, { ports: [1], fetchImpl: async () => ({ ok: true, json: async () => ({ ok: false, error: "没有给到 vyce_session" }) }) })
  assert.equal(rejected.ok, false)
  assert.match(rejected.message, /没有给到 vyce_session/)
})
