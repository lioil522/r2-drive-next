# Staging 验证环境规划与执行记录

> 状态：staging 已实际部署并完成浏览器端预览验收（见 §15 执行结果）；真实 Cloudflare 边缘的 `CF-Connecting-IP` 注入与 `APP_RUNTIME_ENV=production` fail-closed 专项测试仍未运行（见 §10）。
>
> **边界**：staging 与生产完全隔离；不创建/修改生产资源；不修改生产 Secret。

## 1. 已确认的 Zone 静态配置证据（保持通过）

- 「Remove visitor IP headers」Managed Transform **已禁用**。
- 未发现自定义请求头转换规则或 Snippets。
- Pseudo IPv4 **为 Off**。
- 计划使用**自定义域名**作为生产入口。

这些静态配置已核实并标记通过（见 `SECURITY-VERIFICATION.md`）。**生产 Worker 的实际请求头行为**（`CF-Connecting-IP` 是否确实注入、`APP_RUNTIME_ENV` 是否已按生产设置）仍未验证，由 staging 环境解决第一项。

## 2. 架构事实（决定隔离方式）

1. **R2 无 wrangler binding**：R2 完全通过 AWS SDK v3（`@aws-sdk/client-s3`）运行时访问，凭据在界面录入、AES-GCM 加密保存于 Durable Object SQLite，`wrangler.jsonc` 无 `r2_buckets`。→ staging 的 R2 隔离 = 录入门独立测试桶/测试账号。
2. **Durable Objects 按 Worker 隔离**：DO namespace 以「Worker 脚本 + 类名」为单位，`r2-drive-next-staging` 与 `r2-drive-next` 是不同脚本，即使 `class_name` 相同，SQLite 数据也完全隔离。`migrations` 需单独应用到 staging。
3. **构建一致性**：`build.command` 为 `node scripts/build-worker.mjs`（生成 `dist-worker/index.mjs`）；前端 `dist/` 由 `npm run build` 的 `vite build` 生成。本地、GitHub Actions、Dashboard Git 集成都走同一套构建，staging 复用同一产物。
4. **迁移历史（本轮已核对）**：`wrangler.jsonc` 顶层 `migrations` **仅有一个 `v1`**（`new_sqlite_classes: ["DriveCatalog", "JobCoordinator"]`）。之后所有 schema 变更（`files.deleted_at`、`shares.token_ciphertext`、`accounts.analytics_token_ciphertext`、`auth_attempts.in_flight` 等）都通过 `worker/durable-objects/drive-catalog.ts` 的 `ensureColumn` 在**运行时增量**添加，不产生新的 wrangler migration tag。→ staging 使用**同一 `v1` tag**（全新 namespace 从 v1 创建 DO 类），不编造 v2/v3。

## 3. Wrangler environments 继承语义（本轮已核对官方文档）

- **`vars` 不可继承**：bindings 类型键必须在每个 environment **完整重声明**，不能只补 `APP_RUNTIME_ENV` 就指望其余 5 个默认 var 自动继承。
- **`durable_objects`（binding）不可继承**：必须在 staging **完整重声明** `CATALOG`/`JOBS` 两个 binding。staging 的 binding 指向 **staging 自身 Worker 的 DO**（同名 binding + 同名 class，但因是不同脚本而 namespace 独立），**不指向生产 Worker**。
- **`migrations`（类生命周期）可继承**：但 staging 需在独立 namespace 应用，故显式声明 `v1`（与顶层一致，已核对迁移历史）。
- **`assets`、`build`、`compatibility_*`、`main`、`no_bundle`、`routes`、`workers_dev` 可继承**：无需在 staging 重复声明（`routes`/`workers_dev` 除外，见 §4）。

## 4. staging 方案：完整 `env.staging` 配置（历史建议 diff）

> 下方为方案 A（自定义域名）的历史建议；**最终采用方案 B（workers.dev）**，已落盘到 `wrangler.jsonc` 并部署（见本文件末尾「最终决策」与 §15）。

已核对顶层迁移历史只有 `v1`，故 staging 迁移也只需 `v1`。方案 A 的历史建议 diff（仅供参考）：

