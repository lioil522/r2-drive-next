# 安全整改与验证记录

> 状态：自动化验证已通过；staging 环境已实际部署并完成浏览器端预览验收（见「staging 部署与预览验收」）；真实 Cloudflare 边缘的请求头行为（`CF-Connecting-IP` 注入、伪造 `X-Forwarded-For` 限流）仍待独立验证。此文件区分三层证据：本地单元测试、浏览器端验收、真实边缘验收。

## 本次实施的代码变化

### 1. 并发登录限流采用原子预留

- 登录请求先调用 Durable Object 的 `/auth/rate/reserve`，在 SQLite 同步事务中检查 `failures + in_flight` 并预留一个验证槽位，再执行 PBKDF2 密码验证。
- 失败时 `/auth/rate/failure` 原子地释放预留并增加失败次数；成功时 `/auth/rate/success` 释放当前槽位并重置失败计数。
- 如果记录读取或密码验证异常，Worker 使用 `/auth/rate/release` 尽力释放预留，避免异常请求长期占用槽位。
- 对已有 `auth_attempts` 表通过 `ensureColumn` 添加 `in_flight`，属于增量、带默认值的 schema 变更。
- 新增集成测试，验证同一客户端的 16 个并发错误登录中，最多 8 个进入密码验证，其余应被限流，并检查预留数在结束后归零。

## CORS 路径审计结论

目前 `/api/accounts/:id/remote-buckets` 的 POST、`/api/buckets` 的 POST，以及 `/api/buckets/:id/cors` 的 POST 都位于管理员认证之后、统一非 GET Origin 检查之后，才会进入 R2/CORS 操作。`assertSafeOrigin` 在 `APP_ORIGIN` 未配置时使用请求 URL 的 origin 作为期望值；缺少 Origin 时不会直接信任任意 Origin，而 `resolveCorsOrigin` 会回退到请求 URL 的 origin。

因此，现有源码不足以支持“未配置 APP_ORIGIN 即可通过不可信 Origin 写入 CORS”这一结论。本次不做无证据的 CORS 行为修改；已新增 Worker 级测试，验证以上三条 mutation 路径在 `APP_ORIGIN` 已配置和未配置时都会拒绝不可信 Origin，且不会触发 CORS/桶创建副作用，并验证已配置的合法 Origin 可进入显式 CORS handler。

生产环境仍建议显式配置 `APP_ORIGIN`，使网站来源定义稳定，避免不同部署入口造成生成绝对 URL 的来源歧义。

## 分享票据并发

- 现有 `redeemShareTicket` 已在 `transactionSync` 中读取票据、检查 `used_at`、标记已使用并增加下载计数。
- 新增并发集成测试：同一限次分享票据发起 12 个非 Range 并发兑换，预期仅 1 个响应成功、其余返回不可用，下载计数仅增加 1。
- 此并发测试已实际运行通过：12 个并发非 Range 兑换中仅 1 个成功、其余 11 个返回不可用，下载计数仅增加 1，验证了运行时和测试 SQLite shim 下的并发行为。

## 来源 IP 头处理（已实施最小修复）

### 代码读取位置与用途

`CF-Connecting-IP` 与 `X-Forwarded-For` 在项目源码中仅有两处读取，均位于 `worker/index.ts` 的 Worker 边缘入口请求处理路径，用途完全一致——生成登录/凭据修改限流的客户端标识：

| 位置 | 路由 | 读取逻辑 | 用途 |
|---|---|---|---|
| `worker/index.ts`（登录） | `POST /api/auth/login` | 经 `resolveClientKey(request, env)` | 生成 `clientKey`，用于 `/auth/rate/reserve` 并发登录限流 |
| `worker/index.ts`（凭据修改） | `PATCH /api/auth/credentials` | 经 `resolveClientKey(request, env)` | 生成 `clientKey`，用于 `/auth/rate/check` 凭据修改限流 |

两处现共用同一个 `resolveClientKey` 函数，消除了此前两处各自内联、可能分歧的实现。

关键架构事实：内部对 Durable Object 的调用经 `internalFetch`/`internalJson`（`worker/index.ts`）直接 `catalog(env).fetch(...)`，**不经过** `handleApi` 的 IP 读取逻辑。因此 Worker 子请求（subrequest）的头行为不会影响这两处限流 key 的取值；限流 key 始终来自进入 Worker 的原始边缘请求。

