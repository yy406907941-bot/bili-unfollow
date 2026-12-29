import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  createMockBili,
  makeFetchImpl,
  makeMemoryStorage,
  makeUsers,
} from './helpers/mock-bili.mjs';

const require = createRequire(import.meta.url);
const { createEngine, helpers } = require('../bili-unfollow.js');

function makeEngine(mock, options = {}) {
  const storage = options.storage || makeMemoryStorage();
  const config = Object.assign(
    {
      delayMs: 0,
      jitterMs: 0,
      pageDelayMs: 0,
      breakEvery: 0,
      breakMs: 0,
      listAttempts: 1,
      maxConsecutiveFailures: 3,
    },
    options.config || {}
  );
  const engine = createEngine(
    Object.assign({}, config, {
      deps: Object.assign(
        {
          fetchImpl: makeFetchImpl(mock),
          getCsrf: options.getCsrf || (() => mock.state.csrf),
          storage,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
          now: () => Date.now(),
          random: () => 0,
        },
        options.deps || {}
      ),
    })
  );
  return { engine, storage };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitFor timed out');
}

test('初始化：分页读取全部关注并生成本地备份，不发起取关', async () => {
  const mock = createMockBili({ users: makeUsers(120) });
  const { engine, storage } = makeEngine(mock);

  const snapshot = await engine.initialize();

  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.total, 120);
  assert.equal(snapshot.success, 0);
  assert.equal(snapshot.remaining, 120);
  assert.equal(mock.calls.nav, 1);
  assert.equal(mock.calls.followings, 3);
  assert.equal(mock.calls.modify, 0);

  const backup = engine.makeBackupJson();
  assert.ok(backup);
  assert.match(backup.filename, /^bili-following-backup-10001-\d{8}-\d{6}\.json$/);
  const parsed = JSON.parse(backup.text);
  assert.equal(parsed.total, 120);
  assert.equal(parsed.followings.length, 120);
  assert.equal(parsed.followings[0].uname, '示例UP-01');
  assert.equal(parsed.account.mid, 10001);
  assert.ok(!backup.text.includes(mock.state.csrf), '备份不能包含 CSRF');
  assert.ok(!backup.text.includes(mock.state.sessdata), '备份不能包含 SESSDATA');

  const csv = engine.makeBackupCsv();
  assert.ok(csv.text.startsWith('\ufeffmid,uname,attribute,'));
  assert.equal(csv.text.trim().split('\r\n').length, 121);

  const saved = JSON.parse(storage.getItem(helpers.stateKey(10001)));
  assert.equal(saved.status, 'ready');
  assert.equal(saved.pending.length, 120);
  assert.equal(saved.followers.length, 120);
  assert.equal(saved.followers[0].uname, '示例UP-01');
  assert.equal(engine.makeFailedCsv(), null);
});

test('完整取关：逐个 act=2 请求，成功后列表清空且状态落盘', async () => {
  const mock = createMockBili({ users: makeUsers(20) });
  const { engine, storage } = makeEngine(mock);

  await engine.initialize();
  const snapshot = await engine.startRun();

  assert.equal(snapshot.status, 'done');
  assert.equal(snapshot.success, 20);
  assert.equal(snapshot.failed, 0);
  assert.equal(snapshot.remaining, 0);
  assert.equal(snapshot.percent, 100);
  assert.equal(mock.state.followings.length, 0);
  assert.equal(mock.calls.modify, 20);
  assert.equal(mock.calls.relation, 0);
  assert.equal(mock.calls.modifyBodies.length, 20);
  assert.equal(new Set(mock.calls.modifyBodies.map((body) => body.fid)).size, 20);
  for (const body of mock.calls.modifyBodies) {
    assert.equal(body.act, '2');
    assert.equal(body.re_src, '11');
    assert.equal(body.csrf, mock.state.csrf);
    assert.equal(body.access_key, undefined);
  }
  assert.equal(engine.makeBackupJson() !== null, true);
  const saved = JSON.parse(storage.getItem(helpers.stateKey(10001)));
  assert.equal(saved.status, 'done');
  assert.equal(saved.pending.length, 0);
  assert.equal(Object.keys(saved.results).length, 20);
  assert.ok(engine.makeFailedCsv() === null);
});

