// 动态模型目录 —— 按账号 hash 隔离 + 10min TTL / 30s 失败退避 + inflight 去重 + 静态兜底
import { createHash } from "node:crypto"
import { BASE, MODEL_DEFS, UNKNOWN_MODEL_DEFAULTS, modelEntry, modelsForProvider } from "./provider.mjs"

const OK_TTL = 10 * 60_000
const FAIL_TTL = 30_000
const MAX_ENTRIES = 64
const CATALOG_TIMEOUT_MS = 10_000
const hashKey = (t) => createHash("sha256").update(String(t ?? "")).digest("hex").slice(0, 16)

const staticById = Object.fromEntries(MODEL_DEFS.map((d) => [d.id, d]))

export function parseModels(payload) {
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : []
  return Object.fromEntries(list.filter((m) => m && typeof m.id === "string").map((m) => {
    const def = { ...UNKNOWN_MODEL_DEFAULTS, ...staticById[m.id], id: m.id, name: m.name ?? staticById[m.id]?.name ?? m.id }
    return [m.id, modelEntry(def, { dynamic: true })]
  }))
}

export function createCatalogReader({ fetchImpl, log = () => {}, getHeaders = () => ({}) }) {
  const cache = new Map()
  const failures = new Map()
  const inflight = new Map()

  function prune() {
    const now = Date.now()
    if (cache.size > MAX_ENTRIES) for (const [k, v] of cache) if (now - v.at > OK_TTL) cache.delete(k)
    while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value)
    for (const [k, at] of failures) if (now - at > FAIL_TTL) failures.delete(k)
    while (failures.size > MAX_ENTRIES) failures.delete(failures.keys().next().value)
  }

  async function load(key, token) {
    const now = Date.now()
    const hit = cache.get(key)
    if (hit && now - hit.at < OK_TTL) return hit.models
    const failAt = failures.get(key)
    if (failAt && now - failAt < FAIL_TTL) return null
    if (inflight.has(key)) return inflight.get(key)

    const p = (async () => {
      let timer
      const ctrl = new AbortController()
      try {
        const res = await Promise.race([
          fetchImpl(`${BASE}/models`, {
            headers: { ...getHeaders(), authorization: `Bearer ${token}` }, signal: ctrl.signal,
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => { ctrl.abort(new Error("catalog timeout")); reject(new Error("catalog timeout")) }, CATALOG_TIMEOUT_MS)
          }),
        ])
        if (!res.ok) throw new Error(`catalog ${res.status}`)
        const models = parseModels(await res.json())
        if (!Object.keys(models).length) throw new Error("catalog empty")
        cache.set(key, { at: Date.now(), models })
        failures.delete(key)
        prune()
        return models
      } catch (error) {
        log(`vyceai catalog failed for ${key}: ${error?.message ?? error}`)
        failures.set(key, Date.now())
        prune()
        return null
      } finally {
        clearTimeout(timer)
        inflight.delete(key)
      }
    })()
    inflight.set(key, p)
    return p
  }

  return {
    async read(token, { force = false } = {}) {
      const key = hashKey(token)
      if (force) { cache.delete(key); failures.delete(key) }
      const live = await load(key, token)
      return live && Object.keys(live).length > 0 ? live : modelsForProvider()
    },
  }
}
