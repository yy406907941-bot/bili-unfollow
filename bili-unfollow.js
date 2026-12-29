/*!
 * bili-unfollow v1.0.1
 * 哔哩哔哩关注列表清理工具 · 浏览器控制台脚本
 *
 * 用法：登录 bilibili.com 后，打开开发者工具 Console，粘贴本文件全部内容并回车。
 * 特性：先备份再取关 · 二次确认 · 限速与批次休息 · 风控立即停止 · 本地断点续跑。
 *
 * 隐私：只请求 api.bilibili.com 的官方接口与本机浏览器存储；仅在当前页面内读取
 *       bili_jct 以完成取关，不保存、不向任何第三方发送 Cookie / CSRF / 关注列表。
 *       备份仅保存在本机。
 *
 * 说明：非 B 站官方工具；取关不可撤销。接口与风控策略可能变化，请自行评估风险。
 * License: MIT
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.BiliUnfollow = api;
    if (!root.__BILI_UNFOLLOW_NO_AUTORUN__) {
      const boot = function () {
        try {
          api.mount();
        } catch (err) {
          console.error('[BiliUnfollow] 启动失败：', err);
        }
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
      } else {
        boot();
      }
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = '1.0.1';
  const TOOL_NAME = 'bili-unfollow';
  const STATE_PREFIX = 'bili-unfollow:v1:state:';

  const DEFAULT_CONFIG = Object.freeze({
    apiBase: 'https://api.bilibili.com',
    pageSize: 50,
    pageDelayMs: 450,
    delayMs: 3000,
    jitterMs: 800,
    breakEvery: 50,
    breakMs: 45000,
    maxConsecutiveFailures: 3,
    listAttempts: 2,
    allowNonBilibili: false,
  });

  const AUTH_CODES = new Map([
    [-101, '登录状态已失效或当前未登录，请先登录 B 站并刷新页面后再试。'],
    [-102, '账号已被封停，无法继续操作。'],
    [-111, 'CSRF 校验失败，请刷新页面后重试。'],
  ]);
  const RISK_CODES = new Set([-352, -412, -509, -799]);
  const PERMANENT_FAILURE_CODES = new Map([
    [22001, '不能对自己进行此操作'],
    [22002, '因对方隐私设置，无法完成操作'],
    [22003, '关注失败，请先将对方移出黑名单'],
    [22008, '黑名单达到上限'],
    [22009, '已达到关注上限'],
    [22013, '账号已注销，无法完成操作'],
    [22014, '已经关注该用户，无法重复关注'],
    [22120, '重复加入黑名单'],
    [40061, '用户不存在'],
  ]);

  /* ------------------------------------------------------------------ *
   * 基础工具
   * ------------------------------------------------------------------ */

  function clampNumber(value, fallback, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function resolveConfig(overrides) {
    const external =
      typeof globalThis !== 'undefined' && globalThis.__BILI_UNFOLLOW_CONFIG__
        ? globalThis.__BILI_UNFOLLOW_CONFIG__
        : {};
    const raw = Object.assign({}, DEFAULT_CONFIG, external, overrides || {});
    return {
      apiBase: String(raw.apiBase || DEFAULT_CONFIG.apiBase).replace(/\/+$/, ''),
      pageSize: Math.floor(clampNumber(raw.pageSize, 50, 1, 50)),
      pageDelayMs: Math.floor(clampNumber(raw.pageDelayMs, 450, 0, 60000)),
      delayMs: Math.floor(clampNumber(raw.delayMs, 3000, 0, 600000)),
      jitterMs: Math.floor(clampNumber(raw.jitterMs, 800, 0, 600000)),
      breakEvery: Math.floor(clampNumber(raw.breakEvery, 50, 0, 100000)),
      breakMs: Math.floor(clampNumber(raw.breakMs, 45000, 0, 3600000)),
      maxConsecutiveFailures: Math.floor(clampNumber(raw.maxConsecutiveFailures, 3, 1, 100)),
      listAttempts: Math.floor(clampNumber(raw.listAttempts, 2, 1, 5)),
      allowNonBilibili: Boolean(raw.allowNonBilibili),
    };
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function timestampForFile(ts) {
    const d = new Date(Number(ts) || Date.now());
    return (
      String(d.getFullYear()) +
      pad2(d.getMonth() + 1) +
      pad2(d.getDate()) +
      '-' +
      pad2(d.getHours()) +
      pad2(d.getMinutes()) +
      pad2(d.getSeconds())
    );
  }

  function formatClock(ts) {
    const d = new Date(Number(ts) || Date.now());
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function formatDateTime(ts) {
    const d = new Date(Number(ts) || Date.now());
    return (
      d.getFullYear() +
      '-' +
      pad2(d.getMonth() + 1) +
      '-' +
      pad2(d.getDate()) +
      ' ' +
      pad2(d.getHours()) +
      ':' +
      pad2(d.getMinutes())
    );
  }

  function formatSeconds(ms) {
    const s = Number(ms) / 1000;
    if (s >= 60) {
      const m = Math.floor(s / 60);
      const rem = Math.round(s % 60);
      return m + ' 分' + (rem ? ' ' + rem + ' 秒' : '');
    }
    return (Math.round(s * 10) / 10).toString().replace(/\.0$/, '') + ' 秒';
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function csvCell(value) {
    const s = value == null ? '' : String(value);
    if (/[",\r\n]/.test(s) || /^\s|\s$/.test(s)) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }

  function makeError(message, meta) {
    const err = new Error(message);
    Object.assign(err, meta || {});
    return err;
  }

  function errorFields(err) {
    return {
      kind: (err && err.kind) || 'unknown',
      message: (err && err.message) || String(err),
      code: err && err.code != null ? err.code : null,
      httpStatus: err && err.httpStatus != null ? err.httpStatus : null,
    };
  }

  function slimFollower(user) {
    return {
      mid: Number(user.mid),
      uname: String(user.uname != null ? user.uname : user.name != null ? user.name : ''),
      attribute: Number.isFinite(Number(user.attribute)) ? Number(user.attribute) : 2,
      mtime: Number(user.mtime) || 0,
      special: Number(user.special) || 0,
    };
  }

  function memoryStorage() {
    const map = new Map();
    return {
      getItem: function (key) {
        return map.has(key) ? map.get(key) : null;
      },
      setItem: function (key, value) {
        map.set(key, String(value));
      },
      removeItem: function (key) {
        map.delete(key);
      },
    };
  }

  function getDefaultStorage() {
    try {
      if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
        const probe = '__bili_unfollow_probe__';
        globalThis.localStorage.setItem(probe, '1');
        globalThis.localStorage.removeItem(probe);
        return globalThis.localStorage;
      }
    } catch (err) {
      /* localStorage 不可用或已满，退回内存存储 */
    }
    return memoryStorage();
  }

  function readCookie(name) {
    if (typeof document === 'undefined' || !document.cookie) return '';
    const pattern = new RegExp('(?:^|;\\s*)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)');
    const match = document.cookie.match(pattern);
    if (!match) return '';
    try {
      return decodeURIComponent(match[1]);
    } catch (err) {
      return match[1];
    }
  }

  function stateKey(mid) {
    return STATE_PREFIX + String(mid);
  }

  function isBilibiliHost() {
    if (typeof location === 'undefined') return false;
    const host = String(location.hostname || '').toLowerCase();
    return host === 'bilibili.com' || host.endsWith('.bilibili.com');
  }

  function isRiskResponse(httpStatus, code) {
    return (
      httpStatus === 429 ||
      httpStatus === 412 ||
      httpStatus === 403 ||
      RISK_CODES.has(code)
    );
  }

  function riskMessage(httpStatus, payload) {
    const code = payload && typeof payload.code === 'number' ? payload.code : null;
    const tags = [];
    if (code != null) tags.push('code ' + code);
    if (httpStatus && httpStatus !== 200) tags.push('HTTP ' + httpStatus);
    return (
      '触发 B 站风控或请求拦截（' +
      (tags.join(' / ') || '未知状态') +
      '）。已立即停止并保存进度，不会自动重试；请等待一段时间后再继续。'
    );
  }

  /* ------------------------------------------------------------------ *
   * 引擎：读取、备份、取关、状态持久化
   * ------------------------------------------------------------------ */

  function createEngine(options) {
    const opts = options || {};
    const deps = opts.deps || {};
    const cfg = resolveConfig(opts);

    const fetchImpl =
      deps.fetchImpl ||
      function (url, init) {
        return globalThis.fetch(url, init);
      };
    const getCsrf =
      deps.getCsrf ||
      function () {
        return readCookie('bili_jct');
      };
    const storage = deps.storage || getDefaultStorage();
    const sleepFn =
      deps.sleep ||
      function (ms) {
        return new Promise(function (resolve) {
          setTimeout(resolve, ms);
        });
      };
    const nowFn = deps.now || function () { return Date.now(); };
    const randomFn = deps.random || function () { return Math.random(); };

    let status = 'idle';
    let account = null;
    let csrf = '';
    let list = [];
    let rawFollowers = null;
    let pending = [];
    let results = {};
    let logs = [];
    let error = null;
    let createdAt = null;
    let updatedAt = null;
    let restored = false;
    let pauseRequested = false;
    let disposed = false;
    let storageOk = true;
    let storageWarned = false;
    const listeners = new Set();

    function addLog(message, level) {
      logs.push({
        at: nowFn(),
        level: level || 'info',
        message: String(message),
      });
      if (logs.length > 200) logs.splice(0, logs.length - 200);
    }

    function emit() {
      if (disposed) return;
      const snapshot = getSnapshot();
      listeners.forEach(function (listener) {
        try {
          listener(snapshot);
        } catch (err) {
          /* 单个 UI 回调异常不影响任务 */
        }
      });
    }

    function subscribe(listener) {
      if (typeof listener !== 'function') return function () {};
      listeners.add(listener);
      return function () {
        listeners.delete(listener);
      };
    }

    function computeStats() {
      let success = 0;
      let failed = 0;
      Object.keys(results).forEach(function (mid) {
        const r = results[mid];
        if (!r) return;
        if (r.status === 'success') success += 1;
        else if (r.status === 'failed') failed += 1;
      });
      return {
        total: list.length,
        success: success,
        failed: failed,
        remaining: pending.length,
        processed: success + failed,
      };
    }

    function getTiming() {
      return {
        delayMs: cfg.delayMs,
        jitterMs: cfg.jitterMs,
        breakEvery: cfg.breakEvery,
        breakMs: cfg.breakMs,
        pageDelayMs: cfg.pageDelayMs,
      };
    }

    function getSnapshot() {
      const stats = computeStats();
      const percent =
        stats.total > 0
          ? Math.max(0, Math.min(100, Math.round((stats.processed / stats.total) * 100)))
          : 0;
      return {
        version: VERSION,
        status: status,
        pausing: pauseRequested && status === 'running',
        account: account ? { mid: account.mid, uname: account.uname } : null,
        total: stats.total,
        processed: stats.processed,
        success: stats.success,
        failed: stats.failed,
        remaining: stats.remaining,
        percent: percent,
        logs: logs.slice(),
        error: error ? Object.assign({}, error) : null,
        restored: restored,
        createdAt: createdAt,
        updatedAt: updatedAt,
        timing: getTiming(),
        storageOk: storageOk,
        csrfReady: Boolean(csrf),
        hasBackup: Boolean(rawFollowers || list.length),
      };
    }

    function readSaved(mid) {
      if (!storage || typeof storage.getItem !== 'function') return null;
      let text = null;
      try {
        text = storage.getItem(stateKey(mid));
      } catch (err) {
        return null;
      }
      if (!text) return null;
      try {
        return normalizeSaved(JSON.parse(text), mid);
      } catch (err) {
        return null;
      }
    }

    function normalizeSaved(saved, mid) {
      if (!saved || typeof saved !== 'object' || Number(saved.mid) !== Number(mid)) return null;
      if (!Array.isArray(saved.followers)) return null;
      const followers = [];
      const seen = new Set();
      saved.followers.forEach(function (raw) {
        if (!raw || !Number.isFinite(Number(raw.mid))) return;
        const item = slimFollower(raw);
        if (seen.has(item.mid)) return;
        seen.add(item.mid);
        followers.push(item);
      });
      if (!followers.length) return null;
      const byMid = new Map(followers.map(function (f) { return [f.mid, f]; }));
      const savedPending = Array.isArray(saved.pending) ? saved.pending : [];
      const pendingList = [];
      const pendingSeen = new Set();
      savedPending.forEach(function (raw) {
        const id = Number(raw);
        if (!byMid.has(id) || pendingSeen.has(id)) return;
        pendingSeen.add(id);
        pendingList.push(id);
      });
      const savedResults = {};
      if (saved.results && typeof saved.results === 'object') {
        Object.keys(saved.results).forEach(function (key) {
          const id = Number(key);
          const r = saved.results[key];
          if (!byMid.has(id) || !r || (r.status !== 'success' && r.status !== 'failed')) return;
          if (pendingSeen.has(id)) return;
          const item = {
            status: r.status,
            uname: String(r.uname != null ? r.uname : byMid.get(id).uname),
            at: Number(r.at) || 0,
          };
          if (r.note) item.note = String(r.note);
          if (r.message) item.message = String(r.message);
          if (r.code != null) item.code = r.code;
          savedResults[id] = item;
        });
      }
      return {
        version: 1,
        mid: Number(saved.mid),
        uname: String(saved.uname || ''),
        createdAt: Number(saved.createdAt) || nowFn(),
        updatedAt: Number(saved.updatedAt) || nowFn(),
        status: String(saved.status || 'paused'),
        total: Number.isFinite(Number(saved.total)) ? Number(saved.total) : followers.length,
        followers: followers,
        pending: pendingList,
        results: savedResults,
        lastError: saved.lastError && typeof saved.lastError === 'object' ? saved.lastError : null,
      };
    }

    function applySaved(saved) {
      rawFollowers = null;
      list = saved.followers;
      pending = saved.pending.slice();
      results = Object.assign({}, saved.results);
      createdAt = saved.createdAt;
      updatedAt = saved.updatedAt;
      restored = true;
    }

    function persist() {
      if (!account || typeof storage.setItem !== 'function') return;
      const payload = {
        version: 1,
        mid: account.mid,
        uname: account.uname,
        createdAt: createdAt || nowFn(),
        updatedAt: nowFn(),
        status: status,
        total: list.length,
        followers: list.map(slimFollower),
        pending: pending.slice(),
        results: results,
        lastError: error ? Object.assign({}, error) : null,
      };
      try {
        storage.setItem(stateKey(account.mid), JSON.stringify(payload));
        storageOk = true;
      } catch (err) {
        storageOk = false;
        if (!storageWarned) {
          storageWarned = true;
          addLog(
            '浏览器本地存储写入失败（可能空间不足）。刷新后将无法续跑，请立即导出备份并保持页面打开。',
            'error'
          );
          emit();
        }
      }
    }

    async function rawRequest(url, init) {
      let response;
      try {
        // 跨子域请求（space/www.bilibili.com → api.bilibili.com）必须显式带上 Cookie。
        response = await fetchImpl(url, Object.assign({ credentials: 'include' }, init || {}));
      } catch (err) {
        throw makeError(
          '网络请求失败：' + (err && err.message ? err.message : String(err)) + '。请检查网络后重试。',
          { kind: 'network' }
        );
      }
      const httpStatus = response && Number(response.status) ? Number(response.status) : 0;
      let text = '';
      try {
        text = await response.text();
      } catch (err) {
        throw makeError('读取接口响应失败，请检查网络后重试。', { kind: 'network', httpStatus: httpStatus });
      }
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch (err) {
        if (isRiskResponse(httpStatus, null)) {
          throw makeError(riskMessage(httpStatus, null), { kind: 'risk', httpStatus: httpStatus });
        }
        throw makeError(
          '接口返回了非 JSON 内容（HTTP ' + httpStatus + '），可能被风控或接口已调整。',
          { kind: 'parse', httpStatus: httpStatus }
        );
      }
      const code = payload && typeof payload.code === 'number' ? payload.code : null;
      if (isRiskResponse(httpStatus, code)) {
        throw makeError(riskMessage(httpStatus, payload), {
          kind: 'risk',
          httpStatus: httpStatus,
          code: code,
        });
      }
      if (httpStatus === 401 || AUTH_CODES.has(code)) {
        throw makeError(AUTH_CODES.get(code) || '登录状态已失效，请重新登录后再试。', {
          kind: 'auth',
          httpStatus: httpStatus,
          code: code,
        });
      }
      if (httpStatus >= 400) {
        throw makeError(
          '接口请求失败（HTTP ' +
            httpStatus +
            '）' +
            (payload && payload.message ? '：' + payload.message : ''),
          { kind: 'http', httpStatus: httpStatus, code: code }
        );
      }
      if (!payload || typeof payload !== 'object') {
        throw makeError('接口返回内容为空或格式异常，可能被风控或接口已调整。', {
          kind: 'parse',
          httpStatus: httpStatus,
        });
      }
      return { httpStatus: httpStatus, payload: payload, code: code };
    }

    async function requestData(url, init) {
      const res = await rawRequest(url, init);
      if (res.code !== 0) {
        const message = res.payload && res.payload.message ? res.payload.message : '未知错误';
        throw makeError('接口返回错误：' + res.code + '（' + message + '）', {
          kind: 'api',
          code: res.code,
          httpStatus: res.httpStatus,
        });
      }
      return res.payload.data;
    }

    async function fetchNav() {
      let data;
      try {
        data = await requestData(cfg.apiBase + '/x/web-interface/nav', { method: 'GET' });
      } catch (err) {
        if (err && err.kind === 'auth') {
          throw makeError('当前未登录 B 站，或登录状态已失效。请先登录后刷新页面再试。', {
            kind: 'auth',
            code: err.code != null ? err.code : -101,
          });
        }
        throw err;
      }
      if (!data || !data.isLogin || !data.mid) {
        throw makeError('当前未登录 B 站，或登录状态已失效。请先登录后刷新页面再试。', {
          kind: 'auth',
          code: -101,
        });
      }
      return {
        mid: Number(data.mid),
        uname: String(data.uname || '未命名账号'),
      };
    }

    async function fetchAllFollowings() {
      let expected = null;
      let loggedTotal = false;
      const raw = [];
      const seen = new Set();
      const maxPages = 1000;
      let pn = 1;
      while (pn <= maxPages) {
        const url =
          cfg.apiBase +
          '/x/relation/followings?vmid=' +
          encodeURIComponent(String(account.mid)) +
          '&pn=' +
          pn +
          '&ps=' +
          cfg.pageSize +
          '&order_type=';
        const data = await requestData(url, { method: 'GET' });
        if (!data || !Array.isArray(data.list)) {
          throw makeError('关注列表接口返回格式异常（缺少 list），已停止，未做任何修改。', {
            kind: 'parse',
          });
        }
        if (expected === null && data.total != null && Number.isFinite(Number(data.total))) {
          expected = Math.max(0, Number(data.total));
        }
        if (!loggedTotal && expected !== null) {
          loggedTotal = true;
          addLog('接口报告共 ' + expected + ' 个关注，正在分页读取…', 'info');
          emit();
        }
        const page = data.list;
        for (let i = 0; i < page.length; i += 1) {
          const item = page[i];
          if (!item || !Number.isFinite(Number(item.mid))) {
            throw makeError('关注列表中出现无效的用户数据，已停止，未做任何修改。', {
              kind: 'parse',
            });
          }
          const mid = Number(item.mid);
          if (seen.has(mid)) continue;
          seen.add(mid);
          raw.push(item);
        }
        if (page.length === 0) break;
        if (expected !== null && raw.length >= expected) break;
        if (page.length < cfg.pageSize) break;
        pn += 1;
        if (pn <= maxPages) await sleepFn(cfg.pageDelayMs);
      }
      if (expected !== null && raw.length < expected) {
        throw makeError(
          '关注列表读取不完整：接口报告 ' +
            expected +
            ' 个，实际只读取到 ' +
            raw.length +
            ' 个。为避免遗漏，已中止且未做任何修改，请稍后重试。',
          { kind: 'incomplete' }
        );
      }
      if (raw.length === 0 && expected !== null && expected > 0) {
        throw makeError('关注列表为空但接口报告 ' + expected + ' 个关注，已中止且未做任何修改。', {
          kind: 'incomplete',
        });
      }
      return { raw: raw, slim: raw.map(slimFollower), expected: expected };
    }

    async function loadListWithRetry() {
      const attempts = Math.max(1, cfg.listAttempts);
      let lastError = null;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          return await fetchAllFollowings();
        } catch (err) {
          lastError = err;
          const retryable =
            err &&
            (err.kind === 'network' || err.kind === 'incomplete' || err.kind === 'parse');
          if (!retryable || err.kind === 'risk' || err.kind === 'auth' || attempt >= attempts) {
            throw err;
          }
          addLog(
            '读取列表失败（' + err.message + '），' + formatSeconds(1500) + '后重试…',
            'warn'
          );
          emit();
          await sleepFn(1500);
        }
      }
      throw lastError;
    }

    async function loadFresh() {
      status = 'loading';
      error = null;
      restored = false;
      emit();
      addLog('正在读取关注列表…', 'info');
      emit();
      const data = await loadListWithRetry();
      rawFollowers = data.raw;
      list = data.slim;
      pending = list.map(function (f) { return f.mid; });
      results = {};
      createdAt = nowFn();
      updatedAt = createdAt;
      status = 'ready';
      persist();
      if (list.length === 0) {
        addLog('当前关注列表为空，没有需要取关的 UP 主。', 'success');
      } else {
        addLog(
          '已读取 ' +
            list.length +
            ' 个关注。备份已保存到本机；点击开始并确认前，不会取关任何人。',
          'success'
        );
      }
      emit();
    }

    function handleInitError(err) {
      const fields = errorFields(err);
      error = fields;
      status = 'error';
      addLog(fields.message, 'error');
      emit();
    }

    async function initialize() {
      if (status === 'running' || status === 'loading') return getSnapshot();
      logs = [];
      error = null;
      restored = false;
      rawFollowers = null;
      account = null;
      list = [];
      pending = [];
      results = {};
      createdAt = null;
      updatedAt = null;
      pauseRequested = false;
      status = 'loading';
      emit();
      addLog('正在检查登录状态…', 'info');
      emit();
      try {
        const latestCsrf = String(getCsrf() || '').trim();
        const nav = await fetchNav();
        account = nav;
        addLog('已连接账号：' + nav.uname + '（UID ' + nav.mid + '）', 'success');
        emit();
        if (!latestCsrf) {
          throw makeError(
            '未找到 bili_jct Cookie，无法执行取关。请确认已登录 B 站，并在 bilibili.com 页面运行本脚本。',
            { kind: 'auth' }
          );
        }
        csrf = latestCsrf;
        const saved = readSaved(account.mid);
        const savedHasFailed = Boolean(
          saved &&
            Object.keys(saved.results).some(function (key) {
              return saved.results[key] && saved.results[key].status === 'failed';
            })
        );
        if (saved && (saved.pending.length > 0 || savedHasFailed)) {
          applySaved(saved);
          status = 'restored';
          let successCount = 0;
          let failedCount = 0;
          Object.keys(results).forEach(function (key) {
            if (results[key] && results[key].status === 'success') successCount += 1;
            if (results[key] && results[key].status === 'failed') failedCount += 1;
          });
          if (pending.length > 0) {
            addLog(
              '发现上次未完成的任务（' +
                formatDateTime(createdAt) +
                '）：已取关 ' +
                successCount +
                ' 个，剩余 ' +
                pending.length +
                ' 个。点击“继续取关”才会继续操作。',
              'warn'
            );
          } else {
            addLog(
              '发现上次已处理完的任务（' +
                formatDateTime(createdAt) +
                '）：成功 ' +
                successCount +
                ' 个，失败 ' +
                failedCount +
                ' 个。可导出失败清单，或点击“重试失败项”。',
              'warn'
            );
          }
          emit();
          return getSnapshot();
        }
        await loadFresh();
        return getSnapshot();
      } catch (err) {
        handleInitError(err);
        return getSnapshot();
      }
    }

    function sleepInterruptible(ms) {
      return new Promise(function (resolve) {
        const total = Math.max(0, Math.floor(Number(ms) || 0));
        if (total <= 0) return resolve();
        const deadline = nowFn() + total;
        let timer = null;
        const tick = function () {
          timer = null;
          if (disposed || pauseRequested) return resolve();
          const left = deadline - nowFn();
          if (left <= 0) return resolve();
          timer = setTimeout(tick, Math.min(200, left));
        };
        timer = setTimeout(tick, Math.min(200, total));
      });
    }

    async function verifyRelation(mid) {
      let raw;
      try {
        raw = await rawRequest(
          cfg.apiBase + '/x/relation?fid=' + encodeURIComponent(String(mid)),
          { method: 'GET' }
        );
      } catch (err) {
        return Object.assign({ outcome: 'fatal' }, errorFields(err));
      }
      if (raw.code !== 0) {
        return {
          outcome: 'fatal',
          kind: 'api',
          code: raw.code,
          message:
            '无法确认用户 ' +
            mid +
            ' 的当前关注状态（关系查询返回 ' +
            raw.code +
            '）。已停止并保留该用户为待处理。',
        };
      }
      const attribute = Number(raw.payload && raw.payload.data ? raw.payload.data.attribute : NaN);
      if (attribute === 0 || attribute === 128) return { outcome: 'unfollowed' };
      if (attribute === 1 || attribute === 2 || attribute === 6) return { outcome: 'still-following' };
      return {
        outcome: 'fatal',
        kind: 'parse',
        message: '无法确认用户 ' + mid + ' 的当前关注状态（未知关系属性）。已停止并保留为待处理。',
      };
    }

    async function attemptUnfollow(mid) {
      let raw;
      try {
        raw = await rawRequest(cfg.apiBase + '/x/relation/modify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          },
          body:
            'fid=' +
            encodeURIComponent(String(mid)) +
            '&act=2&re_src=11&csrf=' +
            encodeURIComponent(csrf),
        });
      } catch (err) {
        return Object.assign({ outcome: 'fatal' }, errorFields(err));
      }
      if (raw.code === 0) return { outcome: 'success' };
      if (raw.code != null && PERMANENT_FAILURE_CODES.has(raw.code)) {
        const serverMessage =
          raw.payload && raw.payload.message && raw.payload.message !== '0'
            ? '（' + raw.payload.message + '）'
            : '';
        return {
          outcome: 'failure',
          code: raw.code,
          message: raw.code + '：' + PERMANENT_FAILURE_CODES.get(raw.code) + serverMessage,
        };
      }
      // -400 或未知错误：不盲目重试，先用只读接口确认是否已经不在关注列表。
      const verify = await verifyRelation(mid);
      if (verify.outcome === 'fatal') return verify;
      if (verify.outcome === 'unfollowed') {
        return { outcome: 'success', note: '接口返回异常，但已确认当前未关注' };
      }
      return {
        outcome: 'failure',
        code: raw.code,
        message:
          '取关接口返回 ' +
          (raw.code != null ? raw.code : '异常') +
          (raw.payload && raw.payload.message ? '（' + raw.payload.message + '）' : '') +
          '，且当前仍为关注状态',
      };
    }

    function pause() {
      if (status !== 'running') return false;
      if (!pauseRequested) {
        pauseRequested = true;
        addLog('正在暂停：等待当前请求结束后停止…', 'warn');
        emit();
      }
      return true;
    }

    function clearPauseIfIdle() {
      if (status !== 'running') pauseRequested = false;
    }

    async function runQueue(opts) {
      const runOpts = opts || {};
      pauseRequested = false;
      error = null;

      if (runOpts.retryFailed) {
        const failedMids = Object.keys(results)
          .filter(function (key) {
            return results[key] && results[key].status === 'failed';
          })
          .map(Number);
        failedMids.forEach(function (mid) {
          if (!pending.includes(mid)) pending.push(mid);
          delete results[mid];
        });
        if (failedMids.length) addLog('将重试 ' + failedMids.length + ' 个失败项。', 'warn');
      }

      if (!pending.length) {
        if (status !== 'done' && status !== 'ready') {
          status = 'done';
          persist();
          emit();
        }
        return;
      }

      const latestCsrf = String(getCsrf() || '').trim();
      if (latestCsrf) csrf = latestCsrf;
      if (!csrf) {
        error = {
          kind: 'auth',
          message: '未找到 bili_jct Cookie，无法执行取关。请重新登录并刷新页面后再试。',
          code: -111,
        };
        status = 'blocked';
        addLog(error.message, 'error');
        persist();
        emit();
        return;
      }

      const limitRaw = Number(runOpts.limit);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : Infinity;

      status = 'running';
      persist();
      emit();

      let processedThisRun = 0;
      let firstRequest = true;
      let consecutiveFailures = 0;
      let longBreakDone = 0;

      while (pending.length > 0) {
        if (disposed) {
          status = 'paused';
          persist();
          return;
        }
        if (pauseRequested) {
          status = 'paused';
          addLog('已暂停，剩余 ' + pending.length + ' 个；进度已保存。', 'warn');
          persist();
          emit();
          return;
        }
        if (processedThisRun >= limit) {
          status = 'paused';
          addLog(
            '已达到本次运行上限（' +
              limit +
              ' 个），剩余 ' +
              pending.length +
              ' 个已保存。再次点击继续即可接着处理。',
            'warn'
          );
          persist();
          emit();
          return;
        }

        if (!firstRequest) {
          const delay = cfg.delayMs + Math.floor(randomFn() * (cfg.jitterMs + 1));
          if (delay > 0) {
            // 仅对真实节奏输出等待日志；测试/极速配置下避免刷屏和 “等待 0 秒”。
            if (delay >= 500) {
              addLog('等待 ' + formatSeconds(delay) + ' 后处理下一个…', 'muted');
              emit();
            }
            await sleepInterruptible(delay);
            if (pauseRequested || disposed) continue;
          }
        }

        if (
          !firstRequest &&
          cfg.breakEvery > 0 &&
          processedThisRun > 0 &&
          processedThisRun % cfg.breakEvery === 0 &&
          longBreakDone < Math.floor(processedThisRun / cfg.breakEvery)
        ) {
          longBreakDone = Math.floor(processedThisRun / cfg.breakEvery);
          if (cfg.breakMs > 0) {
            addLog(
              '已连续处理 ' +
                processedThisRun +
                ' 个，按保护策略休息 ' +
                formatSeconds(cfg.breakMs) +
                '，避免触发风控…',
              'warn'
            );
            emit();
            await sleepInterruptible(cfg.breakMs);
            if (pauseRequested || disposed) continue;
          }
        }

        firstRequest = false;
        const mid = pending[0];
        const item = list.find(function (f) { return f.mid === mid; });
        const uname = item ? item.uname || '未命名 UP' : '未命名 UP';
        addLog('正在取关 ' + uname + '（UID ' + mid + '）…', 'info');
        emit();

        const outcome = await attemptUnfollow(mid);

        if (outcome.outcome === 'fatal') {
          error = {
            kind: outcome.kind || 'unknown',
            message: outcome.message,
            code: outcome.code != null ? outcome.code : null,
            httpStatus: outcome.httpStatus != null ? outcome.httpStatus : null,
          };
          status = 'blocked';
          addLog(error.message, 'error');
          addLog('已停止，剩余 ' + pending.length + ' 个保留在队列中。', 'warn');
          persist();
          emit();
          return;
        }

        if (outcome.outcome === 'success') {
          const r = {
            status: 'success',
            uname: uname,
            at: nowFn(),
          };
          if (outcome.note) r.note = outcome.note;
          results[mid] = r;
          pending.shift();
          consecutiveFailures = 0;
          processedThisRun += 1;
          addLog(
            '已取关 ' + uname + '（UID ' + mid + '）' + (outcome.note ? ' · ' + outcome.note : ''),
            'success'
          );
        } else {
          results[mid] = {
            status: 'failed',
            uname: uname,
            at: nowFn(),
            code: outcome.code != null ? outcome.code : null,
            message: outcome.message || '未知错误',
          };
          pending.shift();
          consecutiveFailures += 1;
          processedThisRun += 1;
          addLog('失败 ' + uname + '（UID ' + mid + '）：' + (outcome.message || '未知错误'), 'error');
        }

        persist();
        emit();

        if (consecutiveFailures >= cfg.maxConsecutiveFailures && pending.length > 0) {
          error = {
            kind: 'failure-limit',
            message:
              '连续 ' +
              consecutiveFailures +
              ' 个账号操作失败，已自动暂停。请检查失败原因后再继续。',
          };
          status = 'blocked';
          addLog(error.message, 'error');
          addLog('剩余 ' + pending.length + ' 个保留在队列中。', 'warn');
          persist();
          emit();
          return;
        }
      }

      status = 'done';
      error = null;
      const stats = computeStats();
      if (stats.failed > 0) {
        addLog(
          '队列已处理完：成功 ' +
            stats.success +
            ' 个，失败 ' +
            stats.failed +
            ' 个。可导出失败清单，或在面板中点击“重试失败项”。',
          'warn'
        );
      } else {
        addLog('全部完成：已取关 ' + stats.success + ' 个 UP 主。', 'success');
      }
      persist();
      emit();
    }

    async function startRun(runOpts) {
      if (status === 'running' || status === 'loading') return getSnapshot();
      if (status === 'idle' || status === 'error') return getSnapshot();
      if (status === 'done' && !(runOpts && runOpts.retryFailed)) return getSnapshot();
      if (status === 'restored') {
        restored = false;
      }
      await runQueue(runOpts || {});
      return getSnapshot();
    }

    async function discardSaved() {
      if (status === 'running' || status === 'loading') return getSnapshot();
      if (account) {
        try {
          storage.removeItem(stateKey(account.mid));
        } catch (err) {
          /* ignore */
        }
      }
      rawFollowers = null;
      list = [];
      pending = [];
      results = {};
      createdAt = null;
      restored = false;
      error = null;
      if (!account) return initialize();
      try {
        await loadFresh();
      } catch (err) {
        handleInitError(err);
      }
      return getSnapshot();
    }

    function makeBackupJson() {
      if (!list.length && !rawFollowers) return null;
      const ts = nowFn();
      const followings = rawFollowers || list;
      const payload = {
        tool: TOOL_NAME,
        version: VERSION,
        fetchedAt: new Date(createdAt || ts).toISOString(),
        exportedAt: new Date(ts).toISOString(),
        account: account ? { mid: account.mid, uname: account.uname } : null,
        total: list.length,
        note: '本文件为关注列表备份，不含 Cookie、CSRF 或任何登录凭据。',
        followings: followings,
      };
      return {
        filename:
          'bili-following-backup-' +
          (account ? account.mid : 'unknown') +
          '-' +
          timestampForFile(ts) +
          '.json',
        text: JSON.stringify(payload, null, 2),
      };
    }

    function makeBackupCsv() {
      if (!list.length && !rawFollowers) return null;
      const ts = nowFn();
      const followings = rawFollowers || list;
      const rows = [
        ['mid', 'uname', 'attribute', 'follow_time', 'follow_time_unix', 'special', 'face', 'sign'],
      ];
      followings.forEach(function (u) {
        const mtime = Number(u.mtime) || 0;
        rows.push([
          u.mid,
          u.uname != null ? u.uname : u.name != null ? u.name : '',
          u.attribute != null ? u.attribute : '',
          mtime ? new Date(mtime * 1000).toISOString() : '',
          mtime || '',
          u.special != null ? u.special : '',
          u.face || '',
          u.sign || '',
        ]);
      });
      const text =
        '\ufeff' +
        rows
          .map(function (row) {
            return row.map(csvCell).join(',');
          })
          .join('\r\n') +
        '\r\n';
      return {
        filename:
          'bili-following-backup-' +
          (account ? account.mid : 'unknown') +
          '-' +
          timestampForFile(ts) +
          '.csv',
        text: text,
      };
    }

    function makeFailedCsv() {
      const failed = Object.keys(results)
        .map(function (key) { return { mid: Number(key), result: results[key] }; })
        .filter(function (entry) { return entry.result && entry.result.status === 'failed'; });
      if (!failed.length) return null;
      const rows = [['mid', 'uname', 'code', 'message', 'time']];
      failed.forEach(function (entry) {
        rows.push([
          entry.mid,
          entry.result.uname || '',
          entry.result.code != null ? entry.result.code : '',
          entry.result.message || '',
          entry.result.at ? new Date(entry.result.at).toISOString() : '',
        ]);
      });
      const text =
        '\ufeff' +
        rows
          .map(function (row) {
            return row.map(csvCell).join(',');
          })
          .join('\r\n') +
        '\r\n';
      return {
        filename:
          'bili-failed-' +
          (account ? account.mid : 'unknown') +
          '-' +
          timestampForFile(nowFn()) +
          '.csv',
        text: text,
      };
    }

    function note(message, level) {
      addLog(message, level || 'info');
      emit();
    }

    function dispose() {
      pauseRequested = true;
      disposed = true;
      listeners.clear();
    }

    return {
      version: VERSION,
      config: cfg,
      initialize: initialize,
      startRun: startRun,
      pause: pause,
      discardSaved: discardSaved,
      subscribe: subscribe,
      getSnapshot: getSnapshot,
      isBusy: function () { return status === 'running' || status === 'loading'; },
      isRunning: function () { return status === 'running'; },
      makeBackupJson: makeBackupJson,
      makeBackupCsv: makeBackupCsv,
      makeFailedCsv: makeFailedCsv,
      note: note,
      dispose: dispose,
    };
  }

  /* ------------------------------------------------------------------ *
   * 浏览器下载
   * ------------------------------------------------------------------ */

  function triggerDownload(filename, text, mime) {
    const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    // 不直接在主页面里点击 <a>：B 站等 SPA 会在 document/window 上全局拦截链接点击，
    // 把 blob: 下载地址误当成站内路由导航（实测会跳到 space.bilibili.comhttps://...）。
    // 在隐藏的同源 about:blank iframe 内触发下载，事件不会冒泡到主页面，下载仍使用主页面 origin。
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText =
      'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;border:0;opacity:0;pointer-events:none;';
    let cleanupTimer = null;
    function cleanup() {
      try {
        if (cleanupTimer) clearTimeout(cleanupTimer);
        frame.remove();
        URL.revokeObjectURL(url);
      } catch (err) {
        /* ignore */
      }
    }
    try {
      document.documentElement.appendChild(frame);
      const doc = frame.contentDocument;
      if (!doc) throw new Error('无法创建下载 iframe');
      const a = doc.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.style.display = 'none';
      (doc.body || doc.documentElement).appendChild(a);
      a.click();
      cleanupTimer = setTimeout(cleanup, 5000);
      return true;
    } catch (err) {
      cleanup();
      console.error('[BiliUnfollow] 触发下载失败：', err);
      return false;
    }
  }

  /* ------------------------------------------------------------------ *
   * 面板样式
   * ------------------------------------------------------------------ */

  const UI_STYLES = `
    :host {
      all: initial;
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 2147483646;
      color-scheme: light;
    }
    *, *::before, *::after { box-sizing: border-box; }
    .bu-panel {
      --pink: #fb7299;
      --pink-deep: #e95580;
      --pink-soft: #fff1f5;
      --blue: #00aeec;
      --blue-soft: #eef9ff;
      --ink: #1f2030;
      --muted: #7b7f92;
      --line: #f0e3e8;
      --paper: #ffffff;
      --soft: #fbf7f8;
      --ok: #0e9b73;
      --warn: #b86a12;
      --err: #d64545;
      position: relative;
      width: 396px;
      max-width: calc(100vw - 32px);
      background: var(--paper);
      border: 1px solid rgba(251, 114, 153, 0.24);
      border-radius: 20px;
      box-shadow: 0 24px 70px rgba(48, 24, 36, 0.26), 0 2px 10px rgba(48, 24, 36, 0.08);
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
      font-size: 14px;
      line-height: 1.5;
      color: var(--ink);
      text-align: left;
      -webkit-font-smoothing: antialiased;
    }
    button {
      font: inherit;
      color: inherit;
      border: 0;
      background: none;
      cursor: pointer;
      -webkit-tap-highlight-color: transparent;
    }
    button:disabled { cursor: not-allowed; }
    button:focus-visible {
      outline: 2px solid var(--blue);
      outline-offset: 2px;
    }
    .bu-head {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 14px 16px 13px;
      background: linear-gradient(135deg, #fff2f6 0%, #fffafb 48%, #eefaff 100%);
      border-bottom: 1px solid var(--line);
    }
    .bu-mark {
      width: 36px;
      height: 36px;
      flex: 0 0 36px;
      border-radius: 12px;
      display: grid;
      place-items: center;
      color: #fff;
      background: linear-gradient(140deg, #fb7299, #ff9db8);
      box-shadow: 0 6px 16px rgba(251, 114, 153, 0.34);
    }
    .bu-mark svg { width: 19px; height: 19px; display: block; }
    .bu-head-text { min-width: 0; flex: 1; }
    .bu-title-row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
    .bu-title { font-size: 15px; font-weight: 700; letter-spacing: 0.01em; }
    .bu-ver {
      font-size: 10px;
      font-weight: 600;
      color: #b04767;
      background: rgba(251, 114, 153, 0.13);
      border-radius: 999px;
      padding: 1px 7px;
      line-height: 1.6;
    }
    .bu-sub { font-size: 11.5px; color: var(--muted); margin-top: 1px; }
    .bu-close {
      width: 30px;
      height: 30px;
      flex: 0 0 30px;
      border-radius: 10px;
      display: grid;
      place-items: center;
      color: #857889;
      transition: background 0.15s ease, color 0.15s ease;
    }
    .bu-close:hover { background: rgba(251, 114, 153, 0.12); color: var(--pink-deep); }
    .bu-close svg { width: 16px; height: 16px; }
    .bu-body { padding: 14px 16px 14px; }
    .bu-account {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 12px;
    }
    .bu-avatar {
      width: 38px;
      height: 38px;
      flex: 0 0 38px;
      border-radius: 50%;
      display: grid;
      place-items: center;
      color: #fff;
      font-weight: 700;
      font-size: 16px;
      background: linear-gradient(140deg, #2b2f4a, #5b6287);
      box-shadow: inset 0 0 0 2px rgba(255, 255, 255, 0.35);
    }
    .bu-avatar.is-empty { background: #ece8ee; color: #9e96a7; }
    .bu-account-text { min-width: 0; flex: 1; }
    .bu-account-name {
      font-weight: 650;
      font-size: 13.5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .bu-account-meta { font-size: 11.5px; color: var(--muted); margin-top: 1px; }
    .bu-pill {
      flex: 0 0 auto;
      font-size: 11px;
      font-weight: 650;
      padding: 3px 9px;
      border-radius: 999px;
      background: #f3f0f4;
      color: #6f6977;
      white-space: nowrap;
    }
    .bu-pill.is-loading { background: var(--blue-soft); color: #0b7fae; }
    .bu-pill.is-ready { background: #f0faf6; color: #087a5a; }
    .bu-pill.is-restored { background: #fff7e8; color: var(--warn); }
    .bu-pill.is-running { background: var(--pink-soft); color: var(--pink-deep); }
    .bu-pill.is-paused { background: #fff7e8; color: var(--warn); }
    .bu-pill.is-blocked { background: #fff0f0; color: var(--err); }
    .bu-pill.is-done { background: #f0faf6; color: #087a5a; }
    .bu-pill.is-error { background: #fff0f0; color: var(--err); }
    .bu-stats {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 6px;
      margin-bottom: 11px;
    }
    .bu-stat {
      background: var(--soft);
      border: 1px solid #f4eaee;
      border-radius: 12px;
      padding: 8px 4px 7px;
      text-align: center;
      min-width: 0;
    }
    .bu-stat-value {
      font-size: 19px;
      line-height: 1.2;
      font-weight: 720;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.02em;
    }
    .bu-stat-value.is-pink { color: var(--pink-deep); }
    .bu-stat-value.is-ok { color: var(--ok); }
    .bu-stat-value.is-err { color: var(--err); }
    .bu-stat-label { font-size: 10.5px; color: var(--muted); margin-top: 2px; }
    .bu-progress-meta {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      font-size: 11.5px;
      color: var(--muted);
      margin-bottom: 5px;
    }
    .bu-progress-meta strong { color: var(--ink); font-weight: 650; }
    .bu-track {
      height: 7px;
      border-radius: 999px;
      background: #f3e9ed;
      overflow: hidden;
    }
    .bu-fill {
      height: 100%;
      width: 0;
      border-radius: 999px;
      background: linear-gradient(90deg, #fb7299 0%, #ff9bb6 55%, #37c3f0 100%);
      transition: width 0.35s ease;
    }
    .bu-banner {
      display: flex;
      gap: 8px;
      align-items: flex-start;
      margin-top: 11px;
      padding: 9px 11px;
      border-radius: 12px;
      font-size: 12px;
      line-height: 1.55;
      color: #565263;
      background: #f8f6f9;
      border: 1px solid #efeaf1;
      word-break: break-word;
    }
    .bu-banner.is-info { background: #f4faff; border-color: #dceffb; color: #33647d; }
    .bu-banner.is-success { background: #f1fbf7; border-color: #d4f1e5; color: #1d6b55; }
    .bu-banner.is-warn { background: #fffaf0; border-color: #f5e6c8; color: #82561c; }
    .bu-banner.is-error { background: #fff4f4; border-color: #f6dada; color: #9c3535; }
    .bu-banner svg { width: 15px; height: 15px; flex: 0 0 15px; margin-top: 1px; }
    .bu-log {
      margin-top: 11px;
      border-radius: 12px;
      background: #201f2d;
      color: #d9d6e4;
      padding: 8px 10px;
      height: 104px;
      overflow-y: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
      font-size: 10.8px;
      line-height: 1.6;
      scrollbar-width: thin;
      scrollbar-color: #56536b transparent;
    }
    .bu-log:empty { display: none; }
    .bu-log-row { display: flex; gap: 7px; align-items: flex-start; }
    .bu-log-time { flex: 0 0 auto; color: #7f7a94; font-variant-numeric: tabular-nums; }
    .bu-log-msg { min-width: 0; word-break: break-word; }
    .bu-log-row.is-success .bu-log-msg { color: #8fe6c8; }
    .bu-log-row.is-error .bu-log-msg { color: #ff9d9d; }
    .bu-log-row.is-warn .bu-log-msg { color: #ffd590; }
    .bu-log-row.is-muted .bu-log-msg { color: #a5a0b8; }
    .bu-actions {
      display: flex;
      gap: 8px;
      margin-top: 12px;
      align-items: stretch;
    }
    .bu-btn {
      min-height: 38px;
      padding: 8px 12px;
      border-radius: 11px;
      font-size: 13px;
      font-weight: 650;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: transform 0.12s ease, background 0.15s ease, box-shadow 0.15s ease, border-color 0.15s ease;
      white-space: nowrap;
    }
    .bu-btn:active:not(:disabled) { transform: translateY(1px); }
    .bu-btn svg { width: 15px; height: 15px; flex: 0 0 15px; }
    .bu-btn-primary {
      flex: 1;
      color: #fff;
      background: linear-gradient(135deg, #fb7299, #ee5c87);
      box-shadow: 0 7px 18px rgba(251, 114, 153, 0.3);
    }
    .bu-btn-primary:hover:not(:disabled) { box-shadow: 0 9px 22px rgba(251, 114, 153, 0.4); }
    .bu-btn-primary.is-blue {
      background: linear-gradient(135deg, #22b7ee, #00a3df);
      box-shadow: 0 7px 18px rgba(0, 174, 236, 0.24);
    }
    .bu-btn-primary.is-ok { background: linear-gradient(135deg, #22b58a, #0f9d76); box-shadow: 0 7px 18px rgba(15, 157, 118, 0.22); }
    .bu-btn-primary:disabled { opacity: 0.58; box-shadow: none; }
    .bu-btn-secondary {
      color: #5d5869;
      background: #fff;
      border: 1px solid #e9e1e8;
    }
    .bu-btn-secondary:hover:not(:disabled) { background: #fbf7fa; border-color: #ddcfd8; }
    .bu-btn-danger {
      flex: 1;
      color: #fff;
      background: linear-gradient(135deg, #e45a5a, #cf3f3f);
      box-shadow: 0 7px 18px rgba(207, 63, 63, 0.24);
    }
    .bu-exports {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 9px;
      align-items: center;
    }
    .bu-chip {
      font-size: 11px;
      font-weight: 600;
      color: #726b7e;
      background: #faf7fa;
      border: 1px solid #efe6ed;
      border-radius: 8px;
      padding: 4px 8px;
      transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
    }
    .bu-chip:hover { background: #fff; border-color: #e3d2de; color: var(--pink-deep); }
    .bu-chip svg { width: 11px; height: 11px; margin-right: 3px; vertical-align: -1px; }
    .bu-foot {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 10px;
      padding-top: 9px;
      border-top: 1px dashed #efe4ea;
      font-size: 10.5px;
      color: #9991a2;
      line-height: 1.5;
    }
    .bu-foot svg { width: 12px; height: 12px; flex: 0 0 12px; color: #63b99f; }
    .bu-confirm {
      position: absolute;
      inset: 0;
      z-index: 10;
      background: rgba(255, 255, 255, 0.97);
      backdrop-filter: blur(9px);
      -webkit-backdrop-filter: blur(9px);
      display: flex;
      flex-direction: column;
      justify-content: center;
      padding: 22px 22px 20px;
      overflow-y: auto;
    }
    .bu-confirm-icon {
      width: 42px;
      height: 42px;
      border-radius: 14px;
      display: grid;
      place-items: center;
      background: #fff3e0;
      color: #c07a1c;
      margin-bottom: 10px;
    }
    .bu-confirm-icon.is-danger { background: #fff1f1; color: var(--err); }
    .bu-confirm-icon svg { width: 21px; height: 21px; }
    .bu-confirm h3 { margin: 0 0 6px; font-size: 16px; font-weight: 720; line-height: 1.45; }
    .bu-confirm p { margin: 0 0 8px; font-size: 12.5px; color: #615b6c; line-height: 1.65; }
    .bu-confirm ul { margin: 2px 0 12px; padding-left: 17px; font-size: 12px; color: #6d6678; line-height: 1.75; }
    .bu-confirm li::marker { color: var(--pink); }
    .bu-confirm-actions { display: flex; gap: 8px; margin-top: 4px; }
    .bu-confirm-actions .bu-btn { flex: 1; }
    .bu-spinner {
      width: 13px;
      height: 13px;
      border-radius: 50%;
      border: 2px solid rgba(11, 127, 174, 0.2);
      border-top-color: #0b7fae;
      display: inline-block;
      vertical-align: -2px;
      animation: bu-spin 0.8s linear infinite;
    }
    @keyframes bu-spin { to { transform: rotate(360deg); } }
    @media (max-width: 520px) {
      .bu-panel { width: calc(100vw - 32px); max-width: calc(100vw - 32px); border-radius: 17px; }
      .bu-body { padding: 12px 13px 12px; }
      .bu-head { padding: 12px 13px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .bu-spinner { animation: none; }
      .bu-fill, .bu-btn { transition: none; }
    }
  `;

  const ICONS = {
    trash:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6.5 7l.8 11.2A1.8 1.8 0 0 0 9.1 20h5.8a1.8 1.8 0 0 0 1.8-1.8L17.5 7"/><path d="M10 11v5M14 11v5"/></svg>',
    close:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    play:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.6v12.8a1 1 0 0 0 1.53.85l10-6.4a1 1 0 0 0 0-1.7l-10-6.4A1 1 0 0 0 8 5.6z"/></svg>',
    pause:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4.2" height="14" rx="1.2"/><rect x="13.8" y="5" width="4.2" height="14" rx="1.2"/></svg>',
    refresh:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
    info:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 7.7h.01"/></svg>',
    shield:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.6-3 8.2-7 10-4-1.8-7-5.4-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg>',
    warn:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.8L21 19H3L12 3.8z"/><path d="M12 9v4.5"/><path d="M12 16.6h.01"/></svg>',
    download:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="M7.5 10.5L12 15l4.5-4.5"/><path d="M5 19h14"/></svg>',
    retry:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11a8 8 0 1 1 2.3 5.7"/><path d="M4 4v7h7"/></svg>',
  };

  /* ------------------------------------------------------------------ *
   * 面板 UI
   * ------------------------------------------------------------------ */

  const STATUS_LABELS = {
    idle: '待启动',
    loading: '读取中',
    ready: '已备份',
    restored: '待继续',
    running: '取关中',
    paused: '已暂停',
    blocked: '已停止',
    done: '已完成',
    error: '读取失败',
  };

  function timingText(t) {
    const lo = Math.round(t.delayMs / 100) / 10;
    const hi = Math.round((t.delayMs + t.jitterMs) / 100) / 10;
    let text = '每个约 ' + (lo === hi ? String(lo) : lo + '–' + hi) + ' 秒';
    if (t.breakEvery > 0 && t.breakMs > 0) {
      text += '，每 ' + t.breakEvery + ' 个休息 ' + formatSeconds(t.breakMs);
    }
    return text;
  }

  function bannerInfo(s) {
    switch (s.status) {
      case 'loading':
        return { tone: 'info', text: '正在读取账号与关注列表，请稍候…' };
      case 'ready':
        if (s.total === 0) {
          return { tone: 'success', text: '当前关注列表为空，没有需要取关的 UP 主。' };
        }
        return {
          tone: 'info',
          text:
            '已读取 ' +
            s.total +
            ' 个关注，备份已保存在本机。点击“开始取关全部”并二次确认后才会修改；确认前不会取关任何人。',
        };
      case 'restored':
        if (s.remaining === 0 && s.failed > 0) {
          return {
            tone: 'warn',
            text:
              '上次任务已处理完，但有 ' +
              s.failed +
              ' 个失败项。可导出失败清单，或点击“重试失败项”。',
          };
        }
        return {
          tone: 'warn',
          text:
            '发现上次未完成的任务（' +
            formatDateTime(s.createdAt) +
            '）：已取关 ' +
            s.success +
            ' 个，剩余 ' +
            s.remaining +
            ' 个。继续前不会重复处理已成功的账号。',
        };
      case 'running':
        return {
          tone: 'info',
          text:
            '正在逐个取关，请保持本页面打开。' +
            timingText(s.timing) +
            '；触发风控会立即停止并保存进度。',
        };
      case 'paused':
        return {
          tone: 'warn',
          text: '已暂停，剩余 ' + s.remaining + ' 个。进度已保存，可随时继续。',
        };
      case 'blocked':
        return {
          tone: 'error',
          text:
            (s.error && s.error.message ? s.error.message : '任务已停止。') +
            ' 剩余 ' +
            s.remaining +
            ' 个已保留，处理后可点击“继续取关”。',
        };
      case 'done':
        if (s.failed > 0) {
          return {
            tone: 'warn',
            text:
              '队列已处理完：成功 ' +
              s.success +
              ' 个，失败 ' +
              s.failed +
              ' 个。可导出失败清单，或点击“重试失败项”。',
          };
        }
        return {
          tone: 'success',
          text:
            s.total === 0
              ? '当前关注列表为空，没有需要取关的 UP 主。'
              : '全部完成：已取关 ' + s.success + ' 个 UP 主。备份仍可导出。',
        };
      case 'error':
        return {
          tone: 'error',
          text: s.error && s.error.message ? s.error.message : '读取失败，请稍后重试。',
        };
      default:
        return { tone: 'info', text: '正在准备…' };
    }
  }

  function renderLogs(logs) {
    if (!logs || !logs.length) return '';
    return logs
      .map(function (entry) {
        return (
          '<div class="bu-log-row is-' +
          escapeHtml(entry.level || 'info') +
          '"><span class="bu-log-time">' +
          escapeHtml(formatClock(entry.at)) +
          '</span><span class="bu-log-msg">' +
          escapeHtml(entry.message) +
          '</span></div>'
        );
      })
      .join('');
  }

  function renderConfirm(ui) {
    if (!ui.confirm) return '';
    const c = ui.confirm;
    if (c.type === 'start') {
      return (
        '<div class="bu-confirm" role="alertdialog" aria-modal="true" aria-labelledby="bu-confirm-title">' +
        '<div class="bu-confirm-icon is-danger">' +
        ICONS.warn +
        '</div>' +
        '<h3 id="bu-confirm-title">确认取关全部 ' +
        escapeHtml(c.count) +
        ' 个 UP 主？</h3>' +
        '<p>此操作<strong>不可撤销</strong>，之后只能手动重新关注。请确认这是你要清理的账号。</p>' +
        '<ul>' +
        '<li>先自动下载并保存关注列表备份；</li>' +
        '<li>逐个取关，' +
        escapeHtml(c.timing) +
        '；</li>' +
        '<li>触发风控、登录失效或连续失败时立即停止，并保留进度；</li>' +
        '<li>运行期间请保持此页面打开，不要同时打开多个 B 站页面运行。</li>' +
        '</ul>' +
        '<div class="bu-confirm-actions">' +
        '<button class="bu-btn bu-btn-secondary" type="button" data-action="dismiss-confirm">先不取关</button>' +
        '<button class="bu-btn bu-btn-danger" type="button" data-action="confirm-start">确认取关 ' +
        escapeHtml(c.count) +
        ' 个</button>' +
        '</div>' +
        '</div>'
      );
    }
    if (c.type === 'discard') {
      return (
        '<div class="bu-confirm" role="alertdialog" aria-modal="true" aria-labelledby="bu-confirm-title">' +
        '<div class="bu-confirm-icon">' +
        ICONS.warn +
        '</div>' +
        '<h3 id="bu-confirm-title">重新读取关注列表？</h3>' +
        '<p>' +
        (c.success > 0
          ? '已成功的 ' +
            escapeHtml(c.success) +
            ' 个取关不会恢复，未完成的进度记录会被新的关注列表替换。建议先导出备份。'
          : '当前保存的待处理队列会被新的关注列表替换，已取关的账号不会恢复。') +
        '</p>' +
        '<div class="bu-confirm-actions">' +
        '<button class="bu-btn bu-btn-secondary" type="button" data-action="dismiss-confirm">取消</button>' +
        '<button class="bu-btn bu-btn-primary" type="button" data-action="confirm-discard">继续重新读取</button>' +
        '</div>' +
        '</div>'
      );
    }
    if (c.type === 'close') {
      return (
        '<div class="bu-confirm" role="alertdialog" aria-modal="true" aria-labelledby="bu-confirm-title">' +
        '<div class="bu-confirm-icon">' +
        ICONS.pause +
        '</div>' +
        '<h3 id="bu-confirm-title">暂停并关闭面板？</h3>' +
        '<p>当前正在处理的请求会先完成，然后任务暂停并保存进度。之后重新粘贴脚本即可继续。</p>' +
        '<div class="bu-confirm-actions">' +
        '<button class="bu-btn bu-btn-secondary" type="button" data-action="dismiss-confirm">继续运行</button>' +
        '<button class="bu-btn bu-btn-primary" type="button" data-action="confirm-close">暂停并关闭</button>' +
        '</div>' +
        '</div>'
      );
    }
    return '';
  }

  function buildHeaderHtml() {
    return (
      '<div class="bu-head">' +
      '<div class="bu-mark">' +
      ICONS.trash +
      '</div>' +
      '<div class="bu-head-text">' +
      '<div class="bu-title-row"><span class="bu-title">B站关注清理</span><span class="bu-ver">v' +
      escapeHtml(VERSION) +
      '</span></div>' +
      '<div class="bu-sub">本地运行 · 先备份再取关 · 非官方工具</div>' +
      '</div>' +
      '<button class="bu-close" type="button" data-action="close" aria-label="关闭面板" title="关闭">' +
      ICONS.close +
      '</button>' +
      '</div>'
    );
  }

  // 只返回变化区域，mount() 按区域更新 DOM，避免日志刷新导致按钮被重建、点击丢失。
  function buildPanelRegions(s, ui) {
    const label = STATUS_LABELS[s.status] || s.status;
    const hasAccount = Boolean(s.account);
    const initial = hasAccount && s.account.uname ? s.account.uname.slice(0, 1) : '?';
    const banner = bannerInfo(s);
    const bannerIcon =
      banner.tone === 'error' || banner.tone === 'warn'
        ? ICONS.warn
        : banner.tone === 'success'
        ? ICONS.shield
        : ICONS.info;
    const showExports = s.status !== 'idle' && s.status !== 'loading' && s.status !== 'error';

    const account =
      '<div class="bu-account">' +
      '<div class="bu-avatar' +
      (hasAccount ? '' : ' is-empty') +
      '" aria-hidden="true">' +
      escapeHtml(initial) +
      '</div>' +
      '<div class="bu-account-text">' +
      '<div class="bu-account-name">' +
      escapeHtml(hasAccount ? s.account.uname : s.status === 'loading' ? '正在读取账号…' : '尚未连接账号') +
      '</div>' +
      '<div class="bu-account-meta">' +
      (hasAccount ? 'UID ' + escapeHtml(s.account.mid) : '请在 bilibili.com 登录后运行') +
      '</div>' +
      '</div>' +
      '<span class="bu-pill is-' +
      escapeHtml(s.status) +
      '">' +
      (s.status === 'loading' ? '<span class="bu-spinner"></span> ' : '') +
      escapeHtml(label) +
      '</span>' +
      '</div>';

    const stats =
      '<div class="bu-stats">' +
        '<div class="bu-stat"><div class="bu-stat-value">' +
        (hasAccount ? escapeHtml(s.total) : '—') +
        '</div><div class="bu-stat-label">关注总数</div></div>' +
        '<div class="bu-stat"><div class="bu-stat-value is-ok">' +
        (hasAccount ? escapeHtml(s.success) : '—') +
        '</div><div class="bu-stat-label">已取关</div></div>' +
        '<div class="bu-stat"><div class="bu-stat-value is-pink">' +
        (hasAccount ? escapeHtml(s.remaining) : '—') +
        '</div><div class="bu-stat-label">剩余</div></div>' +
        '<div class="bu-stat"><div class="bu-stat-value is-err">' +
        (hasAccount ? escapeHtml(s.failed) : '—') +
        '</div><div class="bu-stat-label">失败</div></div>' +
        '</div>';

    const progress =
      '<div class="bu-progress-meta"><span>进度 <strong>' +
        escapeHtml(s.processed) +
        ' / ' +
        escapeHtml(s.total) +
        '</strong></span><span>' +
        escapeHtml(s.percent) +
        '%</span></div>' +
        '<div class="bu-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' +
        escapeHtml(s.percent) +
        '"><div class="bu-fill" style="width:' +
        escapeHtml(s.percent) +
        '%"></div></div>';

    const bannerHtml =
      '<div class="bu-banner is-' +
        banner.tone +
        '">' +
        bannerIcon +
        '<div>' +
        escapeHtml(banner.text) +
        '</div></div>';

    const logs = renderLogs(s.logs);

    // 操作按钮
    let actions = '';
    if (s.status === 'ready' && s.total > 0) {
      actions =
        '<button class="bu-btn bu-btn-primary" type="button" data-action="start">' +
        ICONS.trash +
        '开始取关全部（' +
        escapeHtml(s.total) +
        '）</button>' +
        '<button class="bu-btn bu-btn-secondary" type="button" data-action="reload" title="重新读取关注列表">' +
        ICONS.refresh +
        '</button>';
    } else if (s.status === 'restored' && s.remaining === 0 && s.failed > 0) {
      actions =
        '<button class="bu-btn bu-btn-primary is-ok" type="button" data-action="retry-failed">' +
        ICONS.retry +
        '重试失败项（' +
        escapeHtml(s.failed) +
        '）</button>' +
        '<button class="bu-btn bu-btn-secondary" type="button" data-action="reload" title="重新读取关注列表">' +
        ICONS.refresh +
        '</button>';
    } else if (s.status === 'restored' || s.status === 'paused' || s.status === 'blocked') {
      actions =
        '<button class="bu-btn bu-btn-primary" type="button" data-action="resume">' +
        ICONS.play +
        '继续取关（剩 ' +
        escapeHtml(s.remaining) +
        '）</button>' +
        '<button class="bu-btn bu-btn-secondary" type="button" data-action="reload" title="重新读取关注列表">' +
        ICONS.refresh +
        '</button>';
    } else if (s.status === 'running') {
      actions =
        '<button class="bu-btn bu-btn-primary" type="button" disabled>' +
        '<span class="bu-spinner"></span> ' +
        (s.pausing ? '正在暂停…' : '正在取关…') +
        '</button>' +
        '<button class="bu-btn bu-btn-secondary" type="button" data-action="pause"' +
        (s.pausing ? ' disabled' : '') +
        '>' +
        ICONS.pause +
        '暂停</button>';
    } else if (s.status === 'done') {
      if (s.failed > 0) {
        actions =
          '<button class="bu-btn bu-btn-primary is-ok" type="button" data-action="retry-failed">' +
          ICONS.retry +
          '重试失败项（' +
          escapeHtml(s.failed) +
          '）</button>' +
          '<button class="bu-btn bu-btn-secondary" type="button" data-action="reload" title="重新读取关注列表">' +
          ICONS.refresh +
          '</button>';
      } else {
        actions =
          '<button class="bu-btn bu-btn-primary is-blue" type="button" data-action="reload">' +
          ICONS.refresh +
          '重新读取关注列表</button>';
      }
    } else if (s.status === 'error') {
      actions =
        '<button class="bu-btn bu-btn-primary is-blue" type="button" data-action="retry-init">' +
        ICONS.retry +
        '重新读取</button>' +
        '<button class="bu-btn bu-btn-secondary" type="button" data-action="close">关闭</button>';
    } else if (s.status === 'ready' && s.total === 0) {
      actions =
        '<button class="bu-btn bu-btn-primary is-blue" type="button" data-action="reload">' +
        ICONS.refresh +
        '重新读取关注列表</button>';
    }
    const actionsHtml = actions ? '<div class="bu-actions">' + actions + '</div>' : '';

    // 备份与导出
    let exportsHtml = '';
    if (showExports && s.hasBackup) {
      const chips = [];
      chips.push(
        '<button class="bu-chip" type="button" data-action="export-json">' +
          ICONS.download +
          'JSON 备份</button>'
      );
      chips.push(
        '<button class="bu-chip" type="button" data-action="export-csv">' +
          ICONS.download +
          'CSV 表格</button>'
      );
      if (s.failed > 0) {
        chips.push(
          '<button class="bu-chip" type="button" data-action="export-failed">' +
            ICONS.download +
            '失败清单</button>'
        );
      }
      exportsHtml = '<div class="bu-exports">' + chips.join('') + '</div>';
    }

    let foot = '';
    if (s.status === 'running' || s.status === 'ready' || s.status === 'restored' || s.status === 'paused') {
      foot =
        '<div class="bu-foot">' +
        ICONS.shield +
        '<span>所有数据只保存在本机；仅在本地使用 bili_jct 校验，不保存也不上传 Cookie；备份文件不含登录凭据。</span></div>';
    }

    return {
      account: account,
      stats: stats,
      progress: progress,
      banner: bannerHtml,
      logs: logs,
      actions: actionsHtml,
      exports: exportsHtml,
      foot: foot,
      confirm: renderConfirm(ui),
    };
  }

  function mount(options) {
    if (typeof document === 'undefined') return null;
    const cfg = resolveConfig(options || {});
    if (!cfg.allowNonBilibili && !isBilibiliHost()) {
      const message =
        '请在 bilibili.com 的页面（例如 https://space.bilibili.com/）运行本脚本；当前页面不是 B 站，无法读取 B 站登录状态。';
      console.error('[BiliUnfollow] ' + message);
      if (typeof alert === 'function') alert(message);
      return null;
    }

    const rootId = 'bili-unfollow-root';
    const previous = document.getElementById(rootId);
    if (previous) {
      const prevInstance = previous.__biliUnfollowInstance;
      if (prevInstance && prevInstance.engine && prevInstance.engine.isRunning()) {
        console.warn('[BiliUnfollow] 面板已在运行中，请使用现有面板，或先暂停并关闭。');
        return prevInstance;
      }
      if (prevInstance && typeof prevInstance.destroy === 'function') {
        prevInstance.destroy();
      }
      previous.remove();
    }

    const host = document.createElement('div');
    host.id = rootId;
    host.setAttribute('data-bili-unfollow-version', VERSION);
    host.style.cssText = 'all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483646;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<style>' +
      UI_STYLES +
      '</style>' +
      '<div class="bu-panel" role="dialog" aria-label="B站关注清理">' +
      buildHeaderHtml() +
      '<div class="bu-body">' +
      '<div data-region="account"></div>' +
      '<div data-region="stats"></div>' +
      '<div data-region="progress"></div>' +
      '<div data-region="banner"></div>' +
      '<div class="bu-log" data-region="logs" aria-label="操作日志"></div>' +
      '<div data-region="actions"></div>' +
      '<div data-region="exports"></div>' +
      '<div data-region="foot"></div>' +
      '</div>' +
      '<div data-region="confirm"></div>' +
      '</div>';
    const panel = shadow.querySelector('.bu-panel');
    const regions = {};
    panel.querySelectorAll('[data-region]').forEach(function (el) {
      regions[el.getAttribute('data-region')] = el;
    });
    const lastRegionHtml = Object.create(null);

    const engine = createEngine(options || {});
    const ui = { confirm: null };
    let destroyed = false;

    function render() {
      if (destroyed) return;
      const snapshot = engine.getSnapshot();
      const next = buildPanelRegions(snapshot, ui);
      Object.keys(next).forEach(function (name) {
        if (lastRegionHtml[name] === next[name]) return;
        const el = regions[name];
        if (!el) return;
        el.innerHTML = next[name];
        lastRegionHtml[name] = next[name];
        if (name === 'logs') el.scrollTop = el.scrollHeight;
      });
    }

    function download(kind) {
      let file = null;
      if (kind === 'json') file = engine.makeBackupJson();
      else if (kind === 'csv') file = engine.makeBackupCsv();
      else if (kind === 'failed') file = engine.makeFailedCsv();
      if (!file) {
        engine.note('当前没有可导出的数据。', 'warn');
        return false;
      }
      const ok = triggerDownload(
        file.filename,
        file.text,
        kind === 'json' ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8'
      );
      const labels = { json: 'JSON 备份', csv: 'CSV 表格', failed: '失败清单' };
      if (!ok) {
        engine.note('下载触发失败：' + labels[kind] + '。请检查浏览器权限后重试。', 'error');
        return false;
      }
      engine.note('已触发下载：' + labels[kind] + '（' + file.filename + '）', 'info');
      return true;
    }

    function handleAction(action) {
      if (action === 'start') {
        const s = engine.getSnapshot();
        if (s.total > 0) {
          ui.confirm = {
            type: 'start',
            count: s.total,
            timing: timingText(s.timing),
          };
          render();
        }
        return;
      }
      if (action === 'confirm-start') {
        ui.confirm = null;
        const backup = engine.makeBackupJson();
        render();
        if (!backup) {
          engine.note('未能生成备份，已取消启动。', 'error');
          return;
        }
        const ok = triggerDownload(
          backup.filename,
          backup.text,
          'application/json;charset=utf-8'
        );
        if (!ok) {
          engine.note('自动备份下载失败，已取消启动；请先手动导出 JSON 备份后再试。', 'error');
          return;
        }
        engine.note('开始前已自动触发备份下载：' + backup.filename, 'info');
        engine.startRun();
        return;
      }
      if (action === 'dismiss-confirm') {
        ui.confirm = null;
        render();
        return;
      }
      if (action === 'pause') {
        engine.pause();
        return;
      }
      if (action === 'resume') {
        engine.startRun();
        return;
      }
      if (action === 'retry-failed') {
        engine.startRun({ retryFailed: true });
        return;
      }
      if (action === 'retry-init') {
        engine.initialize();
        return;
      }
      if (action === 'reload') {
        const s = engine.getSnapshot();
        if (s.success > 0 || s.remaining > 0) {
          ui.confirm = { type: 'discard', success: s.success };
          render();
        } else {
          engine.discardSaved();
        }
        return;
      }
      if (action === 'confirm-discard') {
        ui.confirm = null;
        render();
        const s = engine.getSnapshot();
        if (s.hasBackup && !download('json')) return;
        engine.discardSaved();
        return;
      }
      if (action === 'close') {
        const s = engine.getSnapshot();
        if (s.status === 'running') {
          ui.confirm = { type: 'close' };
          render();
        } else {
          destroy();
        }
        return;
      }
      if (action === 'confirm-close') {
        ui.confirm = null;
        engine.pause();
        destroy();
        return;
      }
      if (action === 'export-json') {
        download('json');
        return;
      }
      if (action === 'export-csv') {
        download('csv');
        return;
      }
      if (action === 'export-failed') {
        download('failed');
        return;
      }
    }

    shadow.addEventListener('click', function (event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
      if (!target) return;
      event.preventDefault();
      const action = target.getAttribute('data-action');
      if (action) handleAction(action);
    });

    const beforeUnload = function (event) {
      const s = engine.getSnapshot();
      if (s.status === 'running') {
        event.preventDefault();
        event.returnValue = '';
        return '';
      }
      return undefined;
    };
    window.addEventListener('beforeunload', beforeUnload);

    const unsubscribe = engine.subscribe(function () {
      render();
    });

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      unsubscribe();
      window.removeEventListener('beforeunload', beforeUnload);
      if (engine.isRunning()) engine.pause();
      engine.dispose();
      try {
        host.remove();
      } catch (err) {
        /* ignore */
      }
      if (globalThis.__BILI_UNFOLLOW_INSTANCE__ === instance) {
        globalThis.__BILI_UNFOLLOW_INSTANCE__ = null;
      }
    }

    const instance = {
      version: VERSION,
      engine: engine,
      root: host,
      shadow: shadow,
      destroy: destroy,
      render: render,
    };
    host.__biliUnfollowInstance = instance;
    globalThis.__BILI_UNFOLLOW_INSTANCE__ = instance;

    document.documentElement.appendChild(host);
    render();
    engine.initialize();

    console.info(
      '%c[BiliUnfollow] v' +
        VERSION +
        ' 已加载。%c 面板已打开；所有数据仅在本机处理。',
      'color:#fb7299;font-weight:700',
      'color:#666'
    );
    return instance;
  }

  return {
    version: VERSION,
    createEngine: createEngine,
    mount: mount,
    resolveConfig: resolveConfig,
    helpers: {
      timestampForFile: timestampForFile,
      formatSeconds: formatSeconds,
      slimFollower: slimFollower,
      stateKey: stateKey,
    },
  };
});
