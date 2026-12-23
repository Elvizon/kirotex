# 团队协作指南（ai-gateway）

> 适用对象：参与本项目的所有成员。阅读本文件 + [README.md](../README.md) 即可开始贡献。

## 1. 项目分工地图（谁改什么，先看这里）

| 模块 | 文件 | 改动频率 | 注意事项 |
|---|---|---|---|
| 网关核心/路由/计费 | `server.js` | 高 | 任何改动必须跑全量冒烟测试；涉及计费/权限的部分必须补断言 |
| 存储层 | `lib/store.js` | 中 | 加字段必须在 server.js 迁移段同步补默认值，保证老数据文件可平滑升级 |
| 渠道预设/倍率 | `lib/providers.js` | 低 | 默认倍率是演示数据，注明"非实时行情" |
| 协议适配层 | `lib/adapters.js` | 中 | 新增非 OpenAI 协议平台在这里扩展；注意不要在 `requestUpstream` 预挂 `once('data')`（会抢走缓冲数据导致挂死，历史 bug 见提交记录） |
| PII 脱敏 | `lib/mask.js` | 低 | 日志落盘必须经 `maskPii`；新增日志字段时检查是否含敏感原文 |
| 公开落地页 | `public/home.html` | 中 | 数据来自 `/api/public/site`，禁止输出任何密钥 |
| 模型目录 | `public/models.html` | 中 | 纯前端，收藏存 localStorage |
| 控制台 | `public/index.html` | 高 | 单文件无构建；新页面需同步 `NAV`/`TITLES`/`goPage` 角色守卫；管理员专属页面必须加 `admin: true` 与后端 403 兜底 |
| 冒烟测试 | `test/smoke-test.mjs` | 高 | 60+ 断言，零外部依赖，全流程 10 秒内跑完 |
| 浏览器模拟 | `tools/sim-browser.mjs` | 低 | 需要本机 Chrome + `--remote-debugging-port`，产出 `screenshots/`（不入库） |
| 部署参考 | `deploy/`、`Dockerfile` | 低 | 生产部署用原版 New-API，见 README 说明 |

## 2. 环境准备（5 分钟）

```bash
# 要求：Node.js ≥ 18（推荐 20/22/24）；git ≥ 2.40
git clone <仓库地址> ai-gateway
cd ai-gateway
# 零依赖：无需 npm install，直接跑
node server.js            # 启动网关（默认 127.0.0.1:3000）
node mock-upstream.js     # 可选：本地假上游（11434）
node test/smoke-test.mjs  # 跑测试（提交前必过）
```

管理入口：`http://127.0.0.1:3000/console`（初始账号 `admin`，密码用环境变量 `ADMIN_PASSWORD` 设置/重置）。数据文件 `data/store.json` 首次运行自动生成，**不入库**。

## 3. 分支与提交规范

### 分支策略（轻量 Git Flow）

- `main`：始终可运行（测试全绿）。**禁止直接 push**，一切改动走 PR。
- `feature/<名称>`：新功能（如 `feature/playground`）。
- `fix/<名称>`：缺陷修复（如 `fix/sse-race`）。
- `docs/<名称>`：文档改动。

### 提交信息（Conventional Commits）

```
feat(console): 新增多模型并排 Playground
fix(server): 修复流式转发挂死（once('data') 抢缓冲）
docs(readme): 补充多用户计费说明
test(smoke): 增加 RPM 限流断言
refactor(store): 迁移段拆分
chore(ci): 增加 GitHub Actions 冒烟测试
```

### 完整工作流

```bash
git checkout main && git pull
git checkout -b feature/xxx
# …… 开发、自测：node test/smoke-test.mjs 必须 100% 通过 ……
git add -A
git commit -m "feat(scope): 描述"
git push -u origin feature/xxx
# 发起 PR，等待至少 1 名成员 Review 后合并
```

## 4. 代码规范（硬性）

