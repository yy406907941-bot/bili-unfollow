import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import {
  createMockBili,
  makeUsers,
} from './helpers/mock-bili.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'bili-unfollow.js'), 'utf8');
const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'space.html'), 'utf8');
const CHROME =
  [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ].filter(Boolean).find((candidate) => fs.existsSync(candidate)) || '';

async function openMockPage(mock, options = {}) {
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({
    viewport: options.viewport || { width: 1280, height: 900 },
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
    {
      name: 'DedeUserID',
      value: String(mock.state.mid),
      domain: '.bilibili.com',
      path: '/',
      httpOnly: false,
      secure: true,
      sameSite: 'Lax',
    },
  ]);

  await context.addInitScript(() => {
    window.__BILI_UNFOLLOW_CONFIG__ = {
      delayMs: 25,
      jitterMs: 0,
      pageDelayMs: 5,
      breakEvery: 0,
      breakMs: 0,
      listAttempts: 1,
    };
  });

  const page = await context.newPage();
  const browserErrors = [];
  page.on('pageerror', (error) => browserErrors.push(String(error)));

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
      await route.fulfill({
        status: 204,
        headers: Object.assign({}, corsHeaders, {
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
        }),
        body: '',
      });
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
  return { browser, context, page, browserErrors };
}

async function injectScript(page) {
  await page.addScriptTag({ content: SCRIPT });
  await page.locator('.bu-panel').waitFor({ state: 'visible', timeout: 5000 });
}

async function readState(page, mid = 10001) {
  return page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, `bili-unfollow:v1:state:${mid}`);
}

test('E2E：面板读取 → 二次确认 → 自动备份下载 → 全部取关 → 导出 CSV', async () => {
  const mock = createMockBili({ users: makeUsers(6), requireCookie: true });
  const { browser, page, browserErrors } = await openMockPage(mock);
  try {
    await injectScript(page);

    await page.locator('.bu-pill.is-ready').waitFor({ timeout: 5000 });
    assert.equal(await page.locator('.bu-stat-value').first().innerText(), '6');
    assert.match(await page.locator('.bu-banner').innerText(), /已读取 6 个关注/);
    assert.equal(mock.calls.modify, 0, '确认前不能发起取关');

    const savedBefore = await readState(page);
    assert.equal(savedBefore.pending.length, 6);
    assert.equal(savedBefore.followers.length, 6);
    assert.ok(!JSON.stringify(savedBefore).includes(mock.state.csrf));

    await page.locator('[data-action="start"]').click();
    await page.locator('.bu-confirm').waitFor();
    assert.match(await page.locator('.bu-confirm h3').innerText(), /确认取关全部 6 个 UP 主/);

    // 取消一次确认，不应发生任何事
    await page.locator('[data-action="dismiss-confirm"]').click();
    assert.equal(mock.calls.modify, 0);
    await page.locator('.bu-pill.is-ready').waitFor();

    await page.locator('[data-action="start"]').click();
    await page.locator('.bu-confirm').waitFor();
    const downloadPromise = page.waitForEvent('download');
    await page.locator('[data-action="confirm-start"]').click();
    const download = await downloadPromise;
    assert.match(download.suggestedFilename(), /^bili-following-backup-10001-\d{8}-\d{6}\.json$/);
    const downloadPath = await download.path();
    const backup = JSON.parse(fs.readFileSync(downloadPath, 'utf8'));
    assert.equal(backup.total, 6);
    assert.equal(backup.followings.length, 6);
    assert.equal(backup.followings[0].uname, '示例UP-01');
    assert.ok(!JSON.stringify(backup).includes(mock.state.csrf));
    assert.ok(!JSON.stringify(backup).includes(mock.state.sessdata));

    await page.locator('.bu-pill.is-done').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.bu-stat-value').nth(1).innerText(), '6');
    assert.equal(mock.state.followings.length, 0);
    assert.equal(mock.calls.modify, 6);
    assert.equal(mock.calls.modifyBodies.every((body) => body.act === '2'), true);
    assert.match(await page.locator('.bu-banner').innerText(), /全部完成：已取关 6 个/);

    const savedAfter = await readState(page);
    assert.equal(savedAfter.status, 'done');
    assert.equal(savedAfter.pending.length, 0);
    assert.equal(Object.keys(savedAfter.results).length, 6);
    assert.equal(Object.values(savedAfter.results).every((r) => r.status === 'success'), true);

    const csvDownloadPromise = page.waitForEvent('download');
    await page.locator('[data-action="export-csv"]').click();
    const csvDownload = await csvDownloadPromise;
    assert.match(csvDownload.suggestedFilename(), /\.csv$/);
    const csvText = fs.readFileSync(await csvDownload.path(), 'utf8');
    assert.ok(csvText.startsWith('\ufeffmid,uname,attribute,'));
    assert.match(csvText, /示例UP-01/);
    assert.match(csvText, /示例UP-06/);

    assert.deepEqual(browserErrors, []);
  } finally {
    await browser.close();
  }
});

