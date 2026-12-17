# ⚡ MinMaxAI（学习用 AI 模型聚合网关）

一个**零依赖、纯 Node.js** 实现的 AI 模型聚合中转站：把 DeepSeek、腾讯混元、千问、智谱、Kimi、硅基流动等各家平台的 API Key 统一管理起来，对外只暴露**一个 OpenAI 兼容入口 + 多套用户令牌**，实现"一个入口调用所有模型 + 多用户按额度计费"。

任何支持 OpenAI 格式的客户端（NextChat、Chatbox、Cherry Studio、Dify、OpenAI SDK、Codex 等）都能直接接入，自由切换所有已接入模型。

> 架构思想来自文章[《告别各大AI平台APIKey！》](https://cloud.tencent.com.cn/developer/article/2789374)介绍的 **New-API**（渠道 → 令牌 → 统一入口）；界面参照 [New-API](https://github.com/QuantumNous/new-api) 开源前端（AGPL-3.0）与其部署实例设计。本项目是它的**零依赖学习版**：代码即文档，每一行都能读懂、可魔改。

---

## 目录

- [一、这是什么？（新手先读）](#一这是什么新手先读)
- [二、核心概念（零基础必读）](#二核心概念零基础必读)
- [三、功能与模块总览](#三功能与模块总览)
- [四、安装与启动](#四安装与启动)
- [五、使用操作指引（分角色）](#五使用操作指引分角色)
- [六、API 参考](#六api-参考)
- [七、计费规则详解](#七计费规则详解)
- [八、项目结构与模块解析](#八项目结构与模块解析)
- [九、工作原理：一次请求的生命周期](#九工作原理一次请求的生命周期)
- [十、常见问题 FAQ](#十常见问题-faq)
- [十一、安全与合规](#十一安全与合规)
- [十二、进阶与扩展](#十二进阶与扩展)

---

## 一、这是什么？（新手先读）

**一句话**：它是一个"AI API 总机/插线板"——你把各家大模型平台的钥匙（API Key）插到总机上，然后自己和团队只用总机发的一把统一钥匙，就能调用所有插在上面的模型，并且能对每个人**分别记账、限量、限速**。

**它解决三个痛点**：

| 痛点 | 没有它 | 有了它 |
|---|---|---|
| Key 太多难管理 | DeepSeek、千问、智谱…每家一个 Key，散落在备忘录里 | 所有 Key 只填一次，之后统一入口调用 |
| 换模型要改代码 | 换供应商要改 SDK 的 base_url 和 key | 客户端只改 `model` 字段，其余不动 |
| 团队/客户共用资源无管控 | 一个 Key 大家用，谁用多少不知道 | 每人独立账号、独立额度、限流、日志对账 |

**典型架构**：

```
你的应用 / NextChat / Dify / 团队成员 / 客户平台
        │  （只填一个 Base URL + 一个令牌 Key）
        ▼
┌─────────────────────────────────────┐
│        MinMaxAI（本项目）               │
│  鉴权 → 限流 → 计费 → 路由 → 日志审计    │
└─────────────────────────────────────┘
        │ （转发，自动选渠道、故障转移）
        ▼
DeepSeek │ 腾讯混元 │ 千问 │ 智谱 │ Kimi │ 硅基流动 │ …
```

---

## 二、核心概念（零基础必读）

### 1. 大模型 API 与 API Key

大模型公司把模型能力做成**网络接口（API）**：你按用量付费，通过 HTTP 请求"问"模型。**API Key** 是调用凭证（一长串密码），谁拿到就能花你的钱，所以只能自己保管。中转站替你保管它，下游只拿"虚拟令牌"。

### 2. OpenAI 兼容协议与 Base URL

OpenAI 定义的接口格式（`/v1/chat/completions` 等）成了行业事实标准，几乎每家平台都提供兼容版。**Base URL** 就是接口地址前缀（如 `https://api.deepseek.com/v1`）。因为大家都长一样，客户端/代码可以无缝切换供应商——这也是中转站存在的技术基础。

### 3. 渠道（Channel）

渠道 = **一个上游平台账号**（Base URL + API Key + 可用模型列表）。控制台「账号管理」页维护。同一模型可以配多个渠道（例如两家都提供 deepseek-chat），网关自动轮询、挂了一个自动切另一个。

### 4. 令牌（Token / 虚拟 Key）

令牌 = 中转站发给使用者的**虚拟钥匙**（`sk-` 开头，只显示一次）。它属于某个用户、花的是该用户的额度，可单独设置限额/限速/过期。真实平台 Key 永远不出中转站。

### 5. 用户与角色

- **管理员**：管理渠道、用户、邀请码、倍率，给任何人充值，看全站日志。
- **普通用户**：只能看自己的额度/令牌/日志，自助兑换卡密充值。
- 用户开通方式：管理员直接建号，或发**邀请码**让其自助注册。

### 6. 额度（Quota）与倍率（Ratio）

- **额度**：站内虚拟货币。每个用户有独立额度池，扣完即停（返回 402）。
- **倍率**：每个模型的"单价系数"。计费公式见[第七章](#七计费规则详解)。便宜模型倍率低（如 ×0.05），贵模型倍率高（如 ×5）。
- 口径：**1 额度 = 100 tokens**；每百万 Token 消耗 = 倍率 × 10,000 额度。

### 7. 兑换码（卡密）

管理员生成的一次性充值码（如 `C3C82A-3AFDDA-732506`），发给谁，谁就能在自己的「兑换码」页兑换对应额度。这就是"先付款后发货"的简易替代。

### 8. 限流（RPM / TPM）

- **RPM**（Requests Per Minute）：每分钟最多允许多少次请求。
- **TPM**（Tokens Per Minute）：每分钟最多消耗多少 Token。
超限返回 429 并带 `Retry-After`。防止单个令牌把资源/账单打爆。

### 9. 路由策略（policy）

把「先试 A 模型，失败再试 B」这类规则存成命名策略，调用时写 `model: "policy/策略名"` 即可，不用改代码。两种类型：**failover**（按顺序回退）与 **weighted**（按权重随机入口）。

### 10. 流式输出（SSE）与 TTFT

- **流式（stream）**：模型边生成边返回（像打字机），而不是等全部生成完一次性返回。中转站逐字节透传，客户端秒回首个字。
- **TTFT**（Time To First Token）：从发出请求到收到第一个字的时间，衡量"响应快不快"的核心指标，每条日志都有记录。

### 11. Token 计量与 PII 脱敏

- 计费的 **token** 是文本切词单位（中文约 1-2 字 ≈ 1 token），上游返回 usage 后按输入/输出分别记账。
- **PII 脱敏**：日志落盘前把邮箱/手机号/卡号替换为 `[EMAIL]`/`[PHONE]`/`[CARD]` 占位符，降低敏感信息留存风险。

---

## 三、功能与模块总览

### 3.1 三个前端页面

| 页面 | 地址 | 面向 | 内容 |
|---|---|---|---|
| **公开落地首页** | `/` | 所有人（免登录） | Hero 大标题、终端演示、品牌指标带（官方渠道 / 可用模型 / 请求成功率 / 必需月费）、特性栅格、**省钱计算器**、实时模型价格表、三步接入、CTA |
| **公开模型目录** | `/models` | 所有人 | 模型搜索/排序/收藏（URL 可分享）、详情抽屉（渠道价格 + curl 示例 + 试试此模型） |
| **管理控制台** | `/console` | 登录用户 | 13 个功能页，见下表 |

### 3.2 控制台页面一览

| 页面 | 谁可见 | 功能 |
|---|---|---|
| 概览 | 所有人 | 我的额度/今日消耗/今日请求/Token；Analytics 页签（常规/高级/安全）与时间范围（近 7 天/30 天/本月）：常规含消耗、请求量、Tokens、平均耗时 16:9 趋势图与按模型/渠道/令牌聚合的用量表；高级含分组/指标筛选、按天堆叠趋势与数据汇总 CSV；安全含脱敏、受限令牌、失败请求、会话保护状态；另含最近请求与日志 CSV 导出 |
| 模型价格 | 所有人 | 按渠道分组的倍率表、每百万 Token 价格、单模型自定义倍率 |
| 令牌 | 所有人 | 创建/编辑/停用/删除自己的令牌；额度上限、重置周期、RPM/TPM、过期时间、渠道限制、**模型白名单** |
| Playground | 所有人 | 同一 Prompt 并发 2-4 个模型流式并排对比，单路停止，显示 TTFT/渠道/tokens（走真实计费） |
| 兑换码 | 所有人 | 兑换卡密充值；管理员额外可生成/删除卡密 |
| 充值管理 | 管理员 | 套餐（含 5–15% 赠送）/手动给任意用户加额度、全站充值流水 |
| 使用明细 | 所有人 | 日志筛选分页、点击行看详情（概览/请求/响应）、TTFT/finish_reason/尝试次数 |
| 账号管理（渠道） | 管理员 | Cockpit Tools 风格：平台下拉 / 账号总览·用量统计·模型列表·账户检测子页签、站点用量统计卡、三种视图（网格/列表/紧凑）、搜索·状态·标签筛选、排序方向、一键批量检测、偏好设置栏（可收起并持久化）、CSV 导出；渠道增删改、平台预设、连通性测试 |
| 路由策略 | 管理员 | 命名策略（failover/weighted）增删改 |
| 用户管理 | 管理员 | 建号、设额度、重置密码、停用/启用、删除（连带其令牌） |
| 邀请码 | 管理员 | 批量生成/删除一次性注册邀请码 |
| 使用文档 | 所有人 | Base URL、curl/Python/Node 示例、第三方接入指南（Codex/Dify/NextChat/Chatbox/Cherry Studio）、在线体验 |
| 设置 | 所有人 | 改自己密码；管理员额外：站点名称、清空日志 |

> **控制台侧栏**：分为「平台管理」与「模型管理」两部分，品牌区固定，中间导航区整体滚动。上半部「平台管理」为概览～设置的 13 个功能页；下半部「模型管理」为统一单列竖排：默认只展示前 4 个模型（Claude / Codex / Antigravity / DeepSeek），其余平台（腾讯混元 / 通义千问 / Kimi / 智谱 GLM / 硅基流动 / OpenRouter / Ollama / 自定义接口）收在「更多模型」内，并含「模型配置」入口；其后为 MCP、技能、代理、2FA、日志 五个工具入口（文字与图标样式同平台管理导航；「设置」保留在平台管理导航）。品牌 Logo 按内容边界统一尺寸（Claude 使用官方星芒 Logo）。

### 3.3 核心能力清单

| 能力 | 说明 |
|---|---|
| 统一 OpenAI 兼容入口 | `/v1/chat/completions`、`/v1/embeddings`、`/v1/models` |
| 9 个平台预设 | 腾讯混元、DeepSeek、百炼、Kimi、硅基流动、智谱、OpenRouter、Ollama、自定义 |
| 多用户 + 计费 | 每用户独立额度池、卡密充值、角色隔离、停用用户令牌即失效 |
| 多层防护 | 令牌过期(401) → 令牌周期额度(429) → RPM/TPM(429) → 用户额度(402)，均结构化报错 |
| 高可用路由 | 同模型多渠道轮询 + 故障转移 + 命名策略（failover/加权） |
| 服务透出 | 响应头 `X-Provider-Served` / `X-Gateway-Attempts` / `X-Gateway-Policy` 告诉客户端真实服务方 |
| SSE 流式透传 | 逐字节转发，客户端断开自动中止上游 |
| 审计与统计 | 每条日志含 TTFT/finish_reason/尝试次数/费用/脱敏预览；多维聚合；CSV 导出 |
| 设计质感 | 徽章体系、Cmd+K 命令面板、骨架屏、进度条、焦点环 |
| 零依赖 | 仅 Node.js 内置模块，无 npm install、无构建、无数据库 |

---

## 四、安装与启动

### 4.1 环境要求

- **Node.js ≥ 18**（推荐 20/22/24）。官网 https://nodejs.org 下载安装即可。
- 无其他依赖：不需要 npm install、不需要 Docker、不需要数据库。

### 4.2 启动

```bash
node server.js
```

Windows 也可双击 `start.bat`。启动后终端打印：

```
==============================================================
  MinMaxAI 已启动（统一 AI 模型网关）
  管理后台: http://127.0.0.1:3000/
  统一 API 地址: http://127.0.0.1:3000/v1
  管理员账号: admin
  初始管理员密码: xxxxxxxx（首次启动随机生成，请立即登录并修改）
==============================================================
```

- **首次启动**：终端打印随机初始密码；也可以启动前用环境变量指定：`$env:ADMIN_PASSWORD='你的密码'; node server.js`
- **之后启动**：密码沿用已保存值；设置页可自行修改。

### 4.3 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址（仅本机；局域网访问改 `0.0.0.0`） |
| `STORE` | `./data/store.json` | 数据文件路径（换机迁移数据=拷贝此文件） |
| `ADMIN_PASSWORD` | 首次随机 | 设置/重置管理员密码（显式设置才生效） |

### 4.4 跨机部署

项目是单文件夹的完整系统：拷贝整个目录（或发行包 zip）到任何装好 Node 的电脑直接跑；想带上数据就一起拷贝 `data/store.json`。团队协作请用 git：`git clone git@github.com:Elvizon/kirotex.git`。

---

## 五、使用操作指引（分角色）

### 5.1 管理员：首次配置（5 分钟跑通）

1. 打开 `http://127.0.0.1:3000/console` → 用 `admin` + 初始密码登录。
2. **改密码**：设置 → 修改我的密码。
3. **加渠道**：账号管理 → 点工具栏「+」添加渠道 → 选平台预设（如「DeepSeek 深度求索」，地址与模型自动填充）→ 粘贴该平台的 API Key → **测试连通性**（成功会自动补全模型列表）→ 保存。
4. **建令牌**：令牌 → 添加令牌 → 起名 → 创建 → **立刻复制弹出的 `sk-...`**（只显示一次）。
5. **试调用**（见 5.7），或直接在 Playground 选模型发消息。

### 5.2 添加渠道（含腾讯混元示例）

| 平台 | Base URL | 备注 |
|---|---|---|
| 腾讯云混元 | `https://api.hunyuan.cloud.tencent.com/v1` | hunyuan-turbos-latest / hunyuan-t1-latest 等 |
| DeepSeek | `https://api.deepseek.com/v1` | deepseek-chat / deepseek-reasoner |
| 阿里云百炼 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | qwen 系列 |
| Moonshot Kimi | `https://api.moonshot.cn/v1` | moonshot / kimi 系列 |
| 硅基流动 | `https://api.siliconflow.cn/v1` | 大量开源模型（`厂商/模型` 格式） |
| 智谱 BigModel | `https://open.bigmodel.cn/api/paas/v4` | glm-4 系列 |
| OpenRouter | `https://openrouter.ai/api/v1` | 聚合海外模型 |
| Ollama | `http://localhost:11434/v1` | 本地模型，无需 Key |
| 自定义 | 自填 | 任何 OpenAI 兼容接口 |

操作要点：Base URL 以 `/v1` 结尾；模型名必须与上游完全一致；一个平台一个渠道；同一模型配多个渠道即自动获得故障转移。

### 5.3 开通用户（两种方式）

**方式 A：管理员建号** → 用户管理 → 创建用户（用户名/初始密码/初始额度/角色）。

**方式 B：邀请码自助注册** → 邀请码页 → 生成 N 张 → 把码发给对方 → 对方在登录页点「使用邀请码注册」自助开户（初始额度为站点默认值）。

### 5.4 创建与配置令牌（字段逐项解释）

令牌 → 添加令牌：

| 字段 | 含义 | 建议 |
|---|---|---|
| 名称/备注 | 标识用途 | 如「客户A-生产环境」 |
| 渠道限制 | 不勾 = 全部渠道可用 | 只卖 chat 就给 chat 渠道 |
| 额度上限 | 本令牌周期内最多消耗的额度（空=不限） | 客户场景必设 |
| 重置周期 | 不重置/每日/每周/每月 | 与结算周期对齐 |
| RPM / TPM | 每分钟请求数 / Token 数上限 | 防打爆，如 60 / 1,000,000 |
| 过期时间 | 到点令牌自动失效（401） | 试用期控制 |

创建后 Key 只显示一次；之后可在列表「编辑」改限额、复制 Key、停用、删除。

### 5.5 计费与充值

1. **定倍率**：模型价格页 → 找到模型 → 调整倍率（输入/输出分开）。默认倍率内置，可覆盖。
2. **发卡密**：兑换码 → 生成（每张额度 × 数量）→ 把码给对方。
3. **对方兑换**：用户登录 → 兑换码 → 输入 → 到账（仅加兑换者自己的额度）。
4. **管理员直充**：充值管理 → 选目标用户 → 输入额度 → 到账（写充值流水）。
5. **看账**：充值管理有全站流水；用户管理有各用户当前额度与令牌数。

### 5.6 配置路由策略（高可用示例）

路由策略 → 保存策略：名 `prod-chain`、类型 failover、步骤两行：

```
hunyuan-turbos-latest
deepseek-chat
```

客户端调用时 `model` 填 `policy/prod-chain`：混元挂了自动切 DeepSeek。weighted 类型则在步骤后写权重（如 `hunyuan-turbos-latest 3`、`deepseek-chat 1`）按 3:1 分流。

### 5.7 调用 API

**curl**：

```bash
curl http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer sk-你的令牌Key" \
  -H "Content-Type: application/json" \
  -d '{"model": "hunyuan-turbos-latest", "messages": [{"role": "user", "content": "你好"}]}'
```

**Python**：

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:3000/v1", api_key="sk-你的令牌Key")
resp = client.chat.completions.create(model="deepseek-chat",
    messages=[{"role": "user", "content": "你好"}])
print(resp.choices[0].message.content)
```

**Node.js**（openai 库）：

```js
import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'http://127.0.0.1:3000/v1', apiKey: 'sk-你的令牌Key' });
const r = await client.chat.completions.create({ model: 'deepseek-chat', messages: [{ role: 'user', content: '你好' }] });
console.log(r.choices[0].message.content);
```

**流式**：加 `"stream": true` 即可，响应为 SSE（`data: ...` 行，最后 `data: [DONE]`）。

### 5.8 客户端接入速查

| 客户端 | 配置位置 | 填什么 |
|---|---|---|
| NextChat | 设置 → 自定义接口 | 接口地址 = Base URL，API Key = 令牌 |
| Chatbox | 设置 → 添加自定义提供方 | API 域名 = Base URL，密钥 = 令牌 |
| Cherry Studio | 设置 → 添加 OpenAI 兼容提供商 | API 地址 + 密钥 |
| Dify | 模型供应商 → OpenAI-API-compatible | Endpoint + Key + 模型名 |
| Codex CLI | 环境变量 | `OPENAI_BASE_URL` + `OPENAI_API_KEY` |
| 任意 OpenAI SDK | 初始化参数 | `base_url` + `api_key` |

完整分步说明在控制台「使用文档 → 第三方接入指南」。

### 5.9 Playground（多模型并排对比）

Playground → 选令牌 → 勾 2-4 个模型 → 输入同一段 Prompt → 并排发送。每个面板独立流式输出，底部显示 **TTFT、耗时、实际服务渠道、尝试次数、tokens**；单路可停止。请求走真实计费并写入使用明细。

### 5.10 日志审计与对账

使用明细 → 按模型名/状态筛选 → 点击任意行弹出详情（概览/请求/响应三个页签，含脱敏后的请求响应预览）。概览页「用量分析」按当前时间范围与模型/渠道/令牌聚合；「导出日志 CSV」直接下载全量明细（Excel 可开）。

### 5.11 命令面板

控制台内按 **Ctrl+K / Cmd+K**：输入关键字模糊搜索页面/渠道/令牌/策略/模型，↑↓ 选择、Enter 跳转、Esc 关闭。

---

## 六、API 参考

### 6.1 端点

| 端点 | 方法 | 鉴权 | 说明 |
|---|---|---|---|
| `/v1/chat/completions` | POST | Bearer 令牌 | 对话（支持 stream） |
| `/v1/embeddings` | POST | Bearer 令牌 | 向量嵌入透传 |
| `/v1/models` | GET | Bearer 令牌 | 当前令牌可用的模型+策略列表 |
| `/api/public/site` | GET | 无 | 站点名/统计/模型价格（落地页数据源，无密钥） |
| `/api/auth/config` | GET | 无 | 注册方式配置 |
| `/api/auth/register` | POST | 无 | 邀请码注册（自动登录） |
| `/admin/api/*` | POST/GET | 会话 Cookie | 管理接口（登录/用户/令牌/渠道/策略/充值…） |
| `/healthz` | GET | 无 | 健康检查 |

### 6.2 错误码（结构化：`error.code` + `error.metadata.limit_source`）

| HTTP | code | 含义 | 处理建议 |
|---|---|---|---|
| 401 | `invalid_api_key` / `token_expired` | 令牌无效或过期 | 换令牌 / 后台续期 |
| 402 | `insufficient_quota`（user_quota） | 所属用户额度用尽 | 兑换码充值 |
| 429 | `token_quota_exceeded` | 令牌周期额度用尽（附 reset_at） | 等重置或提额 |
| 429 | `rate_limit_exceeded`（rpm/tpm） | 触发限流（附 Retry-After） | 降低频率或提限 |
| 404 | `model_not_found` | 模型未接入/策略不存在 | 检查渠道与拼写 |
| 502 | `api_error` | 所有可用渠道失败 | 查「使用明细」错误信息 |

### 6.3 响应头

| 头 | 含义 |
|---|---|
| `X-Provider-Served` | 实际服务本次请求的渠道名（非 ASCII 会被 URL 编码） |
| `X-Gateway-Attempts` | 本次请求共尝试的渠道次数 |
| `X-Gateway-Policy` | 命中的路由策略名（直连模型时无此头） |
| `Retry-After` | 429 限流时，建议重试的秒数 |

---

## 七、计费规则详解

**计费公式**：

```
费用(额度) = ceil((输入Token × 输入倍率 + 输出Token × 输出倍率) / 100)
```

- `ceil` 向上取整：任何成功请求至少消耗 1 额度。
- **1 额度 = 100 tokens**；每百万 Token 消耗 = 倍率 × 10,000 额度。
- 例：模型倍率 ×1.0，一次对话输入 500、输出 300 → `ceil((500+300)/100) = 8 额度`。
- 例：模型倍率 输入×0.3/输出×1.1，同样用量 → `ceil((150+330)/100) = 5 额度`。

**每次请求的检查顺序**（全部通过才转发）：

1. 令牌存在且未过期（否则 401）
2. 令牌周期额度未超（否则 429）
3. RPM/TPM 未超（否则 429）
4. 所属用户额度池有余额（否则 402）
5. 模型有可用渠道 → 转发；成功后按公式扣费并记账（失败不扣费）

**演示口径说明**：省钱计算器把 1 额度按 0.01 元折算展示"官方参考价 vs 本站价"，官方价为公开行情估算、非实时，页面已标注"演示数据"。

---

## 八、项目结构与模块解析

```
ai-gateway/
├── server.js              # 主程序：HTTP 路由 / 鉴权会话 / 渠道路由 / SSE 转发 / 计费限流 / 管理 API
├── mock-upstream.js       # 本地假 OpenAI 服务（无真实 Key 时学习调试用，11434 端口）
├── lib/
│   ├── store.js           # JSON 存储层：原子写、防抖落盘、密码哈希(scrypt)、日志/统计记账
│   ├── providers.js       # 渠道预设（9 个）+ 默认模型倍率表
│   ├── adapters.js        # 协议适配层：请求头/请求体转换、usage/finish_reason 提取（扩新协议的入口）
│   └── mask.js            # PII 脱敏：邮箱/手机号/卡号 → 占位符
├── public/
│   ├── home.html          # 公开落地首页（Apple/Vercel 浅色风格：Hero + 产品 Mockup + Logo 墙 + 特性/价格/省钱计算器/CTA）
│   ├── models.html        # 公开模型目录（搜索/排序/收藏/详情抽屉）
│   ├── index.html         # 管理控制台单页应用（13 个页面，/console，无构建）
│   ├── app.css            # 公共设计系统（Geist / Geist Mono 字体、Sora 品牌字标、浅色令牌、按钮/卡片/Mockup/动效）
│   ├── console.css        # 控制台样式（登录/侧栏/面板/图表/Playground/Cmd+K/弹窗）
│   ├── logo.png           # 品牌 Logo（蓝色对话气泡 + 白色闪电，透明 PNG）
│   ├── favicon.png / favicon.ico / apple-touch-icon.png  # 站点图标
│   └── fonts/             # 自托管 Geist / Geist Mono / Sora（woff2，本地加载，断网可用；Sora 附 OFL 许可证）
├── test/smoke-test.mjs    # 端到端冒烟测试（73 项断言，零依赖，10 秒内跑完）
├── tools/sim-browser.mjs  # 浏览器用户模拟脚本（CDP 直驱无头 Chrome，产出截图）
├── tools/ui-check.mjs     # 界面验证脚本（字体/比例/交互/JS 异常检查 + 截图）
├── docs/                  # COLLABORATION（团队协作）/ ENTERPRISE-DISTRIBUTION（企业分发）/ site-analysis（五站点分析）/ design-system（设计系统）
├── deploy/docker-compose.newapi.yml  # 生产环境部署原版 New-API 的参考配置
├── .github/workflows/ci.yml          # CI：push/PR 自动语法校验 + 冒烟测试
├── data/store.json        # 运行后生成：用户/令牌/渠道/额度/日志（勿提交、勿外传）
└── start.bat              # Windows 双击启动
```

**数据流**：`server.js`（HTTP 层）→ `lib/adapters.js`（协议）→ 上游；`lib/store.js`（读写数据）→ `data/store.json`；`public/*`（前端）→ 调 `/admin/api/*` 与 `/v1/*`。

---

## 九、工作原理：一次请求的生命周期

```
客户端 POST /v1/chat/completions  (Bearer sk-xxx, model, messages)
   │
   1. 找令牌 → 找所属用户 → 四道检查（过期/周期额度/RPM·TPM/用户额度）
   │
   2. 路由：model 是 policy/xxx？→ 按策略步骤走
   │        否则 → 找「启用中 + 模型匹配 + 令牌有权」的渠道，轮询选一个
   │
   3. 转发：换上游鉴权头 → 发请求 → 失败换下一渠道（最多 3 次，策略内按步骤回退）
   │
   4. 回传：流式逐块透传（记录首块 TTFT）；非流式整体透传
   │        响应头带 X-Provider-Served / X-Gateway-Attempts
   │
   5. 记账：提取 usage → 按倍率算费用 → 扣用户额度 + 累计令牌周期用量
   │        → 写日志（含脱敏的请求/响应预览）→ 更新统计与图表
   │
   ▼
客户端收到响应（或 401/402/429/404/502 结构化错误）
```

---

## 十、常见问题 FAQ

**Q: 后台打不开？** 确认 `node server.js` 的终端还开着；端口被占会打印换端口提示（`$env:PORT=3001; node server.js`）。

**Q: 忘了管理员密码？** 重启时带环境变量重置：`$env:ADMIN_PASSWORD='新密码'; node server.js`（Linux/macOS 用 `export`）。

**Q: 客户端报 404 model_not_found？** 渠道未启用、模型名拼写不一致（硅基流动是 `厂商/模型` 格式）、或策略名不存在。

**Q: 报 401 invalid_api_key？** 客户端填的是**平台 Key** 而不是中转站**令牌**；令牌在「令牌」页创建，`sk-` 开头。

**Q: 报 402 额度不足？** 用户额度池用完 → 用兑换码充值；管理员在「充值管理」直充。注意：每个用户额度独立。

**Q: 报 429？** 看响应 `metadata.limit_source`：`rpm/tpm` 是限流（等 1 分钟或提限），`token_quota` 是令牌周期额度用完（等重置或提额）。

**Q: 注册提示「邀请码无效」？** 邀请码一次性使用；需管理员先在「邀请码」页生成。也可让管理员在「用户管理」直接建号。

**Q: 停用用户后他的 Key 还能用吗？** 不能，立即 401；恢复启用后自动恢复。

**Q: 流式输出正常但 Token 统计为 0？** 部分平台流式响应不带 usage，属上游行为，可在 adapters.js 加本地估算。

**Q: 换电脑怎么迁移数据？** 整个目录拷贝过去即可；数据都在 `data/store.json`（含密码哈希与平台 Key 明文，请加密传输/保管）。

**Q: 没有真实 Key 想先学习？** `node mock-upstream.js` 起本地假服务，渠道填 `http://127.0.0.1:11434/v1`、Key 随便、模型 `mock-gpt-4o`，全链路可跑通。

**Q: 怎么跑测试？** `node test/smoke-test.mjs`（73 项断言、无需网络与真实 Key）。

---

## 十一、安全与合规

- **本机安全**：默认只监听 `127.0.0.1`；改 `0.0.0.0` 前务必改密码并加反向代理 + HTTPS。
- **数据安全**：`data/store.json` 含平台 Key 明文与密码哈希，已被 .gitignore 排除，**严禁提交仓库或外传**。
- **令牌安全**：Key 只显示一次；泄露立即停用/重建。每令牌建议设 RPM/TPM 与额度上限。
- **日志合规**：日志已做 PII 脱敏；但请勿长期保存他人对话内容用于未经同意的用途。
- **转售边界**：面向公众的**收费转售**平台额度需上游书面授权与相应资质（详见 [ENTERPRISE-DISTRIBUTION.md](./docs/ENTERPRISE-DISTRIBUTION.md)）；企业内部自用与集成到自有/合作应用是合规场景。
- **营销口径**：本项目宣传只写真实能力（轮询+故障转移），勿模仿部分站点夸大"24/7 监控"等承诺。

---

## 十二、进阶与扩展

**相关文档**：

- [docs/COLLABORATION.md](./docs/COLLABORATION.md) — 团队协作：分支/提交规范/审查清单/CI
- [docs/ENTERPRISE-DISTRIBUTION.md](./docs/ENTERPRISE-DISTRIBUTION.md) — 企业中转站分发光手册（含腾讯混元接入）
- [docs/site-analysis.md](./docs/site-analysis.md) — 五个同类站点的模块分析报告与 P2 待办
- [docs/design-system.md](./docs/design-system.md) — 界面设计系统：requesty.ai 设计 token 提取 → Apple / Vercel 浅色风格转换（字体 / 间距 / 圆角 / 动效 / 图像比例）
- [docs/relayswitch-analysis.md](./docs/relayswitch-analysis.md) — RelaySwitch 服务分析与借鉴落地（模型白名单 / 公开状态页 / 充值套餐赠送 / 待办 P2）

**扩展练习**（建议自己动手）：

- 给令牌加独立额度/过期时间（现在是站点统一额度池，New-API 是用户级额度）；
- 给渠道加权重或按「可用率」智能路由（现在是最简单的轮询）；
- 在 adapters.js 里接入 Anthropic Messages 协议（非 OpenAI 格式的平台，如 Claude Code 接入）；
- 把 JSON 存储换成 SQLite（`node:sqlite` 内置模块即可）；
- 接入真实支付（充值页目前是学习演示，点击直接到账）；
- 限流窗口持久化（现在是内存态，重启归零，生产可换 Redis）。

**生产部署**：需要 Docker 的 Linux 服务器/NAS 上生产时，使用原版 New-API 一键部署（见 [`deploy/docker-compose.newapi.yml`](./deploy/docker-compose.newapi.yml)，默认账号 `root`/密码 `123456`，**首次登录务必修改**）。本项目的 Dockerfile 也可直接构建容器。