```jsonc
{
  // ...顶层保持 production 默认配置不变（name、main、no_bundle、build、
  // compatibility_*、assets、durable_objects、migrations、vars）...
  "env": {
    "staging": {
      "name": "r2-drive-next-staging",
      // 自定义域名入口：staging.drive.example.com 与生产同在 drive.example.com Zone，
      // 从而复用同一 Zone 的边缘头行为；custom_domain 关联到 staging Worker。
      "routes": [
        { "pattern": "staging.drive.example.com", "custom_domain": true }
      ],
      // 显式关闭 workers.dev 子域，避免与自定义域名并存导致 Origin 歧义。
      "workers_dev": false,
      // vars 不可继承 → 完整重声明全部 7 个变量（5 个默认 + APP_RUNTIME_ENV + APP_ORIGIN）。
      "vars": {
        "SESSION_TTL_SECONDS": "43200",
        "UPLOAD_URL_TTL_SECONDS": "900",
        "DOWNLOAD_URL_TTL_SECONDS": "300",
        "MAX_UPLOAD_PART_SIZE_BYTES": "33554432",
        "MIN_MULTIPART_SIZE_BYTES": "67108864",
        // 关键：staging 模拟生产，验证真实 CF-Connecting-IP 行为；绝不能用 development。
        "APP_RUNTIME_ENV": "production",
        // staging 专属来源，与 routes 的自定义域名一致。
        "APP_ORIGIN": "https://staging.drive.example.com"
      },
      // durable_objects（binding）不可继承 → 完整重声明，指向 staging 自身 Worker 的 DO。
      "durable_objects": {
        "bindings": [
          { "name": "CATALOG", "class_name": "DriveCatalog" },
          { "name": "JOBS", "class_name": "JobCoordinator" }
        ]
      },
      // migrations 应用到 staging 的独立 DO namespace；已核对顶层只有 v1，故这里也用 v1。
      "migrations": [
        { "tag": "v1", "new_sqlite_classes": ["DriveCatalog", "JobCoordinator"] }
      ]
    }
  }
}
```

**入口方案（二选一，不得并存）**：

| 方案 | 配置 | `APP_ORIGIN` | 说明 |
|---|---|---|---|
| **A（推荐，自定义域名）** | `routes: [{ pattern: "staging.drive.example.com", custom_domain: true }]` + `workers_dev: false` | `https://staging.drive.example.com` | 与生产同 Zone，最能复现生产边缘头行为；需先在该 Zone 持有 `staging.drive.example.com` 记录 |
| **B（workers.dev）** | `workers_dev: true`（不设 `routes`） | `https://r2-drive-next-staging.<account-subdomain>.workers.dev` | 无需 DNS；但 `.workers.dev` 请求头行为可能与自定义域名存在细微差异，且需真实可用子域名 |

**最终决策（已定稿并落盘到 `wrangler.jsonc`）**：采用**方案 B（workers.dev）**。账号子域已确认 `yinjiagang1-d4a`，staging 完整访问 URL 为 `https://r2-drive-next-staging.yinjiagang1-d4a.workers.dev`（`env.staging` 已据此写成 `workers_dev: true` + `APP_ORIGIN` 为该 URL，无 `routes`）。方案 A（自定义域名）作为后续可选增强；切换时须同步把 `APP_ORIGIN` 改成该域名、设 `workers_dev: false` 并移除 `workers_dev: true`。

## 5. 资源清单（已准备，staging 已部署）

### Cloudflare 侧

| 资源 | 说明 |
|---|---|
| 独立 R2 测试桶 | 预创建 + 预配置 CORS 的独立桶（见 §7），**绝不复用生产桶** |
| R2 S3 API Token | 仅限测试桶的**对象级**凭据（见 §7） |
| workers.dev 入口 | `r2-drive-next-staging.yinjiagang1-d4a.workers.dev`（方案 B，`workers_dev: true`，`preview_urls: false`） |
| 3 个独立 Secret | `ENCRYPTION_KEY`、`SESSION_SECRET`、`SETUP_TOKEN` **全新随机生成，不复用生产** |
| staging Worker Variables | 见 §4 `vars`（`APP_ORIGIN`、`APP_RUNTIME_ENV=production` + 5 个默认） |
| Worker 部署 | `r2-drive-next-staging`（environments 下独立，已部署） |

### 代码侧

- `wrangler.jsonc` 增加 `env.staging` 段（含 `secrets.required`、`preview_urls: false`）。
- （可选）新增 `.github/workflows/deploy-staging.yml` 或 Dashboard Git 集成指向 staging 分支。若用 Git 集成，构建命令 `npm run build`、部署命令 `npx wrangler deploy --env staging`。