test('E2E：风控硬停 → 刷新页面 → 恢复任务 → 续跑完成', async () => {
  const mock = createMockBili({ users: makeUsers(6), riskAfter: 2, requireCookie: true });
  const { browser, page, browserErrors } = await openMockPage(mock);
  try {
    await injectScript(page);
    await page.locator('.bu-pill.is-ready').waitFor({ timeout: 5000 });

    await page.locator('[data-action="start"]').click();
    await page.locator('.bu-confirm').waitFor();
    const downloadPromise = page.waitForEvent('download');
    await page.locator('[data-action="confirm-start"]').click();
    await downloadPromise;

    await page.locator('.bu-pill.is-blocked').waitFor({ timeout: 10000 });
    const blockedBanner = await page.locator('.bu-banner').innerText();
    assert.match(blockedBanner, /code -352/);
    assert.match(blockedBanner, /剩余 4 个已保留/);
    const blockedState = await readState(page);
    assert.equal(blockedState.pending.length, 4);
    assert.equal(Object.keys(blockedState.results).length, 2);
    assert.equal(mock.calls.modify, 3);
    assert.equal(mock.state.followings.length, 4);

    await page.waitForTimeout(150);
    assert.equal(mock.calls.modify, 3, '风控停止后不得继续请求');

    // 模拟等待冷却后刷新页面；关注状态与 localStorage 仍保留。
    mock.state.riskAfter = null;
    const listFetchesBeforeReload = mock.calls.followings;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#bili-unfollow-root').waitFor({ state: 'detached' }).catch(() => {});
    await injectScript(page);

    await page.locator('.bu-pill.is-restored').waitFor({ timeout: 5000 });
    assert.match(await page.locator('.bu-banner').innerText(), /发现上次未完成的任务/);
    assert.equal(await page.locator('.bu-stat-value').nth(1).innerText(), '2');
    assert.equal(await page.locator('.bu-stat-value').nth(2).innerText(), '4');
    assert.equal(mock.calls.followings, listFetchesBeforeReload, '恢复时不应重新拉取列表');
    assert.equal(mock.calls.modify, 3, '未点击继续前不应发起取关');

    await page.locator('[data-action="resume"]').click();
    await page.locator('.bu-pill.is-done').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.bu-stat-value').nth(1).innerText(), '6');
    assert.equal(await page.locator('.bu-stat-value').nth(2).innerText(), '0');
    assert.equal(mock.state.followings.length, 0);
    assert.equal(mock.calls.modify, 7);
    assert.match(await page.locator('.bu-banner').innerText(), /全部完成：已取关 6 个/);

    assert.deepEqual(browserErrors, []);
  } finally {
    await browser.close();
  }
});