test('风控 -352：立即硬停、不重试、保留队列；重新加载后可续跑', async () => {
  const mock = createMockBili({ users: makeUsers(6), riskAfter: 2 });
  const storage = makeMemoryStorage();
  const first = makeEngine(mock, { storage });
  await first.engine.initialize();

  const stopped = await first.engine.startRun();

  assert.equal(stopped.status, 'blocked');
  assert.equal(stopped.error.kind, 'risk');
  assert.match(stopped.error.message, /code -352/);
  assert.equal(stopped.success, 2);
  assert.equal(stopped.remaining, 4);
  assert.equal(mock.calls.modify, 3, '第三次请求返回风控后不应再试');
  assert.equal(mock.state.followings.length, 4);

  const saved = JSON.parse(storage.getItem(helpers.stateKey(10001)));
  assert.equal(saved.pending.length, 4);
  assert.equal(Object.keys(saved.results).length, 2);

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(mock.calls.modify, 3, '停止后不能继续发请求');

  // 模拟等待冷却后刷新页面：同一个 localStorage，重新创建引擎。
  mock.state.riskAfter = null;
  const second = makeEngine(mock, { storage });
  const restored = await second.engine.initialize();

  assert.equal(restored.status, 'restored');
  assert.equal(restored.success, 2);
  assert.equal(restored.remaining, 4);
  assert.equal(mock.calls.followings, 1, '续跑不应重新拉取关注列表');
  assert.equal(mock.calls.modify, 3, '恢复任务本身不应发请求');

  const finished = await second.engine.startRun();
  assert.equal(finished.status, 'done');
  assert.equal(finished.success, 6);
  assert.equal(finished.remaining, 0);
  assert.equal(finished.failed, 0);
  assert.equal(mock.state.followings.length, 0);
  assert.equal(mock.calls.modify, 7);
});

test('HTTP 429：HTML 响应也识别为风控并保留当前待处理用户', async () => {
  const mock = createMockBili({
    users: makeUsers(4),
    riskAfter: 1,
    riskMode: 'http429',
  });
  const { engine } = makeEngine(mock);
  await engine.initialize();

  const snapshot = await engine.startRun();

  assert.equal(snapshot.status, 'blocked');
  assert.equal(snapshot.error.kind, 'risk');
  assert.match(snapshot.error.message, /HTTP 429/);
  assert.equal(snapshot.success, 1);
  assert.equal(snapshot.remaining, 3);
  assert.equal(mock.calls.modify, 2);
  assert.equal(mock.state.followings.length, 3);
});

test('HTTP 412 HTML：同样识别为风控，不当作普通网络错误重试', async () => {
  const mock = createMockBili({
    users: makeUsers(3),
    riskAfter: 0,
    riskMode: 'http412html',
  });
  const { engine } = makeEngine(mock);
  await engine.initialize();

  const snapshot = await engine.startRun();

  assert.equal(snapshot.status, 'blocked');
  assert.equal(snapshot.error.kind, 'risk');
  assert.match(snapshot.error.message, /HTTP 412/);
  assert.equal(snapshot.remaining, 3);
  assert.equal(mock.calls.modify, 1);
});

test('CSRF 失效：返回 -111 时停止，不误记成功，也不做关系确认', async () => {
  const mock = createMockBili({ users: makeUsers(3) });
  const { engine } = makeEngine(mock, { getCsrf: () => 'wrong-csrf' });
  const ready = await engine.initialize();
  assert.equal(ready.status, 'ready');

  const snapshot = await engine.startRun();

  assert.equal(snapshot.status, 'blocked');
  assert.equal(snapshot.error.kind, 'auth');
  assert.match(snapshot.error.message, /CSRF/);
  assert.equal(snapshot.remaining, 3);
  assert.equal(snapshot.success, 0);
  assert.equal(mock.calls.modify, 1);
  assert.equal(mock.calls.relation, 0);
  assert.equal(mock.state.followings.length, 3);
});

test('未登录：初始化失败并给出明确提示', async () => {
  const mock = createMockBili({ users: makeUsers(2), loggedIn: false });
  const { engine } = makeEngine(mock);

  const snapshot = await engine.initialize();

  assert.equal(snapshot.status, 'error');
  assert.equal(snapshot.error.kind, 'auth');
  assert.match(snapshot.error.message, /未登录/);
  assert.equal(mock.calls.modify, 0);
});

test('已在别处取关：-400 后只读确认 relationship=0，按幂等成功处理', async () => {
  const mock = createMockBili({ users: makeUsers(4), unfollowedReturns400: true });
  const { engine, storage } = makeEngine(mock);
  await engine.initialize();
  // 模拟另一个设备已经取关了第一个用户。
  const removedMid = mock.state.followings.shift().mid;

  const snapshot = await engine.startRun();

  assert.equal(snapshot.status, 'done');
  assert.equal(snapshot.success, 4);
  assert.equal(snapshot.failed, 0);
  assert.equal(snapshot.remaining, 0);
  assert.equal(mock.calls.relation, 1);
  assert.equal(mock.calls.modify, 4);
  assert.equal(
    mock.calls.modifyBodies.some((body) => Number(body.fid) === removedMid),
    true
  );
  const saved = JSON.parse(storage.getItem(helpers.stateKey(10001)));
  assert.equal(saved.results[removedMid].status, 'success');
  assert.match(saved.results[removedMid].note, /已确认当前未关注/);
});

