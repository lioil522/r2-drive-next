// 一次性 CSP 验证脚本：验证 frontend/public/_headers 的 CSP 不会阻断应用自身的脚本/样式/Worker。
// 用法：node scripts/verify-csp.mjs [baseURL]
// 前置：wrangler dev 已在本机运行（默认 http://127.0.0.1:8787），管理员已初始化。
// 登录凭据通过环境变量传入（本地开发默认值仅用于本机冒烟）：
//   R2_DRIVE_ADMIN_USERNAME（默认 admin）、R2_DRIVE_ADMIN_PASSWORD（默认 test-password-123）
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const ADMIN_USERNAME = process.env.R2_DRIVE_ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.R2_DRIVE_ADMIN_PASSWORD || 'test-password-123';

const violations = [];
const consoleErrors = [];
const failedRequests = [];

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext();
const page = await context.newPage();

page.on('console', (msg) => {
  if (msg.type() === 'error') consoleErrors.push(msg.text());
});
page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));
page.on('requestfailed', (req) => {
  const url = req.url();
  // 忽略登录前的 /api/auth/me 401（正常未授权）与 preflight 中断。
  failedRequests.push({ url, error: req.failure()?.errorText ?? 'unknown' });
});
page.on('response', (res) => {
  if (res.status() >= 400 && !res.url().includes('/api/auth/me')) {
    consoleErrors.push(`HTTP ${res.status()} for ${res.url()}`);
  }
});

// 注入 CSP violation 采集（在导航前）。
await page.addInitScript(() => {
  window.__cspViolations = [];
  document.addEventListener('securitypolicyviolation', (e) => {
    window.__cspViolations.push({
      directive: e.violatedDirective,
      blockedURI: e.blockedURI,
      element: e.effectiveDirective,
    });
  });
});

const results = { loginPage: null, filesPage: null, cspViolations: [], consoleErrors: [], failedRequests: [] };

try {
  // 1. 打开登录页，等待应用脚本执行完毕。
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const title = await page.title();
  const loginVisible = await page.locator('input[placeholder="输入你的用户名"]').count();
  results.loginPage = { title, loginInputCount: loginVisible };

  // 2. 登录（管理员已初始化；用户名/密码来自环境变量，默认本地开发值）。
  const userInput = page.locator('input[placeholder="输入你的用户名"]');
  if ((await userInput.count()) > 0) {
    await userInput.fill(ADMIN_USERNAME);
    await page.locator('input[placeholder="输入你的登录密码"]').fill(ADMIN_PASSWORD);
    await page.locator('button:has-text("进入我的空间")').click();
    await page.waitForTimeout(3000);
  }

  // 3. 进入文件页面后，采集 CSP 违规。
  const filesUrl = page.url();
  const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 400));
  const hasSidebar = await page.locator('.sidebar, aside, nav').count();
  const hasFileToolbar = await page.locator('.file-toolbar, .file-card-grid, .file-list').count();
  const hasLogout = await page.locator('button[aria-label="退出登录"]').count();
  results.filesPage = { url: filesUrl, hasSidebar, hasFileToolbar, hasLogout, bodySnippet: bodyText };
  await page.waitForTimeout(1500);

  // 4. 收集 CSP 违规。
  results.cspViolations = await page.evaluate(() => window.__cspViolations || []);
  results.consoleErrors = consoleErrors;
  results.failedRequests = failedRequests.filter((f) => f.error !== 'net::ERR_ABORTED');
} catch (error) {
  results.error = error.message;
} finally {
  await browser.close();
}

console.log(JSON.stringify(results, null, 2));
