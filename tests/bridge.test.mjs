// 本机 cookie bridge 客户端 + 自动登录：全部离线（假 daemon + 假 vyce 接口）
import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  cookieHeaderOf, getCookieHeader, ensureBridge, resolveBridgeEntry, readBridgeToken,
  bridgePort, bridgeDataDir, isBridgeError, BRIDGE_DEFAULT_PORT,
} from "../src/bridge.mjs"
import { chromeBridgeLogin, bridgeHint, cachedKeyWorks } from "../src/chromelogin.mjs"

const TOKEN = "a".repeat(64)

async function fakeDaemon({ cookies = [], token = TOKEN, expectToken, onGet } = {}) {
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null
    calls.push({ method: req.method, url: req.url, headers: req.headers, body })
    const json = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(payload))
    }
    if (req.url === "/health") return json(200, { ok: true, name: "fake", version: "0", protocol: 1, extensionConnected: true })
    if (req.url === "/get") {
      if (req.headers["x-magpie-token"] !== (expectToken ?? token)) return json(401, { ok: false, error: { code: "unauthorized" } })
      if (onGet) return onGet(body, json)
      return json(200, { ok: true, cookies })
    }
    return json(404, { ok: false })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const dir = mkdtempSync(path.join(tmpdir(), "mcb-plugin-"))
  writeFileSync(path.join(dir, "token"), `${token}\n`)
  const env = { ...process.env, MAGPIE_COOKIE_BRIDGE_PORT: String(server.address().port), MAGPIE_COOKIE_BRIDGE_DIR: dir }
  return {
    env, calls, dir,
    close: async () => {
      await new Promise((resolve) => server.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const vyceFetch = (handler) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
  return { fetchImpl, calls }
}

const tmpCache = () => path.join(mkdtempSync(path.join(tmpdir(), "vyce-cache-")), "vyceai-keys.json")
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const COOKIES = [
  { name: "vyce_session", value: "sess", domain: "vyceai.com", path: "/", httpOnly: true, secure: true },
  { name: "vyce_did", value: "did", domain: "vyceai.com", path: "/", httpOnly: true, secure: true },
]

test("bridgePort / bridgeDataDir 尊重环境变量与默认值", () => {
  assert.equal(bridgePort({ env: {} }), BRIDGE_DEFAULT_PORT)
  assert.equal(bridgePort({ env: { MAGPIE_COOKIE_BRIDGE_PORT: "18500" } }), 18500)
  assert.equal(bridgePort({ env: { MAGPIE_COOKIE_BRIDGE_PORT: "abc" } }), BRIDGE_DEFAULT_PORT)
  assert.equal(bridgeDataDir({ env: {}, home: "C:\\u" }), path.join("C:\\u", ".config", "magpie", "cookie-bridge"))
  assert.equal(bridgeDataDir({ env: { MAGPIE_COOKIE_BRIDGE_DIR: "D:\\x" }, home: "C:\\u" }), "D:\\x")
})

test("readBridgeToken：正常 token 可读，过短/缺失返回空串", async () => {
  const daemon = await fakeDaemon()
  try {
    assert.equal(readBridgeToken({ env: daemon.env }), TOKEN)
    assert.equal(readBridgeToken({ env: { ...daemon.env, MAGPIE_COOKIE_BRIDGE_DIR: path.join(daemon.dir, "nope") } }), "")
  } finally { await daemon.close() }
})

test("cookieHeaderOf：path 前缀匹配、http 丢 secure、同名取最长 path", () => {
  const cookies = [
    { name: "sid", value: "root", path: "/", secure: true },
    { name: "sid", value: "app", path: "/app", secure: true },
    { name: "theme", value: "dark", path: "/", secure: false },
    { name: "other", value: "x", path: "/admin", secure: false },
  ]
  assert.equal(cookieHeaderOf(cookies, { url: "http://example.com/app/page" }), "theme=dark")
  assert.equal(cookieHeaderOf(cookies, { url: "https://example.com/app/page" }), "sid=app; theme=dark")
  assert.equal(cookieHeaderOf(cookies), "other=x; sid=app; theme=dark")
})

test("getCookieHeader：域名目标用 domain，URL 目标用 url，并带上 token", async () => {
  const daemon = await fakeDaemon({ cookies: COOKIES })
  try {
    assert.equal(await getCookieHeader("vyceai.com", { env: daemon.env }), "vyce_session=sess; vyce_did=did")
    assert.equal(await getCookieHeader("https://vyceai.com/dashboard", { env: daemon.env }), "vyce_session=sess; vyce_did=did")
    const gets = daemon.calls.filter((c) => c.url === "/get")
    assert.equal(gets[0].body.domain, "vyceai.com")
    assert.equal(gets[1].body.url, "https://vyceai.com/dashboard")
    assert.equal(gets[0].headers["x-magpie-token"], TOKEN)
  } finally { await daemon.close() }
})

test("requestCookies 的错误码：401 → unauthorized，extension-timeout 原样上抛", async () => {
  const bad = await fakeDaemon({ token: "b".repeat(64), expectToken: "c".repeat(64) })
  try {
    await assert.rejects(() => getCookieHeader("vyceai.com", { env: bad.env }), (error) => isBridgeError(error) && error.code === "unauthorized")
  } finally { await bad.close() }

  const slow = await fakeDaemon({ onGet: (_body, json) => json(504, { ok: false, error: { code: "extension-timeout" } }) })
  try {
    await assert.rejects(() => getCookieHeader("vyceai.com", { env: slow.env }), (error) => error.code === "extension-timeout")
  } finally { await slow.close() }
})

test("ensureBridge：daemon 已在跑时不 spawn；找不到入口时报 daemon-missing", async () => {
  const daemon = await fakeDaemon()
  try {
    const health = await ensureBridge({ env: daemon.env, spawnImpl: () => { throw new Error("should not spawn") } })
    assert.equal(health.extensionConnected, true)
  } finally { await daemon.close() }

  assert.equal(resolveBridgeEntry({ env: { MAGPIE_COOKIE_BRIDGE_DAEMON: "C:\\nope\\bridge.mjs" }, exists: () => false, dirname: "C:\\w\\magpie-vyceai\\src" }), "")
})

test("ensureBridge：node 可执行文件不存在时抛 spawn-failed，而不是崩进程", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mcb-entry-"))
  const entry = path.join(dir, "bridge.mjs")
  writeFileSync(entry, "// noop\n")
  try {
    await assert.rejects(
      () => ensureBridge({
        env: {
          ...process.env,
          MAGPIE_COOKIE_BRIDGE_DAEMON: entry,
          MAGPIE_NODE: path.join(dir, "no-such-node"),
          MAGPIE_COOKIE_BRIDGE_PORT: "9",
          MAGPIE_COOKIE_BRIDGE_DIR: dir,
        },
        startTimeoutMs: 3_000,
      }),
      (error) => isBridgeError(error) && error.code === "spawn-failed",
    )
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("chromeBridgeLogin：读到 Chrome 会话 → 建 Key → success（source=chrome-bridge）", async () => {
  const daemon = await fakeDaemon({ cookies: COOKIES })
  const { fetchImpl, calls } = vyceFetch((url) => {
    if (url.endsWith("/api/me")) return jsonRes({ user: { id: 9, email: "u@example.com" } })
    if (url.endsWith("/api/keys")) return jsonRes({ id: "key-1", secret: "sk-test-123456" })
    return jsonRes({}, 404)
  })
  try {
    const out = await chromeBridgeLogin({ deps: { env: daemon.env, fetchImpl, cachePath: tmpCache() } })
    assert.equal(out.type, "success")
    assert.equal(out.key, "sk-test-123456")
    assert.equal(out.accountId, "u@example.com")
    assert.equal(out.metadata.source, "chrome-bridge")
    assert.match(out.metadata.cookieHeader, /vyce_session=sess/)
    assert.equal(calls[0].init.headers.cookie, "vyce_session=sess; vyce_did=did")
    assert.equal(calls[1].init.method, "POST")
    assert.deepEqual(JSON.parse(calls[1].init.body), { name: "magpie-vyceai" })
  } finally { await daemon.close() }
})

test("chromeBridgeLogin：Chrome 里没有 Cookie → failed 且提示先登录（不关浏览器）", async () => {
  const daemon = await fakeDaemon({ cookies: [] })
  try {
    const out = await chromeBridgeLogin({ deps: { env: daemon.env, fetchImpl: () => { throw new Error("should not call vyce") }, cachePath: tmpCache() } })
    assert.equal(out.type, "failed")
    assert.match(out.error, /没有 vyce\.ai 的登录 Cookie/)
    assert.match(out.error, /不用关闭浏览器/)
  } finally { await daemon.close() }
})

test("chromeBridgeLogin：会话失效（me 返回 user:null）→ failed", async () => {
  const daemon = await fakeDaemon({ cookies: COOKIES })
  const { fetchImpl } = vyceFetch(() => jsonRes({ user: null }))
  try {
    const out = await chromeBridgeLogin({ deps: { env: daemon.env, fetchImpl, cachePath: tmpCache() } })
    assert.equal(out.type, "failed")
    assert.match(out.error, /会话已失效/)
  } finally { await daemon.close() }
})

test("bridgeHint：扩展没连上 / 缺 daemon 都有可执行提示", () => {
  assert.match(bridgeHint({ code: "extension-not-connected", message: "x" }), /Magpie Cookie Bridge/)
  assert.match(bridgeHint({ code: "daemon-missing", message: "x" }), /github:nircikt\/magpie-cookie-bridge/)
  assert.match(bridgeHint(new Error("boom")), /boom/)
})

// 站点路由：/api/me → 用户；/api/keys(POST) → 新 secret；/v1/models → 取决于给的状态
const siteFetch = ({ modelsStatus = 200, secret = "sk-new-0000000000" } = {}) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ url: href, method: init.method ?? "GET", body: init.body })
    if (href.endsWith("/api/me")) return jsonRes({ user: { id: 9, email: "u@example.com" } })
    if (href.endsWith("/api/keys")) return jsonRes({ secret })
    if (href.endsWith("/v1/models")) return jsonRes({ data: [] }, modelsStatus)
    return jsonRes({}, 404)
  }
  const count = (suffix, method) => calls.filter((c) => c.url.endsWith(suffix) && (!method || c.method === method)).length
  return { fetchImpl, calls, creates: () => count("/api/keys", "POST"), keyChecks: () => count("/v1/models") }
}

