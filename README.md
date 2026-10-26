# R2 Drive v0.1.15

# R2 Drive

**从零构建的 Cloudflare R2 多账号云盘。** 技术栈为 Cloudflare Workers、SQLite-backed Durable Objects、R2、React、TypeScript 和 Vite。项目不复用旧版 `r2-drive-main` 的业务源码。

> 当前版本：`0.1.15`。后续版本在 `0.1.2` 的 TypeScript/Workers 类型兼容修复基础上继续修复本地 Worker 运行与账号/桶管理体验，并新增在界面中创建 R2 桶的功能。仍需在目标 Cloudflare 账号中完成真实集成与故障恢复测试；此代码仓库提供核心 API、上传/分享/迁移、持久化任务和部署配置，但尚不宣称具备经过生产验证的任意旧桶全量导入、冗余备份或跨地域故障转移。

## 设计目标

- 多个 Cloudflare R2 账号/桶统一出现在一个文件目录中。
- 单对象直传；大文件在单个 R2 桶内使用 multipart，支持查询已上传分段并续传。文件级别通过容量策略分散到多个账号/桶，但当前版本不会把同一个逻辑文件的分段条带化分布到多个账号。
- Durable Objects SQLite 持久化目录、容量预占、上传会话、分享和任务状态。
- 跨账号迁移使用持久化任务：复制 → 检查目标长度 → 提交新目录映射 → 删除源对象 → 结清源容量。
- 分享链接、可选密码、到期时间、下载会话次数上限和撤销。
- 管理员会话、PBKDF2 密码派生、AES-GCM 凭据加密、登录限流和操作审计。
- GitHub Actions 类型检查、单元测试、构建和部署预检。

## 架构

```text
React / Vite ── same-origin /api/* ── Cloudflare Worker
                                          ├── DriveCatalog Durable Object (SQLite)
                                          │     ├── 管理员/账号/桶
                                          │     ├── 文件索引/容量账本
                                          │     ├── 上传会话/分段/分享/审计
                                          │     └── 迁移提交/源端清理账本
                                          ├── JobCoordinator Durable Object (SQLite + Alarm)
                                          │     └── 持久化迁移任务与可重试检查点
                                          └── R2 S3-compatible API
                                                ├── 账号 A 的桶
                                                ├── 账号 B 的桶
                                                └── 其他已挂载的桶
```

**一致性规则：** SQLite 和 R2 不是一个跨服务原子事务。系统先将目标对象复制完成并校验，再在目录事务里切换逻辑文件映射，之后才删除源对象。清理失败时记录 `cleanup_pending`，不回滚已提交目标布局；源端容量只在确认源对象删除后结清。任务可以重复调度，因此每一步都应能识别已完成状态。

## 需求

- Node.js 22 LTS 或与当前 Wrangler 要求相匹配的受支持 Node.js 版本。
- npm。
- Cloudflare 账号和 R2 已启用。
- 对已存在的 R2 桶进行读写，需要对应的对象权限；如果要在界面列出并新建 R2 桶，请为连接账号配置具有 **Admin Read & Write** 权限的 R2 API Token。

官方参考：