### 已实施的修复（经批准）

- 提取共用的可信客户端身份解析逻辑（`isTrustedClientIp` / `resolveTrustedClientIp` / `isDevelopmentEnv` / `resolveClientKey`）。
- 生产身份解析**只信任格式有效的 `CF-Connecting-IP`**（严格校验 IPv4 四段 0–255 或 IPv6 字面量，拒绝端口、括号、区号、空白等）。
- 缺失或格式无效的 `CF-Connecting-IP` 时，**不再信任 `X-Forwarded-For` 的首值作为客户端身份**，而是在 PBKDF2 密码验证之前直接进入失败路径，返回 `503 TRUSTED_CLIENT_IP_UNAVAILABLE`。
- 新增服务端环境绑定 `APP_RUNTIME_ENV`（`development` / `production`）。仅当显式为 `development` 时才允许本地回退到 `X-Forwarded-For`；缺失、`production` 或任何未知值一律按生产 fail-closed 处理。环境标识由服务端绑定控制，不接受客户端请求参数 / Cookie / 请求头控制。
- 本地 Wrangler 开发通过 `.dev.vars`（被 `.gitignore` 忽略）设置 `APP_RUNTIME_ENV=development`，示例见 `.dev.vars.example`。

### 信任边界分析（结合 Cloudflare 官方文档）

- `CF-Connecting-IP` 由 Cloudflare 边缘节点注入，仅发往源站；**客户端发起的直接请求无法伪造或覆盖此头**。
- 但存在三类例外，需在目标 Zone 配置层面确认：
  1. **Worker 子请求**：同 zone 子请求中该头反映可被脚本篡改的 `x-real-ip`；跨 zone 子请求被替换为 Worker 自身 IP；非 Cloudflare 目标子请求则完全由 Worker 脚本控制。本项目限流 key 读取发生在边缘入口、不经过子请求，故不直接受此影响，但若未来把限流迁移到子请求链中需重新评估。
  2. **Managed Transforms「移除访客 IP 头」**：若启用，`CF-Connecting-IP` 可能被移除，此时生产环境将 fail-closed 返回 503（而非回退到可伪造的 `X-Forwarded-For`），需管理员确保生产未启用该移除规则。
  3. **多层代理 / 非 Cloudflare 入口**：若存在 Cloudflare 之前的自建代理，`CF-Connecting-IP` 反映的是 Cloudflare 观察到的入口地址；缺失时同样 fail-closed。

### 结论与状态

- **代码路径核查与修复：已完成并通过测试。** 两处路由现共用 `resolveClientKey`，生产环境仅信任格式有效的 `CF-Connecting-IP`，缺失/无效时在 PBKDF2 前 fail-closed。
- **Zone 静态配置核查：已完成并通过（管理员确认）。** 目标 Zone 的请求头相关静态配置已逐项核实：
  1. 「Remove visitor IP headers」Managed Transform **已禁用**（不会移除 `CF-Connecting-IP`）。
  2. **未发现**自定义请求头转换规则或 Snippets 覆盖/移除 `CF-Connecting-IP`。
  3. Pseudo IPv4 **为 Off**（不会把访客 IP 改写为伪 IPv4）。
  4. 计划使用**自定义域名**作为生产入口（非 `*.workers.dev` 裸域）。
- **运行时请求头行为验证：待独立 staging 环境。** 上述 Zone 静态配置已核实，但生产 Worker 的**实际请求头行为**（`CF-Connecting-IP` 是否确实由边缘注入、`APP_RUNTIME_ENV` 是否已按生产设置）尚未在真实 Cloudflare 边缘验证。计划通过独立 staging 环境（复用同一 Zone、`APP_RUNTIME_ENV=production` 模拟生产）实测确认后，再据此对生产做最终核实。

参考：
- https://developers.cloudflare.com/fundamentals/reference/http-request-headers/
- https://developers.cloudflare.com/support/troubleshooting/restoring-visitor-ips/restoring-original-visitor-ips/

### 可信客户端 IP 测试（已随修复更新并运行通过）

`tests/integration/auth.test.ts` 的「trusted client IP resolution for login rate limiting」describe 块，直接构造请求以精确控制 `CF-Connecting-IP` 与 `X-Forwarded-For`，并断言 `auth_attempts.client_key` 的实际取值与 503 失败路径。修复后的行为与测试结果如下：