## 6. 配置差异表（staging vs production）

| 项 | staging | production |
|---|---|---|
| Worker 名 | `r2-drive-next-staging` | `r2-drive-next` |
| 入口 | `r2-drive-next-staging.yinjiagang1-d4a.workers.dev`（workers.dev） | 生产自定义域名 |
| `APP_ORIGIN` | `https://r2-drive-next-staging.yinjiagang1-d4a.workers.dev` | 生产域名 |
| `APP_RUNTIME_ENV` | `production`（模拟生产） | `production` 或未设置（默认 fail-closed） |
| 三个 Secret | 全新随机 | 生产 Secret（不动） |
| `vars`（完整 7 项） | 5 个默认同生产 + staging 专属 2 项 | 生产值 |
| `durable_objects.bindings` | 同名 binding/class，namespace 独立 | 生产 namespace |
| `migrations` | 同一 `v1` tag（独立 namespace 应用） | `v1` |
| R2 桶 | 独立测试桶（预配 CORS） | 生产桶 |

## 7. R2 权限收紧方案（本轮修正）

**原则：staging 应用凭据用「预创建 + 预配置 CORS 的独立测试桶 + 对象级凭据」，不以账户级 `Admin Read & Write` 作为默认。**

1. **预创建测试桶**：管理员在 Cloudflare 控制台（或用一次性高权限 Token）创建 `r2-drive-staging-bucket`，并**预配置 CORS**（允许 `https://r2-drive-next-staging.yinjiagang1-d4a.workers.dev` 的 `GET`/`HEAD`/`PUT`、`Content-Type`、暴露 `ETag`、预检 3600s）。
2. **staging 应用凭据**：为该测试桶单独签发 **`Object Read & Write`** 对象级 Token（仅作用于该桶），供界面「连接账号」录入。此 Token 能上传/读取对象，满足全部 7 类预览。
3. **CORS 自动配置的权限分析**：应用挂载桶时会尝试调用 `PutBucketCors`/`GetBucketCors`（`tryConfigureBucketCors`）。`Object Read & Write` 不含桶级 CORS 权限，因此该调用会返回 `corsError`——但 README 已明确**桶仍会挂载成功、仅界面提示 CORS 失败**；由于 CORS 已在第 1 步预配置，预览不受影响。故无需授予 `Admin Read & Write`。
4. **独立测试账号（可选更强隔离）**：如需完全规避与生产账号共享计费/权限面，可在独立 Cloudflare 账号下创建测试桶 + 对象级 Token，staging 录入该独立账号凭据。此方案成本更高但隔离最彻底；同账号独立桶 + 对象级 Token 已满足本轮隔离要求，二选一即可。

**结论**：`Admin Read & Write` 仅保留给「预创建桶 + 预配置 CORS」的一次性管理操作，**不作为 staging 应用长期凭据**。

## 8. 隔离安全检查清单（已核对，staging 已部署）

- [x] 三个 Secret 全新随机生成，未复用生产值。
- [x] R2 测试桶与生产桶无对象/凭据共享；staging 应用 Token 仅限测试桶（`Object Read & Write`）。
- [x] DO namespace 独立：staging 的 `durable_objects.bindings` 指向 `r2-drive-next-staging` 自身 DO，不指向生产 Worker。
- [x] staging 域名独立，`APP_ORIGIN` 与 workers.dev 入口一致（`workers_dev: true`，无自定义域名并存）。
- [x] 迁移仅 `v1`（已核对顶层迁移历史，未编造新 tag）。
- [x] 不修改生产 Worker Variables / Secret / Zone 规则。
- [x] 部署命令带 `--env staging`，默认部署路径（production）不受影响。

## 9. 部署步骤（**本轮不执行，仅列**）

### 9.1 构建一致性验证（可本地执行）

```bash
npm ci
npm run typecheck
npm test
npm run build          # 生成 dist/（前端）与 dist-worker/（Worker），两者一致
npm run check:deploy
```

### 9.2 Secret 准备（全新随机生成，不输出真实值）

```bash
# 三个 Secret 各自独立生成，不复用生产；生成后仅写入本地、已 gitignore 的 secrets 文件，
# 禁止打印到终端/日志/提交到仓库。
ENCRYPTION_KEY="$(openssl rand -base64 32)"   # Base64 32 字节，源码要求 atob(...).length === 32
SESSION_SECRET="$(openssl rand -hex 32)"      # 64 hex 字符 ≥ 32 字符
SETUP_TOKEN="$(openssl rand -hex 24)"         # 48 hex 字符 ≥ 24 字符
```

