// 控制台接口单测：/api/me、/api/keys、粘贴 Cookie 登录 —— 全部离线 mock
import test from "node:test"
import assert from "node:assert/strict"
import { me, createApiKey, cookieLogin, successItem, snippet, meUrl, keysUrl, KEY_NAME } from "../src/console.mjs"

const COOKIE = "vyce_session=x"
const JSON_HEADERS = { "content-type": "application/json" }
const jsonRes = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: JSON_HEADERS })

const recorder = (handler) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
  return { fetchImpl, calls }
}

test("me: 200 + user → 返回用户，并带 Cookie 头", async () => {
  const { fetchImpl, calls } = recorder(() => jsonRes({ user: { id: 7, email: "a@b.c", name: "A" } }))
  const out = await me(COOKIE, { fetchImpl })
  assert.equal(out.user.email, "a@b.c")
  assert.equal(out.invalid, false)
  assert.equal(calls[0].url, meUrl())
  assert.equal(calls[0].init.headers.cookie, COOKIE)
})

test("me: 200 + {\"user\":null} → 未登录但不判失效", async () => {
  const { fetchImpl } = recorder(() => jsonRes({ user: null }))
  const out = await me(COOKIE, { fetchImpl })
  assert.equal(out.user, null)
  assert.equal(out.invalid, false)
  assert.equal(out.status, 200)
})

test("me: 401/403 → invalid", async () => {
  for (const status of [401, 403]) {
    const { fetchImpl } = recorder(() => jsonRes({ error: "nope" }, status))
    const out = await me(COOKIE, { fetchImpl })
    assert.equal(out.invalid, true)
    assert.equal(out.user, null)
  }
})

test("me: 空 Cookie 不发请求", async () => {
  let called = 0
  const out = await me("-", { fetchImpl: async () => { called++; return jsonRes({}) } })
  assert.equal(called, 0)
  assert.equal(out.invalid, true)
})

test("me: 5xx 抛错且正文截断", async () => {
  const huge = "x".repeat(2000)
  const { fetchImpl } = recorder(() => jsonRes(huge, 500))
  await assert.rejects(() => me(COOKIE, { fetchImpl }), (error) => {
    assert.match(error.message, /\/api\/me 500/)
    assert.ok(error.message.length < 400, `错误正文应截断，实际 ${error.message.length}`)
    return true
  })
})

test("createApiKey: 2xx → secret + id，body 带 name", async () => {
  const { fetchImpl, calls } = recorder(() => jsonRes({ secret: "sk-abc", id: "kid" }))
  const out = await createApiKey(COOKIE, "magpie-vyceai", { fetchImpl })
  assert.equal(out.secret, "sk-abc")
  assert.equal(out.id, "kid")
  assert.equal(calls[0].url, keysUrl())
  assert.equal(calls[0].init.method, "POST")
  assert.deepEqual(JSON.parse(calls[0].init.body), { name: "magpie-vyceai" })
})

test("createApiKey: 非 2xx → 抛错含状态码", async () => {
  const { fetchImpl } = recorder(() => jsonRes({ error: "forbidden" }, 403))
  await assert.rejects(() => createApiKey(COOKIE, KEY_NAME, { fetchImpl }), /\/api\/keys 403/)
})

test("createApiKey: 2xx 但没有 secret → 抛错", async () => {
  const { fetchImpl } = recorder(() => jsonRes({ ok: true }))
  await assert.rejects(() => createApiKey(COOKIE, KEY_NAME, { fetchImpl }), /未返回 secret/)
})

test("snippet: 截断加省略号", () => {
  const out = snippet("y".repeat(400))
  assert.equal(out.length, 301)
  assert.ok(out.endsWith("…"))
})

test("successItem: key/access 在顶层，type 最后写", () => {
  const item = successItem({ secret: "sk-1", id: "k", user: { id: 9, email: "u@e.com" }, cookieHeader: COOKIE, source: "cookie", at: 0 })
  assert.equal(item.type, "success")
  assert.equal(Object.keys(item).at(-1), "type")
  assert.equal(item.key, "sk-1")
  assert.equal(item.access, "sk-1")
  assert.equal(item.expires, 0)
  assert.equal(item.accountId, "u@e.com")
  assert.equal(item.uid, "9")
  assert.equal(item.metadata.source, "cookie")
  assert.equal(item.metadata.cookieHeader, COOKIE)
  assert.equal(item.metadata.importedAt, new Date(0).toISOString())
})

test("cookieLogin: Cookie → me → 建 Key 成功项", async () => {
  const { fetchImpl, calls } = recorder((url) => {
    if (url.endsWith("/api/me")) return jsonRes({ user: { id: 11, email: "c@d.e" } })
    return jsonRes({ secret: "sk-cookie", id: "kid-2" })
  })
  const out = await cookieLogin(COOKIE, { fetchImpl })
  assert.equal(out.type, "success")
  assert.equal(Object.keys(out).at(-1), "type")
  assert.equal(out.key, "sk-cookie")
  assert.equal(out.accountId, "c@d.e")
  assert.equal(out.uid, "11")
  assert.equal(out.metadata.source, "cookie")
  assert.equal(out.metadata.keyId, "kid-2")
  assert.equal(calls.length, 2)
})

test("cookieLogin: 空 Cookie → failed，不发请求", async () => {
  let called = 0
  const out = await cookieLogin("-", { fetchImpl: async () => { called++; return jsonRes({}) } })
  assert.equal(out.type, "failed")
  assert.equal(out.error, "请粘贴 Cookie")
  assert.equal(called, 0)
})

test("cookieLogin: user=null → Cookie 无效", async () => {
  const { fetchImpl } = recorder(() => jsonRes({ user: null }))
  const out = await cookieLogin(COOKIE, { fetchImpl })
  assert.equal(out.type, "failed")
  assert.match(out.error, /Cookie 无效或已过期/)
})

test("cookieLogin: 建 Key 403 → failed 含状态码", async () => {
  const { fetchImpl } = recorder((url) => url.endsWith("/api/me") ? jsonRes({ user: { id: 1 } }) : jsonRes({ error: "no" }, 403))
  const out = await cookieLogin(COOKIE, { fetchImpl })
  assert.equal(out.type, "failed")
  assert.match(out.error, /403/)
})

test("cookieLogin: 网络异常 → failed 不抛", async () => {
  const out = await cookieLogin(COOKIE, { fetchImpl: async () => { throw new Error("ECONNRESET") } })
  assert.equal(out.type, "failed")
  assert.match(out.error, /ECONNRESET/)
})

test("cookieLogin: 超时 → failed", async () => {
  const out = await cookieLogin(COOKIE, {
    fetchImpl: (url, init) => new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")))
    }),
    timeoutMs: 20,
  })
  assert.equal(out.type, "failed")
})
