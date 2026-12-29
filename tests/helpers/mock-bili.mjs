/**
 * 本地模拟 B 站接口，用于单元测试与浏览器 E2E。
 * 不发送任何真实网络请求，也不会接触真实账号。
 */

export function makeUsers(count, prefix = '示例UP') {
  const users = [];
  for (let i = 1; i <= count; i += 1) {
    users.push({
      mid: 20000 + i,
      attribute: 2,
      mtime: 1700000000 + i * 60,
      tag: null,
      special: i % 7 === 0 ? 1 : 0,
      contract_info: {},
      uname: `${prefix}-${String(i).padStart(2, '0')}`,
      face: `https://i0.hdslb.com/bfs/face/mock-${i}.jpg`,
      sign: `模拟签名 ${i}`,
      official_verify: { type: -1, desc: '' },
      vip: { vipType: 0, vipStatus: 0 },
    });
  }
  return users;
}

export function createMockBili(options = {}) {
  const state = {
    mid: options.mid ?? 10001,
    uname: options.uname ?? '示例账号',
    csrf: options.csrf ?? 'test-csrf',
    sessdata: options.sessdata ?? 'test-sessdata',
    loggedIn: options.loggedIn !== false,
    requireCookie: options.requireCookie ?? false,
    followings: (options.users ?? makeUsers(6)).map((user) => ({ ...user })),
    riskAfter: options.riskAfter ?? null,
    riskMode: options.riskMode ?? 'json',
    forceBadTotal: options.forceBadTotal ?? null,
    failMids: new Map(options.failMids ?? []),
    unfollowedReturns400: options.unfollowedReturns400 ?? false,
    listError: options.listError ?? null,
    modifyHttpError: options.modifyHttpError ?? null,
    modifySuccessCount: 0,
  };
  const calls = {
    nav: 0,
    followings: 0,
    modify: 0,
    relation: 0,
    modifyBodies: [],
    requests: [],
  };

  function json(status, body) {
    return { status, body };
  }

  function getHeader(headers, name) {
    const target = name.toLowerCase();
    const keys = Object.keys(headers || {});
    for (const key of keys) {
      if (key.toLowerCase() === target) return String(headers[key]);
    }
    return '';
  }

  function parseBody(body) {
    const params = new URLSearchParams(body || '');
    const result = {};
    for (const [key, value] of params.entries()) result[key] = value;
    return result;
  }

  function authError(requireCookie, headers) {
    if (!state.loggedIn) return json(200, { code: -101, message: '账号未登录', ttl: 1 });
    if (requireCookie) {
      const cookie = getHeader(headers, 'cookie');
      if (!cookie.includes('SESSDATA=' + state.sessdata)) {
        return json(200, { code: -101, message: '账号未登录', ttl: 1 });
      }
    }
    return null;
  }

  function riskResponse() {
    if (state.riskMode === 'http429') {
      return { status: 429, body: 'Too Many Requests' };
    }
    if (state.riskMode === 'http412html') {
      return { status: 412, body: '<html><body>Precondition Failed</body></html>' };
    }
    return json(200, { code: -352, message: '风控校验失败', ttl: 1 });
  }

  async function handle(request) {
    const url = new URL(String(request.url));
    const method = String(request.method || 'GET').toUpperCase();
    const headers = request.headers || {};
    const rawBody = request.body || '';
    const path = url.pathname;

    if (url.origin !== 'https://api.bilibili.com' && !options.allowAnyOrigin) {
      return json(404, { code: -404, message: 'mock: unexpected origin ' + url.origin });
    }

    const entry = {
      path,
      method,
      pn: url.searchParams.get('pn') || null,
      fid: url.searchParams.get('fid') || null,
    };
    calls.requests.push(entry);

    if (path === '/x/web-interface/nav') {
      calls.nav += 1;
      const cookieIssue = options.requireCookieNav ? authError(true, headers) : null;
      if (cookieIssue) return cookieIssue;
      if (!state.loggedIn) return json(200, { code: -101, message: '账号未登录', ttl: 1 });
      return json(200, {
        code: 0,
        message: '0',
        ttl: 1,
        data: {
          isLogin: true,
          mid: state.mid,
          uname: state.uname,
          face: 'https://i0.hdslb.com/bfs/face/mock-account.jpg',
          csrf: state.csrf,
        },
      });
    }

    if (path === '/x/relation/followings') {
      calls.followings += 1;
      const cookieIssue = authError(state.requireCookie, headers);
      if (cookieIssue) return cookieIssue;
      if (state.listError) return state.listError;
      const pn = Math.max(1, Number(url.searchParams.get('pn')) || 1);
      const ps = Math.max(1, Math.min(50, Number(url.searchParams.get('ps')) || 50));
      const total = state.forceBadTotal != null ? state.forceBadTotal : state.followings.length;
      const start = (pn - 1) * ps;
      const list = state.followings.slice(start, start + ps);
      return json(200, {
        code: 0,
        message: '0',
        ttl: 1,
        data: { list, total, re_version: 0 },
      });
    }

    if (path === '/x/relation/modify') {
      calls.modify += 1;
      if (method !== 'POST') return json(405, { code: -400, message: '请求错误' });
      const cookieIssue = authError(state.requireCookie, headers);
      if (cookieIssue) return cookieIssue;
      const body = parseBody(rawBody);
      calls.modifyBodies.push(body);
      entry.fid = body.fid || null;
      if (state.modifyHttpError) return state.modifyHttpError;
      if (body.csrf !== state.csrf) {
        return json(200, { code: -111, message: 'csrf 校验失败', ttl: 1 });
      }
      if (body.act !== '2') return json(200, { code: -400, message: '请求错误', ttl: 1 });
      const fid = Number(body.fid);
      if (state.riskAfter != null && state.modifySuccessCount >= state.riskAfter) {
        return riskResponse();
      }
      if (state.failMids.has(fid)) {
        const failure = state.failMids.get(fid);
        return json(200, { code: failure.code, message: failure.message, ttl: 1 });
      }
      const index = state.followings.findIndex((u) => Number(u.mid) === fid);
      if (index === -1) {
        if (state.unfollowedReturns400) {
          return json(200, { code: -400, message: '请求错误', ttl: 1 });
        }
        return json(200, { code: 0, message: '0', ttl: 1 });
      }
      state.followings.splice(index, 1);
      state.modifySuccessCount += 1;
      return json(200, { code: 0, message: '0', ttl: 1 });
    }

    if (path === '/x/relation') {
      calls.relation += 1;
      const cookieIssue = authError(state.requireCookie, headers);
      if (cookieIssue) return cookieIssue;
      const fid = Number(url.searchParams.get('fid'));
      const followed = state.followings.some((u) => Number(u.mid) === fid);
      return json(200, {
        code: 0,
        message: '0',
        ttl: 1,
        data: { mid: fid, attribute: followed ? 2 : 0, mtime: followed ? 1700000000 : 0, tag: null, special: 0 },
      });
    }

    return json(404, { code: -404, message: 'mock: unknown path ' + path });
  }

  return { state, calls, handle };
}

export function toFetchResponse(result) {
  return {
    status: result.status,
    ok: result.status >= 200 && result.status < 300,
    async text() {
      return typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    },
    async json() {
      return typeof result.body === 'string' ? JSON.parse(result.body) : result.body;
    },
  };
}

export function makeFetchImpl(mock) {
  return async function fetchImpl(url, init = {}) {
    const result = await mock.handle({
      url: String(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body || '',
    });
    return toFetchResponse(result);
  };
}

export function makeMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}