| 场景 | 实际行为 | 测试结果 |
|---|---|---|
| 有效 `CF-Connecting-IP` + 客户端伪造 `X-Forwarded-For` | 优先用 `CF-Connecting-IP`，忽略伪造的 `X-Forwarded-For` | 通过（安全） |
| 缺 `CF-Connecting-IP` + `X-Forwarded-For` 单值 | 返回 503，不生成限流身份，不执行密码验证 | 通过（fail-closed） |
| 缺 `CF-Connecting-IP` + `X-Forwarded-For` 多值 | 返回 503，不生成限流身份 | 通过（fail-closed） |
| 两个头都缺失 | 返回 503 | 通过（fail-closed） |
| 格式无效的 `CF-Connecting-IP`（非 IP、越界、带端口/括号） | 返回 503，不信任该值 | 通过（fail-closed） |
| 不同伪造 `X-Forwarded-For` 值 | 每个都返回 503，不产生任何限流 key（无法绕过） | 通过（**修复绕过风险**） |
| `APP_RUNTIME_ENV=development` 缺 `CF-Connecting-IP` | 回退到 `X-Forwarded-For` 首值（仅本地开发） | 通过 |
| `APP_RUNTIME_ENV=staging`（未知值） | 按生产 fail-closed，返回 503 | 通过 |
| 凭据修改路由缺 `CF-Connecting-IP` | 同样 503 fail-closed | 通过 |

**结论：** 修复后，生产环境（`APP_RUNTIME_ENV` 缺失或为 `production`/未知值）在缺少或无法验证 `CF-Connecting-IP` 时，于 PBKDF2 密码验证之前 fail-closed 返回 503，彻底消除「伪造 `X-Forwarded-For` 绕过限流」与「共享首地址错误合并」两个风险。仅显式 `development` 环境保留本地回退，且该回退由服务端绑定控制、不可由客户端请求影响。

**部署依赖（Zone 静态配置已确认，运行时待 staging 验证）：** 生产环境必须在 Cloudflare Worker Variables 中设置 `APP_RUNTIME_ENV=production`（或保持未设置以默认 fail-closed），并确认 Git 部署不会因变量缺失而意外进入开发模式。「Remove visitor IP headers」Managed Transform 已确认禁用、无自定义头规则/Snippets、Pseudo IPv4 Off、生产入口计划使用自定义域名。上述请求头行为将在独立 staging 环境实测确认后，再对生产做最终核实。

## 安全响应头与预览兼容性

- 新增 Worker 响应头的回归检查，验证 CSP、`X-Content-Type-Options`、`X-Frame-Options` 和 `Referrer-Policy` 在 API 响应上存在，并已实际运行通过。
- 这些测试只能证明头部被设置，不能证明 CSP 在真实浏览器的 PDF/DOCX/图片/音视频预览路径上没有阻断合法资源。

### CSP 策略与预览路径静态核查（本轮已完成）

CSP 策略在 `worker/index.ts:1160`（`withSecurityHeaders`）设置，实际内容：

```
default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none';
form-action 'self';
img-src 'self' data: blob: https://*.r2.cloudflarestorage.com;
media-src 'self' blob: https://*.r2.cloudflarestorage.com;
frame-src 'self' https://*.r2.cloudflarestorage.com;
style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self';
font-src 'self' data:
```

前端预览路径与 CSP 的对应关系（逐类核对，未发现明显缺口）：

| 预览类型 | 组件 | 数据来源 | 涉及的 CSP 指令 | 静态判断 |
|---|---|---|---|---|
| 图片 | `FilePreview.tsx` `<img>` | R2 预签名直连 URL | `img-src ... https://*.r2.cloudflarestorage.com` | 已放行 |
| 视频 | `FilePreview.tsx` `<video>` | R2 预签名直连 URL | `media-src ... https://*.r2.cloudflarestorage.com` | 已放行 |
| 音频 | `FilePreview.tsx` `<audio>` | R2 预签名直连 URL | `media-src ... https://*.r2.cloudflarestorage.com` | 已放行 |
| PDF | `PdfPreview.tsx`（pdfjs-dist） | Worker 网关同源拉取字节 | `connect-src 'self'`、`script-src 'self'`（worker 经 `?url` 同源加载）、`font-src 'self' data:`、`img-src data: blob:` | 已放行 |
| DOCX | `DocxPreview.tsx`（mammoth + DOMPurify） | Worker 网关同源拉取字节 | `connect-src 'self'`；内嵌 sandbox iframe 自带独立 CSP（`default-src 'none'; img-src data:; style-src 'unsafe-inline'`） | 已放行 |
| 文本/CSV | `TextPreview.tsx` | Worker 网关同源拉取字节 | `connect-src 'self'` | 已放行 |