1. **零依赖**：后端只用 Node 内置模块；前端只写原生 JS/单文件 HTML。确需引入依赖必须先在 PR 描述里说明理由并获同意（历史上 Playwright 因沙箱管道限制被放弃，直接用 CDP）。
2. **测试义务**：新接口/新交互必须有对应冒烟断言；改动计费、权限、路由时必须回归相关旧断言。
3. **安全红线**：
   - 日志落盘必须经 `lib/mask.js` 脱敏（PII 占位符）；
   - 公开接口（`/api/public/*`、落地页数据）禁止出现任何密钥/密码哈希；
   - 权限接口必须后端校验（前端隐藏导航只是体验层），角色守卫用 `needAdmin()`；
   - 结构化错误统一带 `error.code` 与 `metadata.limit_source`（402/429 场景）。
4. **数据兼容**：`store.js` 加字段 → `server.js` 迁移段补默认值；老数据文件必须能无痛升级。
5. **前端约定**：新页面进 `NAV`（`admin: true` 标记管理员页）；所有用户输入用 `esc()` 渲染防 XSS；响应头只放 ASCII（中文渠道名用 `headerSafe`）。
6. **代码风格**：2 空格缩进、单引号、ESM `import/export`；与现有文件保持一致即可。

## 5. 代码审查检查清单（Reviewer 用）

- [ ] `node test/smoke-test.mjs` 全绿（本地/CI 二选一验证过）
- [ ] 无密钥/密码/真实 API Key 进入提交（`git diff` 里搜 `sk-`、`password`、`apiKey` 时逐条核对）
- [ ] 老数据迁移：升级逻辑放迁移段，不破坏现有 store.json
- [ ] 权限：新增管理接口有 `needAdmin()`；秘钥/日志/统计按用户隔离
- [ ] 计费：新链路扣费走 `deductUserQuota` 且不双计（`counters.quotaUsed` 只由 `addLog` 记账）
- [ ] 前端角色隔离：普通用户 UI 与接口均不可见/不可达管理能力
- [ ] 提交信息符合 Conventional Commits，一个 PR 只做一件事

## 6. CI（随仓库提供 `.github/workflows/ci.yml`）

- 触发：`main` 与所有 PR 的 push。
- 步骤：`node --check` 校验全部 JS → 运行 `node test/smoke-test.mjs`（零依赖，10 秒内）。
- 本地等价命令：`node test/smoke-test.mjs`。

## 7. 数据与密钥安全

| 事项 | 约定 |
|---|---|
| `data/store.json` | 已被 .gitignore 排除；包含密码哈希、秘钥、平台 Key（明文），**严禁提交、严禁外传** |
| 环境变量 | `ADMIN_PASSWORD` 仅在显式设置时重置密码（不要在日常启动命令里写死真实密码） |
| 示例/演示数据 | 只允许 mock 渠道与演示秘钥出现在文档截图/测试中；真实平台 Key 一律本地填写 |
| 截图/产物 | `screenshots/`、`*.log`、浏览器 profile 目录均不入库 |
| 泄露处置 | 一旦误提交真实密钥：立即在对应平台吊销 Key → `git filter-repo`/重置历史 → 全员更新 |

## 8. 任务看板建议（Backlog）

- 已完成：P0 核心（路由策略/日志详情/模型目录/秘钥限额/多维统计/PII 脱敏）、多用户+计费、P1 体验包（Playground/省钱计算器/接入指南/设计质感包）。
- P2 待办（详见 `docs/site-analysis.md` 第 3 节）：充值档位+赠送、渠道卡片化+健康分、每秘钥预算标签与白名单、预算 webhook 告警、文档站+llms.txt、Anthropic 协议适配（Claude Code 接入）。
- 建议拆解方式：一个 P2 项 = 一个 epic → 2-4 个 feature 分支，各带冒烟断言。

## 9. 常见问题

- **Windows 换行符冲突**：`git config --global core.autocrlf true`，仓库以 LF 为准。
- **测试在别人机器上失败**：冒烟测试端口随机、零外部依赖，先确认 Node 版本 ≥ 18、没有被杀软拦截 127.0.0.1 监听。
- **想复跑浏览器模拟**：见 `tools/sim-browser.mjs` 头部注释（需本机 Chrome + 调试端口 + 完整权限环境）。