### 9.3 staging 部署（已执行）：首次创建用 `deploy --secrets-file`

**关键修正（实测）**：首次创建尚不存在的 Worker 时，`versions upload` 会**失败**（`secrets.required` 校验无法为「尚未存在的 Worker」预先绑定 Secret）。经实际验证，**首次创建 Worker 用 `deploy --secrets-file` 一次性提供全部必需 Secret**：

```bash
# 首次创建 staging Worker：代码 + 配置 + 三个 Secret 一并写入，单次完成
node scripts/run-wrangler.mjs deploy --env staging --secrets-file staging-secrets.json
```

- `--secrets-file` 用 **JSON 格式**（`.env` 的 dotenv 会展开 `$VAR`/`${VAR}`，可能把进程环境变量读入并泄露进 Secret）。JSON 形如 `{"ENCRYPTION_KEY":"...","SESSION_SECRET":"...","SETUP_TOKEN":"..."}`。
- `staging-secrets.json` **必须加入 `.gitignore`**，禁止提交；用后建议从磁盘删除。
- Worker 创建后，后续改动再按需使用版本化上传与发布流程（`versions upload` + `versions deploy`）。
- 首次访问 `https://r2-drive-next-staging.yinjiagang1-d4a.workers.dev` 时用 staging 的 `SETUP_TOKEN` 创建**独立管理员**（与生产管理员无关）。

## 10. 验证断言（本轮补强）

### 10.1 真实边缘请求头行为（核心）

```bash
BASE="https://r2-drive-next-staging.yinjiagang1-d4a.workers.dev"

# 1) 正常登录应成功（证明真实边缘注入了 CF-Connecting-IP，未触发 fail-closed）
curl -X POST "$BASE/api/auth/login" \
  -H 'Content-Type: application/json' -H "Origin: $BASE" \
  -d '{"username":"<staging-admin>","password":"<correct-pw>"}'
# 预期：200，返回 { "user": { "username": "..." } }

# 2) 单个伪造 X-Forwarded-For 不应改变限流身份
curl -X POST "$BASE/api/auth/login" \
  -H 'X-Forwarded-For: 203.0.113.1' -H "Origin: $BASE" \
  -d '{"username":"<staging-admin>","password":"wrong"}'
# 预期：401 INVALID_CREDENTIALS（而非 503），失败累计到真实边缘 IP 的 key
```

### 10.2 伪造 X-Forwarded-For 无法获得独立限流身份（关键断言）

用**同一个真实边缘 IP**，携带**多个不同的伪造 `X-Forwarded-For` 值**，连续进行错误登录：

```bash
# 阈值：failures + in_flight >= 8 时触发 429（与生产一致）
for i in $(seq 1 9); do
  curl -s -o /dev/null -w "attempt $i: %{http_code}\n" \
    -X POST "$BASE/api/auth/login" \
    -H 'Content-Type: application/json' \
    -H "X-Forwarded-For: 198.51.100.$i" \
    -H "Origin: $BASE" \
    -d '{"username":"<staging-admin>","password":"wrong"}'
done
```

**预期结果与含义**：
- 若限流身份基于真实 `CF-Connecting-IP`：前 8 次为 `401`（失败累计），第 9 次为 `429 LOGIN_RATE_LIMITED`。
- 若错误地信任了伪造 `X-Forwarded-For`：每次伪造值都是新 key，每次都是 `401`，**永远不会 `429`**（即被绕过）。

判定标准：**必须在约第 9 次返回 `429`**，证明不同伪造 XFF 值共享同一真实边缘 IP 的限流身份、无法绕过。同时全程不应出现 `503 TRUSTED_CLIENT_IP_UNAVAILABLE`（否则说明 `CF-Connecting-IP` 未注入或 `APP_RUNTIME_ENV` 配置错误）。

### 10.3 预览 E2E（见 §12）

## 11. 回滚方案（本轮修正）

**回滚命令**（仅作用于 staging Worker，不触碰生产）：

```bash
npx wrangler rollback <STAGING_VERSION_ID> --name r2-drive-next-staging -m "rollback staging"
```

