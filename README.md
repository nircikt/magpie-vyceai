# Vyce AI magpie provider 插件
把 [Vyce AI](https://vyceai.com) 接入 magpie 的 provider 插件。

## 生态调研与整合点

全网检索到的 Vyce AI 相关生态（2026-12-28）：

| 项目 | 类型 | 状态 / 可借鉴点 |
|---|---|---|
| `SunnyRx/opencode-vyceai-auth` | 唯一公开 magpie/OpenCode 插件 | API key + 控制台 Cookie 登录、余额/签到卡；对接的是改版前 `/user/balance`、`/user/daily-reward` 与 `session` cookie，当前面板已移除 |
| `cheeseonamonkey/pi-vyceai-provider` | Pi 扩展 | 静态模型表 + 人工抄录价格，2026-07 快照，模型已大批 `paused` |
| `susmnavorasem/Vyce-Proxy`、`WormAlien/hub-cc` | 本机代理 / 多 key 轮换 | 多 key 轮换思路 |
| `fffonion/yahu`、`etwicaksono/budgetmate`、`jhopan/PanRouter` | 用量统计 / 通用适配器 | OpenAI 兼容对接 |

本插件把这些经验重新整合、按 **2026-12-25 改版后的真实站点**重写：

1. **不再硬编码过时模型表**：`GET /v1/models` 动态目录 + 10 分钟缓存 / 30 秒失败退避 / 静态兜底，只暴露账号真正可用的模型（当前 `gpt-6-luna`、`deepseek-v4.1-flash-1214`），`paused` 模型自动消失。
2. **接入真实额度接口**：`/api/dashboard` + `vyce_session` Cookie，展示「今日额度 used / daily+extra」「UTC 零点重置」「20 req/min · 4 并发 · 32K 输出」。
3. **移除已不存在的签到**：站点已无美元余额与每日签到，插件显式 `checkin → inactive`，不谎报到账。
4. **双协议实测**：默认 OpenAI `/v1/chat/completions`，Anthropic `/v1/messages` 亦可用，可用 `magpie model api vyceai/<model> anthropic` 按需切换。
5. **精确错误映射**：`invalid_api_key` → 401（账号失效）；`model_disabled` → 404（只搁置该模型）；429 保留 `Retry-After`；非 `vyceai.com` 上游拒绝。
6. **凭据合规**：API key 落顶层 `key`，会话 Cookie 落 `metadata.cookieHeader`（宿主落盘白名单），兼容旧插件的 `metadata.cookie` / `session_cookie` / 顶层 `cookie`，Cookie 过期只 `signIn:"kept"`，不影响对话。

## 安装

```sh
magpie plugin add github:nircikt/magpie-vyceai#<sha>
magpie provider on vyceai
```

或用插件面板添加 `github:nircikt/magpie-vyceai`。

## 登录

`magpie plugin login vyceai` 依次输入：

1. **API key**（必填）：vyceai 控制台 › API keys，形如 `sk-vyce-…`（明文只显示一次）。
2. **控制台 Cookie**（可选）：F12 › Application › Cookies › `vyceai.com`，复制 `vyce_session` 的值，或整条 Cookie 头；留空或填 `-` 跳过。只影响额度卡片，对话不受影响。

只填 key 也能正常 chat；不填 Cookie 时卡片显示「未绑定控制台 Cookie」。

### 没有账号？用邀请链接注册

插件默认带入邀请码，注册后双方都有邀请奖励（每日 token 加成）：

**https://vyceai.com/signup?ref=b50wpHMp**

额度卡片上也有一个「注册新账号（邀请码已带入）」按钮（`auth.action` id=`signup`），登录提示里同样会显示这条链接。

## 站点实测参数（2026-12-28）

| 项 | 值 |
|---|---|
| 每日额度 | `daily = 1,000,000` tokens，UTC 00:00 重置 |
| 一次性额外额度 | `extra = 1,000,000` tokens（新号首日合计 2M） |
| 速率 | 20 请求/分钟、4 并发、单 reply ≤ 32,000 tokens |
| 可用模型 | `gpt-6-luna`（1.05M）、`deepseek-v4.1-flash-1214`（1M）；`gpt-6.2-sol`、`qwen4-35b` 当前 `paused` |
| 邀请 | 每好友 +1M/日，需 3 天 + 2 万 token 且 14 天内活跃；**当前关闭** |

限额以服务器 `/api/dashboard` 为准，站点随时可能调整。

## 自检

```sh
node scripts/check.mjs
node --test tests/*.test.mjs
```

## 已知限制

- 站点没有 Claude 模型，Anthropic 协议入口会映射到站点实际提供的模型。
- 额度卡片依赖会话 Cookie（App-Bound 保护，需手动从浏览器复制），Cookie 过期需重新粘贴。
- 20 RPM / 4 并发是站点账号级硬限制，高并发 agent 需自行控制节奏；插件不绕过该限制。
- 站点历史上有整站停服与模型 `paused` 机制，不适合作为唯一上游。

## License

MIT