- [Cloudflare Workers](https://developers.cloudflare.com/workers/)
- [SQLite-backed Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/)
- [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)
- [R2 multipart uploads](https://developers.cloudflare.com/r2/objects/upload-objects/)
- [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/)
- [Wrangler secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

## Cloudflare Workers 的 S3 XML 解析兼容性

AWS SDK v3 在 Wrangler 默认构建条件下会选中浏览器 XML 解析器，该解析器依赖 Workers 环境不提供的 `DOMParser`，线上表现为添加账号时报 `DOMParser is not defined ... Deserialization error`。

**当前方案（预打包）：** `wrangler.jsonc` 通过 `build.command` 调用 `scripts/build-worker.mjs`，用 esbuild 以 `platform: 'neutral'`、`conditions: ['workerd', 'worker', 'import']` 把 `worker/index.ts` 打包为 `dist-worker/index.mjs`，再以 `no_bundle: true` 让 Wrangler 直接上传该产物。因此无论是 `npm run deploy`、GitHub Actions，还是 **Cloudflare Dashboard 的 Workers Git 集成**直接执行 `npx wrangler deploy`，都会自动走同一套构建，不需要在控制台配置 `WRANGLER_BUILD_CONDITIONS` / `WRANGLER_BUILD_PLATFORM`。

- 不要在条件中加入 `node`，也不要改用 `platform: 'node'`：`@smithy/*` 的 `node` 条件指向 CJS 产物，会在 Workers 中出现 `Dynamic require of "node:stream" is not supported`。
- 不要使用 `packages: 'external'`：`no_bundle` 模式下 Wrangler 不会再解析依赖，会报 `No such module "@aws-sdk/client-s3"`。
- 使用 Dashboard Git 集成时，构建命令需生成前端 `dist/`（如 `npm run build`），部署命令保持 `npx wrangler deploy` 即可。

以下为旧方案说明，仅供参考：项目的 `scripts/run-wrangler.mjs` 同时设置 `WRANGLER_BUILD_CONDITIONS=workerd,worker` 与 `WRANGLER_BUILD_PLATFORM=node`。只删除 `browser` 条件是不够的：当 esbuild 平台仍为 `browser` 时，Wrangler 会隐式重新启用该条件，导致 AWS SDK 再次加载依赖 `DOMParser` 的 XML 解析器。请通过 `npm run dev`、`npm run deploy` 启动 Wrangler，启动时应能看到 `[wrangler] build conditions=workerd,worker; platform=node`。项目的 `wrangler.jsonc` 启用了 `nodejs_compat`。如果手动设置环境变量，请不要将构建平台改回 `browser`。

请使用 `npm run dev` 进行本地开发，并使用 `npm run deploy` 发布；CI 部署也调用同一脚本。这个兼容层只修复 XML 响应解析，并不代表已经完成真实 R2 账号的端到端验收。

## 本地开发

```bash
npm install

> **依赖版本说明：** 本项目使用 `@cloudflare/workers-types` `5.20261023.1`。不要将版本写成 `4.20261023.0`；该版本号不存在，安装时会报 `ETARGET`。如果此前执行过失败的安装，可删除根目录下意外生成的 `package-lock.json`（仅限本项目尚未建立正式锁文件时），然后重新运行 `npm install`。
```

复制 `.dev.vars.example` 为 `.dev.vars`，填入强随机值。Linux/macOS 可生成：

```bash
# 生成 32 字节的 Base64 AES-GCM 加密密钥
openssl rand -base64 32
# 生成会话签名密钥
openssl rand -hex 32
# 生成一次性初始化令牌
openssl rand -hex 32
```

`.dev.vars` 示例：

```dotenv
ENCRYPTION_KEY="替换为第一条命令产生的Base64值"
SESSION_SECRET="替换为第二条命令产生的随机值"
SETUP_TOKEN="替换为第三条命令产生的随机值"
APP_ORIGIN="http://127.0.0.1:5173"
```

然后启动：

```bash
npm run dev
```

打开 `http://127.0.0.1:5173`。首次初始化需要 `.dev.vars` 中的 `SETUP_TOKEN`，并创建管理员账号。Worker 本地地址为 `http://127.0.0.1:8787`，Vite 将 `/api` 请求代理到此端口。

其他命令：

```bash
npm run typecheck
npm test
npm run build
npm run check:deploy
npm run clean:local
npm run verify
npm run deploy
```

Vitest 的测试文件位于仓库根目录 `tests/`，而 Vite 应用根目录是 `frontend/`；`vite.config.ts` 已显式配置测试发现路径，避免 `npm test` 报 `No test files found`。

`check:deploy` 只校验部署文件和配置关键项；它不是 Cloudflare 远端部署或真实 R2 集成测试。`npm run verify` 汇总单元测试、生产构建（内含前后端 TypeScript 检查）和部署预检。

`clean:local` 清理本地测试产物：`.wrangler/state`（本地账号、桶、文件记录、本地 R2 对象和追踪数据）、`.wrangler/tmp`、`node_modules/.vite`、`coverage`，以及 `dist` / `dist-worker` 构建产物。它不会删除源码、`.dev.vars`、`.env` 或 `node_modules`。本地开发服务运行时会拒绝执行，请先停止 `npm run dev`。可用参数：`npm run clean:local -- --dry-run` 只预览、`-- --keep-build` 保留构建产物、`-- --force` 忽略端口占用检查。

## R2 凭据与桶管理

在 Cloudflare 控制台的 R2 中创建 S3 API Token，复制 Access Key ID 和 Secret Access Key。界面中录入 Cloudflare Account ID 与凭据后，应用使用 S3-compatible API 发现桶并允许把桶挂载到统一文件空间。

在账号卡片中点击「新建桶」，输入 3–63 位小写字母、数字或连字符组成的名称，即可直接创建 R2 桶。创建成功后，新桶会自动出现在选择列表中；设置应用层管理配额并点击「挂载所选桶」后，才会纳入云盘统一管理。新建桶不会自动公开。

当前应用通过 `ListBuckets` 读取桶列表，并通过 S3 `CreateBucket` 创建桶。Cloudflare R2 创建桶需要 **Admin Read & Write** 权限；仅授予已存在桶对象读写权限的 `Object Read & Write` Token 通常不足以创建新桶。若收到权限错误，请在 Cloudflare R2 API Token 中授予该权限，并用相应的 Access Key ID 和 Secret Access Key 重新连接账号。生产上建议使用专用 R2 Token，并妥善保管凭据。密钥只在 Worker 内加密保存，前端不会收到 Secret Access Key。

每次挂载桶都要设置应用层配额，默认值为 9.8 GiB，较 10 GiB 预留约 200 MiB 安全余量（可按需调整）。挂载后会自动排队执行持久化清单扫描，逐页导入现有对象并统计容量；扫描完成前该桶不会被用于新的上传，以免外部存量未计入时发生容量超卖。目录按 R2 Key 的路径重建，重名文件会在展示名后加上桶名后缀。扫描是挂载时的初始导入，不是持续双向同步；当前版本不会自动清理扫描后由外部系统新增、修改或删除的对象。

## 界面主题与安全审计

右上角的月亮／太阳图标用于切换亮色、暗色模式。首次打开时跟随系统主题，手动选择后会保存在当前浏览器，刷新后仍保留，并在同源标签页之间同步。

安全审计的长文件名、对象 ID 和详情会自动换行，详情按字段分行展示；窄屏使用带字段标签的纵向记录布局，无需横向拖动即可查看完整信息。

## 账号设置

登录后打开侧边栏 **系统 → 账号设置**，可以修改管理员用户名、密码，或同时修改两者。保存时需输入当前密码；新密码留空则只修改用户名。用户名为 3–64 位字母、数字、点、下划线或短横线，新密码为 12–256 个字符。

保存成功后，当前窗口自动更新登录会话和用户名，其他设备的旧会话失效，需要用新的登录信息重新登录。修改记录会写入安全审计，密码继续使用带随机盐的 PBKDF2 哈希保存。

## 默认文件夹

部署后首次访问应用时，会在根目录自动创建 **图片、文档、视频、音频** 四个文件夹，无需先挂载 R2 桶。已有安装升级后也会自动补齐；如果根目录已有同名项目或未结束的同名上传，则保留现有项目并跳过该名称。

该初始化仅执行一次。之后可以正常使用、移动或删除这些文件夹，重启或再次部署不会重复创建，也不会恢复你主动删除的默认文件夹。

## 上传与恢复

- 小文件由浏览器向 R2 发送短期预签名 PUT。
- 达到配置阈值的大文件使用 multipart；浏览器只获得指定对象和分段的短期 URL。
- `GET /api/uploads/:id/parts` 从 R2 查询已完成分段，是断点恢复时的远端事实来源。
- 完成时 Worker 校验分段顺序、大小、对象最终长度，再提交目录和容量。
- 上传失败会保留会话错误信息以便重试；用户主动中止才执行中止 multipart 与释放预占。

R2 的 multipart 限制和每段大小需以官方文档为准。当前默认分段大小为 32 MiB，默认 multipart 阈值为 64 MiB，可在 `wrangler.jsonc` 中修改 `MAX_UPLOAD_PART_SIZE_BYTES`、`MIN_MULTIPART_SIZE_BYTES`。

## 迁移安全语义

1. 在目录事务里为目标桶预占容量，并将文件标为迁移中。
2. JobCoordinator 持久化复制检查点，以有限批次执行每一段的读取和上传。
3. 检查目标对象的总长度后提交新的文件映射。
4. 目录映射提交成功后，任务进入源对象清理阶段。
5. 如果删源或容量结算失败，任务保持 `cleanup_pending`，可手动重试清理，不会把已提交映射改回旧位置。

当前迁移通过固定 32 MiB 范围读取并逐段复制，最终检查目标对象完整长度和每个源 Range 的返回长度；ETag 并不总是文件内容的 MD5，尤其是 multipart，因此它不会被当作通用内容哈希。为避免 Worker 128 MiB 内存限制下对超大迁移分段进行整块缓冲，当前版本把跨账号迁移限制在 10,000 × 32 MiB（约 312.5 GiB）以内；更大的 R2 对象仍可通过浏览器 multipart 上传/下载，但不能在当前版本跨账号迁移。生产级校验还应增加端到端 SHA-256 或使用可信 checksum。

## 分享安全

分享令牌只存哈希，支持可选密码、到期时间、下载会话上限和撤销。未设置下载次数上限时，下载经服务端鉴权后使用短期预签名 URL；已设置次数上限的分享使用一次性短期票据和 Worker 流式网关，在每个下载会话开始时原子扣减次数，并允许该会话在票据有效期内发送 Range 请求。次数按已授权的下载会话开始计数，并不代表完整传输一定成功。普通预签名 URL 在撤销后仍可能有效至其过期，因此保持短 TTL。流式网关会增加 Worker 请求路径和成本。

## Cloudflare 部署

### 1. 创建或确认 Worker 项目

```bash
npm install
npx wrangler login
npx wrangler whoami
```

`wrangler.jsonc` 已声明 Worker 入口、SQLite-backed Durable Object 类和 v1 migration。不要在生产环境删除或随意改名已部署的 Durable Object 类；数据库迁移必须采用向前兼容方式。

### 2. 设置必要的生产 Secrets

```bash
npx wrangler secret put ENCRYPTION_KEY
npx wrangler secret put SESSION_SECRET
npx wrangler secret put SETUP_TOKEN
```

分别粘贴：32 字节 AES 密钥的 Base64 值、至少 32 字符的随机会话签名密钥、至少 24 字符且只用于首次初始化的随机令牌。不要把密钥写入 `wrangler.jsonc`、代码、README 或 GitHub 仓库。

首次部署后打开站点，输入 `SETUP_TOKEN` 创建管理员。初始化完成后请妥善保存初始化令牌；可以在 Cloudflare 控制台旋转或重设该 Secret，但重设它不会重置管理员账户。`ENCRYPTION_KEY` 用于解密已保存的 R2 凭据，丢失或直接更换会导致既有凭据无法解密；在没有密钥迁移工具的当前版本，不要随意更改此密钥。

在 Worker 的「设置 → 变量和机密」中添加文本变量 `APP_ORIGIN`，值只填写完整站点来源，例如 `https://drive.example.com`，不要带引号、`APP_ORIGIN=` 或路径。控制台的值与 `.dev.vars` 文件的写法不同。保存并部署后生效。

如果初始化提示 `The request could not be completed.`，且 Worker 日志包含 `Invalid URL string.`，请检查上述 `APP_ORIGIN` 格式。新版本会直接提示 `INVALID_APP_ORIGIN` 及修正方法；修正后可以重新提交初始化。

如果日志包含 `Pbkdf2 failed: iteration counts above 100000 are not supported (requested 310000)`，请更新代码并重新部署后再次初始化。这是线上密码派生次数限制；Node 和部分本地 workerd 版本允许更高次数，因此本地测试成功并不保证线上支持。新建及修改的管理员密码、分享密码采用 100,000 次 PBKDF2-SHA-256，并在哈希中保存算法和次数。旧版无前缀哈希仍按原来的 310,000 次校验（需要运行时支持），不会自动改写存量密码。回归测试会模拟线上 100,000 次上限。

### 3. R2 CORS 自动配置（v0.1.8）

- 新建 R2 桶后，Worker 会尝试自动写入仅允许当前云盘站点来源的 CORS 规则：`GET`、`HEAD`、`PUT`，允许 `Content-Type`，暴露 `ETag`，预检缓存 3600 秒。
- 挂载已有 R2 桶时，也会自动尝试配置 CORS。如果以前已挂载的桶仍有跨域上传问题，可在「账号与存储桶 → 已挂载存储桶」对应行点击盾牌图标 **自动配置 / 修复 CORS**。
- 自动配置使用已连接的 R2 S3 凭据调用受支持的 `GetBucketCors` / `PutBucketCors` 操作，不需要另外保存 Cloudflare API Token。需要当前凭据有读取并编辑该桶配置的权限；若权限不足，桶仍会创建/挂载，但界面会明确提示 CORS 失败，可以修正 Token 权限后重试。
- 更新时会保留现有 CORS 规则与其他来源的配置，并在前面放置当前站点的精确来源规则。自动规则不会将桶设置为公开，也不会使用通配的 `AllowedOrigins`。
- `APP_ORIGIN` 应配置为云盘实际访问的 origin（仅协议、域名和可选端口，不包含路径），例如 `https://drive.example.com`。本地开发则使用 `.dev.vars.example` 中的本地地址。浏览器上传仍使用预签名 URL；签名所需的请求 Header 需与客户端一致。
- 本地开发通过 `npm run dev` 时，浏览器控制台和分享链接应使用 `http://127.0.0.1:5173`；`http://127.0.0.1:8787` 是 Worker 后端端口，不应作为 Vite 开发模式下新分享链接的页面来源。新版本创建链接时会依据 `APP_ORIGIN` 生成正确地址。

更多规则说明请参见 [Cloudflare R2 CORS 官方文档](https://developers.cloudflare.com/r2/buckets/cors/) 和 [R2 S3 API 兼容列表](https://developers.cloudflare.com/r2/api/s3/api/)。

### 4. 构建并发布

```bash
npm run typecheck
npm test
npm run build
npm run check:deploy
npx wrangler deploy
```

构建后的 `dist/` 由 Worker Static Assets 绑定提供前端文件，并通过 `run_worker_first` 将 `/api/*` 路由交给 Worker。

### 5. GitHub Actions 自动部署（可选）

仓库已包含两个工作流：`.github/workflows/ci.yml` 在 `main`、`master` 分支的推送和 PR 上执行类型检查、测试、生产构建及部署预检；`.github/workflows/deploy.yml` 在 `main` 分支推送或手动触发时，重新执行完整 `npm run verify`，通过后才运行 `wrangler deploy`。

配置方式：

1. 打开 GitHub 仓库 `Settings → Secrets and variables → Actions`。
2. 在 **Repository secrets** 中新增 `CLOUDFLARE_API_TOKEN`。建议创建专用令牌并按 Cloudflare 当前部署文档配置最小权限；Worker、Durable Object migration、Workers Static Assets 和账户访问所需权限需在实际账号中确认。
3. 在 **Repository variables** 中新增 `CLOUDFLARE_ACCOUNT_ID`，值为 Cloudflare Account ID。
4. 将变更推送到 `main`，在 `Actions` 中确认 Deploy workflow 的验证阶段通过，再查看部署结果。

本仓库**不会自动创建 R2 桶、R2 API Token 或生产 Worker Secret**。首次部署前必须先在 Cloudflare 控制台创建生产 Secrets，按本文完成 Worker 初始化。工作流不得输出 Secret 值或 `.dev.vars`。若还未准备生产环境，请勿把未测试的版本推送到 `main`，也可先在分支中只运行 CI。

## 备份、恢复与限制

- Durable Object SQLite 目录索引和 R2 对象数据是不同的数据面，必须分别保护。备份索引不能恢复已删除的 R2 对象。
- 请在真实 Cloudflare 账号中对上传中断、multipart 续传、迁移中断、删源失败、分享撤销和账本对账进行故障注入测试。
- 不能仅靠应用配额替代 R2 本身的服务限制或计费监控。
- 当前版本暂不提供同一逻辑文件跨账号条带化存储、对象冗余/纠删码、跨地域复制、WebDAV/S3 服务端兼容入口、定期存量一致性扫描或自动的加密密钥轮换工具。
- 生产使用前建议设置 R2 生命周期规则清理过期 multipart 上传，并按 Cloudflare 官方文档确认该规则与应用主动清理逻辑不会冲突。

## 安全检查清单

- [ ] 三个生产 Secret 均已设置并备份加密密钥。
- [ ] `SETUP_TOKEN` 为强随机值，初始管理员已创建。
- [ ] R2 Token 使用专用凭据和必要桶权限。
- [ ] R2 CORS 自动配置成功，且只允许实际站点域名（在「账号与存储桶」中可重试）。
- [ ] 所有真实数据完成备份/恢复演练。
- [ ] CI、测试、生产构建和 Cloudflare 预发测试全部通过。
- [ ] 对迁移、删除和索引清理进行了真实故障注入。


## AWS SDK XML 解析与 Wrangler

见上文「Cloudflare Workers 的 S3 XML 解析兼容性」。Worker 现在由 `scripts/build-worker.mjs` 预打包，部署方式无关（本地、GitHub Actions、Dashboard Git 集成均生效）。生产 Worker 不引入 DOM polyfill，也不需要 `@xmldom/xmldom` 依赖。

## v0.1.11 操作说明

- **分享历史：** 在“分享链接”页可重新复制/打开当前版本创建的链接；“清空分享历史”会删除全部分享记录，并使这些分享链接立即失效。旧版本没有加密保存令牌的历史链接无法从哈希还原，需要重新创建分享。
- **传输记录：** “传输任务”页保留最近 300 条上传会话和下载发起记录。浏览器直接从 R2 下载时，应用无法获知客户端最终是否完整接收，因此下载记录显示“已发起（结果未确认）”。
- **文件管理：** 支持勾选项目、批量移动到文件夹、预览与查看详情。删除会先移入回收站；可恢复项目，或在回收站永久删除。对文件夹执行永久删除会连同其子文件和对应 R2 对象一起删除，请确认后再操作。
- **刷新反馈：** 刷新按钮会显示刷新中、已刷新或刷新失败。
- **升级：** v0.1.11 会在 Durable Objects SQLite 中增量添加 `files.deleted_at` 和 `shares.token_ciphertext` 等字段，不要清空 Durable Object 数据。

## 文件内容预览

点击文件名（或网格中的文件卡片）直接预览内容；点击操作栏的眼睛图标查看文件类型、大小、存储桶等详细信息。

- **图片 / 视频 / 音乐：** 预览底部可点击“上一个 / 下一个”，按当前目录的筛选和排序切换同类文件。切换或关闭预览时停止当前播放。

- **TXT / Markdown / JSON / 日志等文本：** 自动识别 UTF-8、带 BOM 的 UTF-16，兼容 GBK / GB18030 中文。若仍有乱码，可在预览工具栏手动切换编码（包含 Big5）。文本按原文显示，不执行 HTML 或脚本。
- **CSV / TSV：** 以表格显示，支持切换编码、分隔符和原文视图，保留编号前导零、带引号的逗号及单元格内换行。
- **PDF：** 浏览器内分页预览、翻页与缩放。所需字体、中文字符映射及解析资源随应用部署。
- **DOCX：** 显示正文、标题、列表、表格和内嵌图片；复杂排版以下载后的原文档为准。旧版 `.doc`、表格 `.xlsx` 和演示文稿 `.pptx` 暂需下载查看。

文本 / CSV 预览上限为 5 MB，DOCX 为 20 MB，PDF 为 50 MB。文本最多显示 200,000 个字符，CSV 最多显示 500 行、100 列；超出时会提示下载查看完整内容。读取失败可点击“重新加载”；如提示 CORS，请在“账号与存储桶”中为对应桶修复 CORS。


## v0.1.13 更新

- 新建 R2 桶表单输入框与创建按钮对齐。
- 文件删除时可选择移入回收站或永久删除。
- 文件管理增加按类型分类查看及数量统计。

## v0.1.15 月度 R2 A/B 类请求用量保护

- 每个已连接的 Cloudflare 账号可单独配置 Cloudflare Account Analytics API Token。该 Token 只需要对应账号的 **Account Analytics: Read** 权限；它与 R2 S3 Access Key / Secret Access Key 分开，提交后使用 Worker 的 AES-GCM 加密密钥加密保存。
- 保护按 **Cloudflare Account ID 聚合**，该账号下所有桶共用 A/B 类请求额度。Cloudflare 标准存储免费额度目前为 A 类 1,000,000 次、B 类 10,000,000 次/月；Infrequent Access 不适用这组免费额度。参考 [R2 定价](https://developers.cloudflare.com/r2/pricing/) 和 [R2 Metrics / Analytics](https://developers.cloudflare.com/r2/platform/metrics-analytics/)。
- 在「账号与存储桶」中打开「用量保护」，输入只读 Analytics Token，并设置 UTC 周期起始日。默认每月 1 日；如果 Cloudflare 用量面板显示的周期是每月 8 日到次月 8 日，请设为 `8`。账单周期要以你账号面板显示为准。创建 Token 时进入 Cloudflare 控制台「头像 / My Profile → API Tokens → Create Token → Custom token」，只授予该账号的 **Account Analytics: Read** 权限，不需要 Edit、R2 管理权限或 Zone 权限。
- Worker 最长每 3 分钟刷新一次 Analytics，并在任一类达到免费额度的 95% 时暂停该账号由 R2 Drive 新发起的 R2 操作，为统计延迟留出缓冲。若无法验证用量，则保护启用时会按 fail-closed 方式暂时阻止操作，直到 Analytics 查询恢复或管理员关闭保护。
- 已知限制：Cloudflare Analytics 为聚合统计，不是逐请求同步账本；达到阈值前可能存在统计延迟和已发出的并发请求。保护只管 R2 Drive Worker 和后台任务发起的新操作，不能拦截其他客户端、Cloudflare 控制台操作或已签发且尚未过期的预签名 URL。删除、取消分段上传等恢复性清理会允许继续执行，避免残留上传或迁移任务。

## v0.1.14 更新

- **上传历史：** 可清理单条已完成、已取消或失败的上传会话，也可批量清理所有已结束的上传记录。此操作只清理会话记录，不删除 R2 上的文件；仍在上传、校验或取消流程中的会话会被保护。
- **下载历史：** 支持单条删除或清空下载历史，不影响实际 R2 对象。
- **后台任务：** 支持清理单条或批量清理已完成/失败的任务记录。运行中、等待重试以及待清理任务不能被删除，以免破坏迁移恢复能力。
- 所有历史清理入口都会要求确认；成功后自动刷新列表并显示清理数量。关键清理操作会写入安全审计。