- `<STAGING_VERSION_ID>` 为目标版本 ID（可先用 `npx wrangler versions list --name r2-drive-next-staging` 查询）。
- **执行前用当前 Wrangler 的 `rollback --help` 核实参数**：已核实 Wrangler 4.153.0 支持 `wrangler rollback [version-id]`、`--name <worker>`、`--env <environment>`、`-m/--message`。若后续升级 Wrangler，以当时 `rollback --help` 为准。

**关键限制（必须保留）**：
- `rollback` 只回滚 Worker 的**代码/配置版本**，**不回滚 Durable Object 数据**。
- 若新版本代码在运行时通过 `ensureColumn` 对 DO schema 做了增量变更（如 `files.deleted_at`、`auth_attempts.in_flight`），回滚代码后这些**已添加的列仍保留**（向前兼容的增量列不会被删除）。因此**不能靠代码回滚恢复 DO 数据或 schema**；如需恢复，只能在隔离环境下重建 staging 的 DO namespace（staging 数据非生产，可整体删除重建）。
- **production 全程不触碰**：本轮及后续 staging 验证均不改生产，无生产回滚需求。

## 12. 预览 E2E：7 类文件、R2 权限与 Playwright 步骤（保留）

### 12.1 测试凭据 / 测试桶 / 测试文件准备要求

- **测试凭据**：staging 专用 `Object Read & Write` Token（仅限测试桶，见 §7），与生产凭据完全分离。
- **测试桶**：预创建 + 预配置 CORS 的 `r2-drive-staging-bucket`。
- **测试文件**：以下 7 类文件在**隔离环境准备**（不得从生产桶拉取真实数据），上传到测试桶：

| 类型 | 要求 | 覆盖的 CSP/渲染路径 |
|---|---|---|
| PDF | 含中文 + 内嵌图片，< 50 MB | `worker-src`（PDF.js `.mjs` 模块 Worker）、`font-src`（standard_fonts）、`connect-src`（同源字节拉取） |
| DOCX | 含表格 + 内嵌图片，< 20 MB | `img-src data:`（base64 图片）、sandbox iframe `srcDoc` |
| 图片 | PNG 或 JPG | `img-src https://*.r2.cloudflarestorage.com`（R2 预签名直连） |
| 音频 | MP3 | `media-src https://*.r2.cloudflarestorage.com` |
| 视频 | MP4（小体积） | `media-src https://*.r2.cloudflarestorage.com` |
| 文本 | TXT 含中文 | `connect-src 'self'`（同源字节拉取） |
| CSV | 含中文表头 | `connect-src 'self'` + CSV 渲染 |

### 12.2 R2 权限

- staging 应用凭据：测试桶 `Object Read & Write`（上传 + 读取即可覆盖预览）。
- CORS 已在测试桶**预配置**，无需 `Admin Read & Write`（见 §7 第 3 点）。

### 12.3 Playwright 验证步骤

1. 复用 `scripts/verify-csp.mjs`，把 `baseURL` 指向 staging（`node scripts/verify-csp.mjs https://r2-drive-next-staging.yinjiagang1-d4a.workers.dev`），先完成登录 + 文件页零 CSP 违规基线。
2. 在 staging 界面挂载测试桶（录入独立测试账号凭据），等待清单扫描完成后，逐个打开 7 类文件。
3. 每个预览捕获三类信号：
   - `securitypolicyviolation`（CSP 违规，应为 0）；
   - `console`/`pageerror`（脚本错误，应为 0）；
   - 网络请求（PDF worker `.mjs`、`standard_fonts`、R2 预签名媒体、DOCX `data:` 图片均成功加载，无 4xx/5xx）。
4. 断言：PDF 翻页/缩放渲染出画布、DOCX 显示正文/表格/图片、图片/音频/视频可正常显示/播放、文本/CSV 正确解码中文。
5. 任何失败按「CSP 阻断 vs CORS/权限 vs 资源缺失」区分，分别定位 `_headers` 策略、R2 CORS 预配置、或测试文件问题。

## 13. 审阅门（已完成，staging 已部署）

- [x] §4 `env.staging` 配置（含 `vars`/`durable_objects`/`secrets.required`/`preview_urls` 完整重声明、workers.dev 入口、迁移 `v1`）已落盘并部署。
- [x] §5/§8 资源清单与隔离检查清单经确认（Secret 独立、R2 测试桶 + 对象级 Token、DO namespace 独立）。
- [x] §7 R2 权限收紧方案经确认（预配 CORS 测试桶 + `Object Read & Write`，不以 `Admin Read & Write` 作默认）。
- [x] §11 回滚命令与「不回滚 DO 数据/schema」限制经确认。
- [x] §12 预览 E2E 的 7 类测试文件、测试桶、测试凭据已准备，浏览器端预览验收已完成（见 §15）。
- [ ] §10 真实边缘请求头行为专项测试（含伪造 XFF 连续限流须第 9 次 429）尚未实际运行，保持未验证。