静态核查结论：CSP 已为 R2 直连媒体、同源字节拉取、PDF 字体/Worker、DOCX 隔离 iframe 逐项放行，未发现需要在代码层面放宽 CSP 的缺口。前端 HTML 无 meta CSP，vite 配置无额外 CSP 注入，唯一前端侧 CSP 是 DOCX iframe 的 sandbox 内嵌策略（隔离良好）。

### 浏览器级验证（本轮已安装 Playwright + 复用系统 Chrome 实测）

本轮安装 Playwright（`--no-save`，未改动 `package.json`/`package-lock.json`），复用系统已安装的 Chrome（`channel: 'chrome'`），在本地启动 Worker（wrangler dev，端口 8787），并在 `.dev.vars`（被 Git 忽略）中显式设置 `APP_RUNTIME_ENV=development` 后实测。前端 CSP 验证在 Worker 8787 直接服务 `dist/` 时完成——`wrangler dev` 会解析 `_headers` 文件并为静态资源附加 CSP（Vite 的 5173 开发服务器不会应用 `_headers`）。

**登录流程实测（通过）：**
- 首次初始化：`POST /api/setup` 返回 201，创建管理员成功。
- 浏览器打开前端、填写用户名/密码、点击「进入我的空间」，成功进入文件空间页面。
- 控制台 CSP 违规计数为 0；仅有的两个 `401` 是登录前访问 `/api/auth/me` 的正常未授权响应，非 CSP 阻断。

**关键架构发现与修复（本轮确证并解决）：**
- `wrangler.jsonc` 配置 `assets.run_worker_first: ["/api/*"]`，因此前端 HTML 与静态资源（`/assets/*.js`、`/assets/*.css` 等）由 Cloudflare ASSETS 直接服务，**不经过 Worker 的 `withSecurityHeaders`**，原本不带 `content-security-policy` 响应头。
- 修复：新增 `frontend/public/_headers`（Cloudflare Static Assets 的原生自定义头文件），由 Vite 在构建时复制到 `dist/`（`assets.directory`），为 `/*` 路径下的 HTML 与静态资源附加 CSP，与 Worker 对 `/api/*` 的 `withSecurityHeaders` 形成互补，**无需将静态资源改成 Worker-first**。
- 实测证据：`wrangler dev` 启动日志显示 `✨ Parsed 1 valid header rule`；`http://127.0.0.1:8787/`（HTML）、`/theme.js`、`/assets/index-*.js`、`/assets/pdf.worker.min-*.mjs` 均返回新增的 `_headers` CSP，`/api/health` 返回 Worker 的 API CSP。

**前端 CSP 策略（`_headers`，区别于 API CSP）：**
```
default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none';
form-action 'self';
script-src 'self'; worker-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob: https://*.r2.cloudflarestorage.com;
media-src 'self' blob: https://*.r2.cloudflarestorage.com;
connect-src 'self' https://*.r2.cloudflarestorage.com;
font-src 'self' data:;
frame-src 'self';
```
策略依据（frontend/src 实际资源需求，非照抄 API CSP）：`script-src 'self'`（所有脚本同源，无内联脚本故不含 `unsafe-inline`/`unsafe-eval`）；`worker-src 'self'`（PDF.js 经 `?url` 引入同源 `.mjs` 模块 Worker）；`style-src 'unsafe-inline'`（React 元素内联 `style` 属性，由 `style-src-attr` 回退到 `style-src`）；`img-src data:`（DOCX 内嵌 `data:image/...;base64`）；`connect-src`/`media-src`/`img-src` 放行 `https://*.r2.cloudflarestorage.com`（R2 预签名直连）；`font-src 'self' data:`（Vite 字体 + PDF.js `standard_fonts`）。

**登录与文件页面实测（通过）：**
- 管理员已初始化，Playwright + Chrome 打开前端、填写用户名/密码、点击「进入我的空间」，成功进入文件空间页面（侧栏、退出登录按钮、欢迎内容均渲染）。
- 控制台 CSP 违规计数为 0；仅有的 `401` 是登录前访问 `/api/auth/me` 的正常未授权响应，非 CSP 阻断。

