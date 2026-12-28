import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { asApiError, retryAfterSeconds } from "../src/errors.mjs"
import { VyceAiPlugin } from "../index.mjs"

const mkRelay = (fetchImpl, auth = { type: "api", key: "sk-vyce-test" }) => createRelay({
  fetchImpl, getAuth: async () => auth, tokenOf: (a) => a.key,
  getHeaders: () => ({ "user-agent": "magpie-vyceai/1.0.0" }),
})

test("POST 连接失败不重试；GET 重试一次", async () => {
  let posts = 0
  const r1 = mkRelay(async () => { posts++; throw new Error("ECONNRESET") })
  const postOut = await r1("https://vyceai.com/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(postOut.status, 502)
  assert.equal(posts, 1)
  let gets = 0
  const r2 = mkRelay(async () => {
    gets++
    if (gets === 1) throw new Error("ECONNRESET")
    return new Response('{"data":[]}', { status: 200, headers: { "content-type": "application/json" } })
  })
  await r2("https://vyceai.com/v1/models", { method: "GET" })
  assert.equal(gets, 2)
})

test("非 vyceai.com 上游拒绝，已取消请求短路 499", async () => {
  let calls = 0
  const r = mkRelay(async () => { calls++; return new Response("{}") })
  const bad = await r("https://evil.example/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(bad.status, 502)
  const ctrl = new AbortController(); ctrl.abort()
  const cancelled = await r(new Request("https://vyceai.com/v1/chat/completions", { method: "POST", body: "{}" }), { signal: ctrl.signal })
  assert.equal(cancelled.status, 499)
  assert.equal(calls, 0)
})

test("错误映射：invalid_api_key→401，model_disabled→404，429 带 Retry-After", async () => {
  const r401 = mkRelay(async () => new Response(JSON.stringify({ error: { message: "Missing or invalid API key.", type: "invalid_api_key" } }), {
    status: 401, headers: { "content-type": "application/json" },
  }))
  const e1 = await r401("https://vyceai.com/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(e1.status, 401)
  const body1 = await e1.json()
  assert.equal(body1.error.code, "session_expired")

  const r404 = mkRelay(async () => new Response(JSON.stringify({ error: { message: "model_disabled" } }), {
    status: 503, headers: { "content-type": "application/json" },
  }))
  const e2 = await r404("https://vyceai.com/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(e2.status, 404)

  const r429 = mkRelay(async () => new Response(JSON.stringify({ error: { message: "rate limit", type: "rate_limit" } }), {
    status: 429, headers: { "content-type": "application/json", "retry-after": "12" },
  }))
  const e3 = await r429("https://vyceai.com/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(e3.status, 429)
  assert.equal(e3.headers.get("retry-after"), "12")
})

test("SSE 流式透传并删压缩头；200 JSON 错误信封归一", async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'
  const r1 = mkRelay(async () => new Response(sse, {
    status: 200, headers: { "content-type": "text/event-stream", "content-encoding": "gzip", "content-length": "999" },
  }))
  const out1 = await r1("https://vyceai.com/v1/chat/completions", { method: "POST", body: JSON.stringify({ stream: true }) })
  assert.equal(out1.headers.get("content-type"), "text/event-stream")
  assert.equal(await out1.text(), sse)

  const r2 = mkRelay(async () => new Response(JSON.stringify({ error: { message: "no model", code: "model_not_found" } }), {
    status: 200, headers: { "content-type": "application/json" },
  }))
  const out2 = await r2("https://vyceai.com/v1/chat/completions", { method: "POST", body: JSON.stringify({ stream: true }) })
  assert.equal(out2.status, 404)
})

test("loader 注入 Bearer；未登录 401 + sign-in expired", async () => {
  let authHeader = ""
  const hooks = await VyceAiPlugin({}, {
    fetch: async (_url, init) => { authHeader = init.headers.get("authorization"); return new Response('{"data":[]}') },
  })
  const l = await hooks.auth.loader(async () => ({ type: "api", key: "sk-vyce-secret" }))
  assert.equal(l.baseURL, "https://vyceai.com/v1")
  const res = await l.fetch("https://vyceai.com/v1/models", { method: "GET" })
  assert.equal(res.status, 200)
  assert.equal(authHeader, "Bearer sk-vyce-secret")

  const off = await hooks.auth.loader(async () => null)
  const bad = await off.fetch("https://vyceai.com/v1/models", { method: "GET" })
  assert.equal(bad.status, 401)
  assert.equal(bad.headers.get("x-magpie-sign-in"), "expired")
  assert.equal((await bad.json()).error.code, "sign_in_required")
})

test("login prompts 与 authorize 落盘形状", async () => {
  const hooks = await VyceAiPlugin({}, {})
  // 第一个方法是「自动读取 Chrome 登录」（零输入），API key 方式仍在列表里
  assert.equal(hooks.auth.methods[0].type, "oauth")
  assert.match(hooks.auth.methods[0].label, /Chrome/)
  const m = hooks.auth.methods.find((method) => method.type === "api")
  assert.equal(m.type, "api")
  assert.equal(m.prompts[0].type, "password")
  const ok = m.authorize({ key: "  Bearer sk-test-key-0001 ", cookie: "abc.def" })
  assert.equal(ok.type, "success")
  assert.equal(ok.key, "sk-test-key-0001")
  assert.equal(ok.metadata.cookieHeader, "vyce_session=abc.def")
  assert.equal(m.authorize({ key: "short" }).type, "failed")
  assert.equal(m.authorize({ key: "sk-vyce-valid-key", cookie: "-" }).metadata, undefined)
})

test("retryAfterSeconds 与 asApiError 边界", () => {
  assert.equal(retryAfterSeconds("12"), 12)
  assert.equal(retryAfterSeconds("120"), 60)
  assert.equal(retryAfterSeconds("0"), 60)
  assert.equal(retryAfterSeconds("-3"), 60)
  assert.equal(retryAfterSeconds("bad"), 60)
  assert.equal(asApiError(401, { error: { type: "invalid_api_key" } }).status, 401)
  assert.equal(asApiError(503, { error: { message: "model_disabled" } }).status, 404)
  assert.equal(asApiError(429, {}).retryAfter, 60)
})