真实 staging 请求头行为（§10）专项测试闭环前，安全阶段的「真实边缘验收」部分仍待完成；预览 E2E 门槛已闭环。

## 14. 首次发布原子性结论（最终修订）

> 注意主机名拼写：账号子域为 **`yinjiagang1-d4a`**（含第二个 `g`），完整地址 `r2-drive-next-staging.yinjiagang1-d4a.workers.dev`。此前口头记录中的 `yinjiagan1-d4a` 少一个 `g`，以本节为准。

### 14.1 Cloudflare Access 保护（已生效）

已在 Cloudflare Zero Trust 为**精确主机名** `r2-drive-next-staging.yinjiagang1-d4a.workers.dev` 配置 Access 策略并保存生效。

- Application domain：精确主机名 `r2-drive-next-staging.yinjiagang1-d4a.workers.dev`（非 `*.workers.dev` 通配）。
- Policy：Include → 选定测试人员 / IdP 组，Action = Allow。
- 验证：**未授权访问已确认被拦截**。Access 属纵深防御——未 setup 状态下 `/api/setup` 仍需 `SETUP_TOKEN`、静态 SPA 无敏感数据；Access 进一步把「谁能到达页面」收口到身份层。

### 14.2 SETUP_TOKEN 轮换方式（不可清空）

- `validateRuntimeSecrets` 在 `requireAdmin`（每次鉴权）、`/api/setup`、`/api/auth/login` 三处都执行；其中 `!env.SETUP_TOKEN` 直接 `503 CONFIGURATION_REQUIRED`。→ **SETUP_TOKEN 不能清空/删除，只能替换为新值**（≥24 字符）。
- 轮换 = 生成新值并写入：`node scripts/run-wrangler.mjs versions secret put SETUP_TOKEN --env staging`（或用含新值的 `versions upload --secrets-file`）。轮换仅改变 `/api/setup` 的入门令牌校验，**不重置、不影响已创建的管理员账户**（管理员凭证存于 DO SQLite）。
- 尚未完成首次 setup 时轮换 → 后续 setup 用新值；已完成 setup 后轮换 → SETUP_TOKEN 仅剩「存在性校验」意义，安全轮换不影响登录。

### 14.3 首次发布方式（实测修正）

**实测结论**：首次创建尚不存在的 Worker 时，`versions upload` 会失败（`secrets.required` 校验无法为「尚未存在的 Worker」预先绑定 Secret）。经实际验证，**首次创建用 `deploy --secrets-file` 一次性提供全部必需 Secret**（见 §9.3），Worker 创建后后续改动再用 `versions upload` + `versions deploy` 走版本化发布。

- `wrangler secret put` 每次调用都会**立即部署新版本**且无 `--dry-run`，逐条写入会产生多个「Secret 不全→503」的中间版本，故首次创建不使用它。
- 首次上线即同时满足「三个 Secret 齐全（fail-closed 校验通过）」+「受 Access 保护」（Access 已生效，见 §14.1/§15），无未受保护中间版本。

## 15. 执行结果（用户确认）

- **staging Worker 已实际部署**，本次部署版本 ID：`54d47e29-4c8c-4206-b003-f0b6d1fd7e82`。
- **入口**：`https://r2-drive-next-staging.yinjiagang1-d4a.workers.dev`（workers.dev，`workers_dev: true`，`preview_urls: false`）。
- **Cloudflare Access 已保存并生效**：未授权访问已确认被拦截。
- **独立 R2 测试桶已准备**（预配置 CORS，仅限测试用途，不复用生产桶）。
- **浏览器端预览验收（用户确认通过）**：PDF、DOCX、图片、音频、视频、TXT、CSV 七类预览均正常；基础文件操作正常；CSP 违规事件为 0、控制台无 CSP 错误。
- **尚未验证（需独立证据）**：真实 Cloudflare 边缘的 `CF-Connecting-IP` 注入行为、伪造 `X-Forwarded-For` 限流身份、`APP_RUNTIME_ENV=production` fail-closed 专项测试（见 §10），尚未实际运行，保持未验证。