**PDF/DOCX/图片/音频/视频预览端到端验证：已在 staging 环境完成（用户确认）。**

- 本地 `.dev.vars` 无真实 R2 账号凭据，无法在本地触发真实文件预览；该项已改在**已部署的 staging 环境**（含独立 R2 测试桶，见下文「staging 部署与预览验收」）完成端到端浏览器验证。
- 用户确认：PDF、DOCX、图片、音频、视频、TXT、CSV 七类文件的预览均正常渲染/播放，无 CSP 阻断；基础文件操作（上传、清单扫描、打开预览等）正常。
- 前端 CSP 验收：当前测试页面及操作中 CSP 违规事件为 **0**，控制台**无 CSP 错误**。
- 此前「环境阻塞」描述已由 staging 环境解除。

## 本地验证结果（2026-10-27）

以下为在 Node.js v24.15.0 环境下实际运行的结果。

| 命令/检查 | 结果 | 说明 |
|---|---|---|
| `npm ci` | PASS | 依赖按锁文件完整安装 |
| Vitest 版本 | 4.1.12 | 已升级至 4.1.12 |
| `npm audit` | PASS | 0 vulnerabilities |
| `npm run typecheck` | PASS | 无类型错误 |
| `npm test`（vitest run） | PASS | 21 个测试文件 / 237 个测试全部通过 |
| `npm run build` | PASS | 生产构建成功 |
| `npm run check:deploy` | PASS（预检） | 返回 `Deployment preflight: PASS`；仅为部署配置静态预检，非真实 Cloudflare 部署测试 |
| 并发登录限流测试 | PASS | 16 并发错误登录 → 8×401 / 8×429，`in_flight=0`、`blocked_until>now` |
| CORS 逐路由 Origin 测试 | PASS | 三条 mutation 路径可信/不可信 Origin 均验证认证 + 桶配置副作用 |
| 限次分享票据并发兑换测试 | PASS | 12 并发 → 1×200 / 11×404，下载计数=1 |
| 本轮补充的 3 个测试 | PASS | 成功登录释放预留、异常路径释放预留、Range 票据幂等均通过 |

### 本轮补充的测试（2026-10-27）

在原计划已存在的测试之外，本轮针对任务要求补足三处真实缺口：

1. **并发正确密码登录释放预留**（`auth.test.ts`）：8 个并发正确密码登录，验证 `in_flight` 归零、失败计数重置、后续登录不被突发限流。
2. **异常路径释放预留**（`auth.test.ts`）：模拟 `/auth/record` 读取抛异常，验证 Worker `finally` 块释放预留，`in_flight=0`、`failures=0`，且客户端不被永久锁定。
3. **Range 票据幂等**（`share-folder.test.ts`）：Range 请求复用已兑换票据不重复增加下载计数，非 Range 重放同一票据仍返回 404。

以上测试均通过，且断言直接校验持久化状态（`auth_attempts` 的 `in_flight`/`failures`、`shares.downloads`），非仅校验 HTTP 状态码。

## staging 部署与预览验收（用户确认，2026-10-28）

- **staging Worker 已实际部署**，本次部署版本 ID：`54d47e29-4c8c-4206-b003-f0b6d1fd7e82`。入口为 workers.dev：`https://r2-drive-next-staging.yinjiagang1-d4a.workers.dev`。
- **Cloudflare Access 已保存并生效**：未授权访问已确认被拦截。
- **独立 R2 测试桶已准备**（预配置 CORS，仅限测试用途，不复用生产桶）。
- **文件预览与基础操作验收（浏览器端）**：PDF、DOCX、图片、音频、视频、TXT、CSV 七类预览均通过；基础文件操作（上传、清单扫描、打开预览等）正常。
- **前端 CSP 验收**：CSP 违规事件为 0，控制台无 CSP 错误。
- **尚未验证（需独立证据，不得标记为通过）**：真实 Cloudflare 边缘的 `CF-Connecting-IP` 注入行为、伪造 `X-Forwarded-For` 是否仍共享真实边缘 IP 的限流身份、以及 `APP_RUNTIME_ENV=production` 下的登录/凭据修改 fail-closed 行为——这些专项测试尚未在 staging 上实际运行，仍保持未验证。

## 验收门槛