test('E2E：暂停按钮生效，继续后完成剩余项', async () => {
  const mock = createMockBili({ users: makeUsers(10), requireCookie: true });
  const { browser, page, browserErrors } = await openMockPage(mock);
  try {
    await injectScript(page);
    await page.locator('.bu-pill.is-ready').waitFor({ timeout: 5000 });
    await page.locator('[data-action="start"]').click();
    await page.locator('.bu-confirm').waitFor();
    const downloadPromise = page.waitForEvent('download');
    await page.locator('[data-action="confirm-start"]').click();
    await downloadPromise;

    await page.waitForFunction(() => {
      const root = document.getElementById('bili-unfollow-root');
      const shadow = root && root.shadowRoot;
      const stat = shadow && shadow.querySelectorAll('.bu-stat-value')[1];
      return stat && Number(stat.textContent) >= 1;
    }, null, { timeout: 5000 });

    await page.locator('[data-action="pause"]').click();
    await page.locator('.bu-pill.is-paused').waitFor({ timeout: 5000 });
    const pausedSnapshot = await page.evaluate(() => {
      const shadow = document.getElementById('bili-unfollow-root').shadowRoot;
      return {
        success: Number(shadow.querySelectorAll('.bu-stat-value')[1].textContent),
        remaining: Number(shadow.querySelectorAll('.bu-stat-value')[2].textContent),
      };
    });
    assert.ok(pausedSnapshot.success >= 1 && pausedSnapshot.success < 10);
    assert.equal(pausedSnapshot.success + pausedSnapshot.remaining, 10);
    const pausedState = await readState(page);
    assert.equal(pausedState.pending.length, pausedSnapshot.remaining);
    assert.equal(pausedState.status, 'paused');

    await page.locator('[data-action="resume"]').click();
    await page.locator('.bu-pill.is-done').waitFor({ timeout: 10000 });
    assert.equal(mock.state.followings.length, 0);
    assert.equal(mock.calls.modify, 10);
    assert.deepEqual(browserErrors, []);
  } finally {
    await browser.close();
  }
});

test('E2E：部分失败 → 刷新后恢复失败项 → 重试清零', async () => {
  const users = makeUsers(4);
  const mock = createMockBili({
    users,
    requireCookie: true,
    failMids: new Map(
      users.slice(2).map((user) => [user.mid, { code: 40061, message: '用户不存在' }])
    ),
  });
  const { browser, page, browserErrors } = await openMockPage(mock);
  try {
    await injectScript(page);
    await page.locator('.bu-pill.is-ready').waitFor({ timeout: 5000 });
    await page.locator('[data-action="start"]').click();
    await page.locator('.bu-confirm').waitFor();
    const downloadPromise = page.waitForEvent('download');
    await page.locator('[data-action="confirm-start"]').click();
    await downloadPromise;

    await page.locator('.bu-pill.is-done').waitFor({ timeout: 10000 });
    assert.match(await page.locator('.bu-banner').innerText(), /失败 2 个/);
    const retryButton = page.locator('[data-action="retry-failed"]');
    assert.match(await retryButton.innerText(), /重试失败项（2）/);
    assert.equal(await page.locator('[data-action="export-failed"]').count(), 1);
    assert.equal(mock.calls.modify, 4);
    assert.equal(mock.state.followings.length, 2);

    // 刷新后，已完成但含失败项的任务应被恢复，方便导出失败清单或重试。
    mock.state.failMids.clear();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await injectScript(page);
    await page.locator('.bu-pill.is-restored').waitFor({ timeout: 5000 });
    assert.match(await page.locator('.bu-banner').innerText(), /失败项/);
    assert.match(await page.locator('.bu-stat-value').nth(1).innerText(), /2/);
    assert.match(await page.locator('.bu-stat-value').nth(3).innerText(), /2/);
    assert.match(await page.locator('[data-action="retry-failed"]').innerText(), /重试失败项（2）/);
    assert.equal(mock.calls.modify, 4, '恢复后点击重试前不应发请求');

    await page.locator('[data-action="retry-failed"]').click();
    await page.locator('.bu-pill.is-done').waitFor({ timeout: 10000 });
    assert.equal(mock.calls.modify, 6);
    assert.equal(mock.state.followings.length, 0);
    assert.equal(await page.locator('.bu-stat-value').nth(1).innerText(), '4');
    assert.equal(await page.locator('.bu-stat-value').nth(3).innerText(), '0');
    assert.match(await page.locator('.bu-banner').innerText(), /全部完成：已取关 4 个/);
    assert.deepEqual(browserErrors, []);
  } finally {
    await browser.close();
  }
});

test('E2E：未登录时显示明确错误与重试入口', async () => {
  const mock = createMockBili({ users: makeUsers(2), loggedIn: false });
  const { browser, page, browserErrors } = await openMockPage(mock);
  try {
    await injectScript(page);
    await page.locator('.bu-pill.is-error').waitFor({ timeout: 5000 });
    assert.match(await page.locator('.bu-banner').innerText(), /未登录/);
    assert.equal(await page.locator('[data-action="retry-init"]').count(), 1);
    assert.equal(mock.calls.modify, 0);
    assert.deepEqual(browserErrors, []);
  } finally {
    await browser.close();
  }
});