test('列表不完整：实际数量少于 total 时中止，绝不开始取关', async () => {
  const mock = createMockBili({ users: makeUsers(5), forceBadTotal: 9 });
  const { engine } = makeEngine(mock);

  const snapshot = await engine.initialize();

  assert.equal(snapshot.status, 'error');
  assert.match(snapshot.error.message, /读取不完整/);
  assert.equal(mock.calls.modify, 0);
  assert.equal(mock.state.followings.length, 5);
  assert.equal(engine.makeBackupJson(), null);
});

test('暂停与继续：暂停后保留进度，继续完成剩余任务', async () => {
  const mock = createMockBili({ users: makeUsers(10) });
  const { engine } = makeEngine(mock, { config: { delayMs: 40, jitterMs: 0 } });
  await engine.initialize();

  const runPromise = engine.startRun();
  await waitFor(() => engine.getSnapshot().success >= 1);
  assert.equal(engine.pause(), true);
  await runPromise;

  const paused = engine.getSnapshot();
  assert.equal(paused.status, 'paused');
  assert.ok(paused.success >= 1 && paused.success < 10, '应在全部完成前暂停');
  assert.equal(paused.remaining, 10 - paused.success);
  assert.equal(mock.calls.modify, paused.success);

  const resumed = await engine.startRun();
  assert.equal(resumed.status, 'done');
  assert.equal(resumed.success, 10);
  assert.equal(resumed.remaining, 0);
  assert.equal(mock.state.followings.length, 0);
});

test('连续失败保护：达到阈值自动暂停，重试失败项后可继续', async () => {
  const users = makeUsers(6);
  const failMids = users.slice(0, 3).map((u) => [u.mid, { code: 40061, message: '用户不存在' }]);
  const mock = createMockBili({ users, failMids });
  const { engine } = makeEngine(mock);
  await engine.initialize();

  const stopped = await engine.startRun();

  assert.equal(stopped.status, 'blocked');
  assert.equal(stopped.error.kind, 'failure-limit');
  assert.equal(stopped.failed, 3);
  assert.equal(stopped.remaining, 3);
  assert.equal(mock.calls.modify, 3);

  mock.state.failMids.clear();
  const finished = await engine.startRun({ retryFailed: true });

  assert.equal(finished.status, 'done');
  assert.equal(finished.success, 6);
  assert.equal(finished.failed, 0);
  assert.equal(finished.remaining, 0);
  assert.equal(mock.state.followings.length, 0);
});

test('完成后有失败项：刷新后仍恢复失败清单，并可在重试后清零', async () => {
  const users = makeUsers(6);
  const failMids = new Map(
    users.slice(4).map((user) => [user.mid, { code: 40061, message: '用户不存在' }])
  );
  const mock = createMockBili({ users, failMids });
  const storage = makeMemoryStorage();
  const first = makeEngine(mock, { storage });
  await first.engine.initialize();

  const done = await first.engine.startRun();
  assert.equal(done.status, 'done');
  assert.equal(done.success, 4);
  assert.equal(done.failed, 2);
  assert.equal(done.remaining, 0);
  assert.equal(mock.calls.modify, 6);
  assert.equal(mock.state.followings.length, 2);

  mock.state.failMids.clear();
  const second = makeEngine(mock, { storage });
  const restored = await second.engine.initialize();
  assert.equal(restored.status, 'restored');
  assert.equal(restored.success, 4);
  assert.equal(restored.failed, 2);
  assert.equal(restored.remaining, 0);
  assert.equal(mock.calls.followings, 1, '恢复已完成任务不应重新读取列表');
  assert.equal(mock.calls.modify, 6, '恢复本身不应发取关请求');

  const retried = await second.engine.startRun({ retryFailed: true });
  assert.equal(retried.status, 'done');
  assert.equal(retried.success, 6);
  assert.equal(retried.failed, 0);
  assert.equal(retried.remaining, 0);
  assert.equal(mock.state.followings.length, 0);
  assert.equal(mock.calls.modify, 8);
});

test('空关注列表：ready 且不执行任何修改', async () => {
  const mock = createMockBili({ users: [] });
  const { engine } = makeEngine(mock);

  const snapshot = await engine.initialize();
  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.total, 0);
  assert.equal(snapshot.remaining, 0);

  const after = await engine.startRun();
  assert.equal(after.status, 'ready');
  assert.equal(mock.calls.modify, 0);
  assert.equal(mock.calls.followings, 1);
});

test('断点状态损坏或被清空：安全退回重新读取', async () => {
  const mock = createMockBili({ users: makeUsers(3) });
  const storage = makeMemoryStorage();
  storage.setItem(helpers.stateKey(10001), JSON.stringify({ version: 1, mid: 99999, followers: [] }));
  const { engine } = makeEngine(mock, { storage });

  const snapshot = await engine.initialize();
  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.total, 3);
  assert.equal(mock.calls.followings, 1);
});