在下列项目全部完成之前，安全阶段保持“待完成外部验证”，不进入后续整改阶段：

- [x] `npm ci` 在 Node.js v24.15.0 环境成功，依赖按锁文件完整安装。
- [x] Vitest 已升级至 4.1.12。
- [x] `npm audit` 返回 0 vulnerabilities。
- [x] `npm run typecheck` 通过。
- [x] `npm test` 通过：19 个测试文件、158 个测试全部通过。
- [x] `npm run build` 通过。
- [x] `npm run check:deploy` 返回 Deployment preflight: PASS（仅为部署配置静态预检，非真实 Cloudflare 部署测试）。
- [x] 并发登录测试通过，确认 8 个槽位上限、限流响应及 `in_flight=0`。
- [x] CORS Worker 级测试全部通过。
- [x] 限次分享票据并发兑换测试通过。
- [x] 本轮补充：并发正确密码登录释放预留、异常路径释放预留、Range 票据幂等测试通过。
- [x] 本轮实施：可信客户端 IP 解析修复（生产仅信任格式有效的 `CF-Connecting-IP`，缺失/无效时 fail-closed），对应 9 项测试通过（含伪造 `X-Forwarded-For` 无法绕过、格式无效拒绝、development 回退、未知环境值 fail-closed、凭据修改路由同规则）。
- [x] 本轮实施：新增 `frontend/public/_headers` 为前端 HTML 与静态资源附加 CSP（与 Worker 的 `/api/*` CSP 互补），对应 8 项单元测试通过（`tests/unit/headers.test.ts`），并确证 `wrangler dev` 解析 1 条有效头规则、HTML/静态资源/PDF worker 均返回该 CSP。
- [x] 本轮实施：Playwright + Chrome 实测登录与文件页面（CSP 违规 0），验证新前端 CSP 不阻断应用自身脚本/样式/主题。
- [x] 本轮核实：目标 Zone 请求头静态配置已确认——「Remove visitor IP headers」Managed Transform 已禁用、未发现自定义头转换规则/Snippets、Pseudo IPv4 Off、生产入口计划使用自定义域名（见「来源 IP 头处理 → 结论与状态」）。
- [x] staging 环境已实际部署（版本 `54d47e29-4c8c-4206-b003-f0b6d1fd7e82`，workers.dev 入口 `https://r2-drive-next-staging.yinjiagang1-d4a.workers.dev`），Cloudflare Access 已生效（未授权访问被拦截），独立 R2 测试桶已准备。
- [ ] 在已部署的 staging 环境运行真实 Cloudflare 边缘的 `CF-Connecting-IP` 注入行为与 `APP_RUNTIME_ENV=production` 下的登录/凭据修改 fail-closed 专项测试（含伪造 `X-Forwarded-For` 连续限流断言）。staging 已部署，但该专项测试尚未实际运行，此门槛完成前生产请求头行为仍标记为未验证。
- [x] 使用真实浏览器验证 PDF、DOCX、图片、音频、视频、TXT、CSV 预览兼容性：已在已部署的 staging 环境（含独立 R2 测试桶）完成端到端验证，七类预览与基础文件操作均正常，CSP 违规事件为 0、控制台无 CSP 错误（用户确认）。

剩余未闭环项：仅剩 ① staging 环境下的真实请求头行为专项测试（`CF-Connecting-IP` 注入、伪造 `X-Forwarded-For` 限流身份、`APP_RUNTIME_ENV=production` fail-closed）——staging 已部署，但该专项测试尚未实际运行。预览类端到端验收（②）已由 staging 环境完成并确认通过。真实请求头行为专项测试闭环并经审阅前，安全阶段的「真实边缘验收」部分仍标记为未完成。

本轮已实施经批准的 IP 限流可信客户端身份修复（含 `APP_RUNTIME_ENV` 环境标识）与前端静态资源 CSP 修复（`_headers`），完成登录/文件页面的真实浏览器 CSP 验证，核实 Zone 请求头静态配置，并完成 staging 环境部署与浏览器端预览验收（版本 `54d47e29-4c8c-4206-b003-f0b6d1fd7e82`、Access 生效、七类预览通过）。生产资源、生产 Secret 与生产数据全程未改动；真实边缘请求头行为专项测试尚未运行。生产部署、真实 R2 对象删除、不可逆数据迁移和 Secret 修改不属于本次本地代码修改范围。