test("cachedKeyWorks：只有 401/403 判失效，网络异常当有效（不重复建 Key）", async () => {
  const ok = await cachedKeyWorks("sk-x", { fetchImpl: async () => jsonRes({}, 200) })
  assert.equal(ok, true)
  for (const status of [401, 403]) {
    assert.equal(await cachedKeyWorks("sk-x", { fetchImpl: async () => jsonRes({}, status) }), false)
  }
  assert.equal(await cachedKeyWorks("", { fetchImpl: async () => jsonRes({}, 200) }), false)
  assert.equal(await cachedKeyWorks("sk-x", { fetchImpl: async () => { throw new Error("ECONNRESET") } }), true)
})

test("自动登录：首次建 Key 并写缓存，第二次直接复用，不再创建", async () => {
  const daemon = await fakeDaemon({ cookies: COOKIES })
  const dir = mkdtempSync(path.join(tmpdir(), "vyce-cache-"))
  const cachePath = path.join(dir, "vyceai-keys.json")
  try {
    const site = siteFetch({ secret: "sk-first-000000000" })
    const first = await chromeBridgeLogin({ deps: { env: daemon.env, fetchImpl: site.fetchImpl, cachePath } })
    assert.equal(first.type, "success")
    assert.equal(first.key, "sk-first-000000000")
    assert.equal(first.metadata.reused, false)
    assert.equal(site.creates(), 1)
    const cached = JSON.parse(readFileSync(cachePath, "utf8")).accounts["u@example.com"]
    assert.equal(cached.secret, "sk-first-000000000")

    const second = await chromeBridgeLogin({ deps: { env: daemon.env, fetchImpl: site.fetchImpl, cachePath } })
    assert.equal(second.type, "success")
    assert.equal(second.key, "sk-first-000000000", "复用缓存里的 key")
    assert.equal(second.metadata.reused, true)
    assert.equal(site.creates(), 1, "第二次不再创建")
    assert.equal(site.keyChecks(), 1, "复用前校验了一次")
  } finally {
    await daemon.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("自动登录：缓存里的 Key 已失效（401）→ 才重新创建一次", async () => {
  const daemon = await fakeDaemon({ cookies: COOKIES })
  const dir = mkdtempSync(path.join(tmpdir(), "vyce-cache-"))
  const cachePath = path.join(dir, "vyceai-keys.json")
  try {
    writeFileSync(cachePath, JSON.stringify({ version: 1, accounts: { "u@example.com": { secret: "sk-dead-0000000000", at: "2026-01-01T00:00:00.000Z" } } }))
    const site = siteFetch({ modelsStatus: 401, secret: "sk-fresh-00000000" })
    const out = await chromeBridgeLogin({ deps: { env: daemon.env, fetchImpl: site.fetchImpl, cachePath } })
    assert.equal(out.type, "success")
    assert.equal(out.key, "sk-fresh-00000000")
    assert.equal(out.metadata.reused, false)
    assert.equal(site.creates(), 1)
    const cached = JSON.parse(readFileSync(cachePath, "utf8")).accounts["u@example.com"]
    assert.equal(cached.secret, "sk-fresh-00000000", "缓存被新 key 覆盖")
  } finally {
    await daemon.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("自动登录：校验 Key 时网络异常 → 认为仍有效，不建新 Key", async () => {
  const daemon = await fakeDaemon({ cookies: COOKIES })
  const dir = mkdtempSync(path.join(tmpdir(), "vyce-cache-"))
  const cachePath = path.join(dir, "vyceai-keys.json")
  try {
    writeFileSync(cachePath, JSON.stringify({ version: 1, accounts: { "u@example.com": { secret: "sk-keep-0000000000", at: "2026-01-01T00:00:00.000Z" } } }))
    const site = siteFetch({ secret: "sk-should-not-be-created" })
    const flaky = async (url, init) => {
      if (String(url).endsWith("/v1/models")) throw new Error("ECONNRESET")
      return site.fetchImpl(url, init)
    }
    const out = await chromeBridgeLogin({ deps: { env: daemon.env, fetchImpl: flaky, cachePath } })
    assert.equal(out.key, "sk-keep-0000000000")
    assert.equal(out.metadata.reused, true)
    assert.equal(site.creates(), 0)
  } finally {
    await daemon.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
