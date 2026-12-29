#!/usr/bin/env node
/**
 * 使用本地模拟页面与模拟 API 生成 README / Pages 截图。
 * 不访问真实 B 站，不接触真实账号。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createMockBili, makeUsers } from '../tests/helpers/mock-bili.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'bili-unfollow.js'), 'utf8');
const FIXTURE = fs.readFileSync(path.join(ROOT, 'tests/fixtures/space.html'), 'utf8');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!CHROME) {
  console.error('找不到 Chrome，请设置 CHROME_PATH 后重试。');
  process.exit(1);
}

fs.mkdirSync(ASSETS, { recursive: true });

async function openScenario(mock, fast = false) {
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 2,
    acceptDownloads: true,
    locale: 'zh-CN',
    timezoneId: 'Asia/Hong_Kong',
  });
  await context.addCookies([
    {
      name: 'bili_jct',
      value: mock.state.csrf,
      domain: '.bilibili.com',
      path: '/',
      httpOnly: false,
      secure: true,
      sameSite: 'Lax',
    },
    {
      name: 'SESSDATA',
      value: mock.state.sessdata,
      domain: '.bilibili.com',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    },
  ]);
  if (fast) {
    await context.addInitScript(() => {
      window.__BILI_UNFOLLOW_CONFIG__ = {
        delayMs: 40,
        jitterMs: 0,
        pageDelayMs: 5,
        breakEvery: 0,
        breakMs: 0,
      };
    });
  }
  const page = await context.newPage();
  await page.route(/^https:\/\/space\.bilibili\.com\//, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: FIXTURE,
    });
  });
  await page.route(/^https:\/\/api\.bilibili\.com\//, async (route) => {
    const request = route.request();
    const origin = request.headers()['origin'] || 'https://space.bilibili.com';
    const corsHeaders = {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
      'cache-control': 'no-store',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: corsHeaders, body: '' });
      return;
    }
    const result = await mock.handle({
      url: request.url(),
      method: request.method(),
      headers: request.headers(),
      body: request.postData() || '',
    });
    if (typeof result.body === 'string') {
      await route.fulfill({
        status: result.status,
        contentType: 'text/html; charset=utf-8',
        headers: corsHeaders,
        body: result.body,
      });
    } else {
      await route.fulfill({
        status: result.status,
        contentType: 'application/json; charset=utf-8',
        headers: corsHeaders,
        body: JSON.stringify(result.body),
      });
    }
  });
  await page.goto('https://space.bilibili.com/10001', { waitUntil: 'domcontentloaded' });
  await page.addScriptTag({ content: SCRIPT });
  await page.locator('.bu-panel').waitFor({ state: 'visible' });
  return { browser, page };
}

async function main() {
  // 1) 就绪状态 + 二次确认弹层
  {
    const mock = createMockBili({ users: makeUsers(6), requireCookie: true });
    const { browser, page } = await openScenario(mock);
    try {
      await page.locator('.bu-pill.is-ready').waitFor({ timeout: 5000 });
      await page.waitForTimeout(300);
      await page.screenshot({
        path: path.join(ASSETS, 'hero-ready.jpg'),
        type: 'jpeg',
        quality: 88,
      });
      await page.locator('.bu-panel').screenshot({ path: path.join(ASSETS, 'panel-ready.png') });

      await page.locator('[data-action="start"]').click();
      await page.locator('.bu-confirm').waitFor();
      await page.waitForTimeout(250);
      await page.locator('.bu-panel').screenshot({ path: path.join(ASSETS, 'panel-confirm.png') });
      console.log('✓ hero-ready.jpg / panel-ready.png / panel-confirm.png');
    } finally {
      await browser.close();
    }
  }

  // 2) 完成状态（快速限速，仅用于截图）
  {
    const mock = createMockBili({ users: makeUsers(6), requireCookie: true });
    const { browser, page } = await openScenario(mock, true);
    try {
      await page.locator('.bu-pill.is-ready').waitFor({ timeout: 5000 });
      await page.locator('[data-action="start"]').click();
      await page.locator('.bu-confirm').waitFor();
      await page.locator('[data-action="confirm-start"]').click();
      await page.locator('.bu-pill.is-done').waitFor({ timeout: 10000 });
      await page.waitForTimeout(300);
      await page.locator('.bu-panel').screenshot({ path: path.join(ASSETS, 'panel-done.png') });
      console.log('✓ panel-done.png');
    } finally {
      await browser.close();
    }
  }

  // 3) 风控停止状态
  {
    const mock = createMockBili({ users: makeUsers(8), riskAfter: 3, requireCookie: true });
    const { browser, page } = await openScenario(mock, true);
    try {
      await page.locator('.bu-pill.is-ready').waitFor({ timeout: 5000 });
      await page.locator('[data-action="start"]').click();
      await page.locator('.bu-confirm').waitFor();
      await page.locator('[data-action="confirm-start"]').click();
      await page.locator('.bu-pill.is-blocked').waitFor({ timeout: 10000 });
      await page.waitForTimeout(300);
      await page.locator('.bu-panel').screenshot({ path: path.join(ASSETS, 'panel-risk.png') });
      console.log('✓ panel-risk.png');
    } finally {
      await browser.close();
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
