'use strict';

// 伯牙 — 知乎 OAuth 登录 / 回调 / 退出
//
//   GET /auth/login     发起授权，302 到知乎
//   GET /auth/callback  知乎回调，换 token → 建会话 → 跳回前端
//   GET /auth/me        当前会话是谁（没有会话返回 401）
//   GET /auth/logout    删除会话映射
//
// 凭证时间线：App ID / App Key 要到 12/05 10:00 创建项目后才由赛事页面分配。
// 所以这里做了 Mock 模式（BOYA_MOCK_OAUTH=1），整条链路可以先跑通并验证，
// 12/05 当天只需填 4 个环境变量、关掉 Mock、跑一次真授权。
// 官方也说了：「自动化测试使用 Mock；实际授权由开发者本人完成，
// Mock 通过不代表线上联调通过。」—— 所以 Mock 是准备，不是交付。

const session = require('./session');

const APP_ID = process.env.ZHIHU_OAUTH_APP_ID || '';
const APP_KEY = process.env.ZHIHU_OAUTH_APP_KEY || '';
const REDIRECT_URI = process.env.ZHIHU_OAUTH_REDIRECT_URI || '';
const FRONTEND_URL = process.env.BOYA_FRONTEND_URL || '';
const MOCK = process.env.BOYA_MOCK_OAUTH === '1';

const AUTHORIZE_ENDPOINT = 'https://openapi.zhihu.com/authorize';
const TOKEN_ENDPOINT = 'https://openapi.zhihu.com/access_token';
const USER_ENDPOINT = 'https://openapi.zhihu.com/user';

function json(statusCode, obj, extraHeaders) {
  return {
    statusCode,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }, extraHeaders || {}),
    body: JSON.stringify(obj, null, 2)
  };
}

function redirect(url, extraHeaders) {
  return {
    statusCode: 302,
    headers: Object.assign({ Location: url, 'Cache-Control': 'no-store' }, extraHeaders || {}),
    body: ''
  };
}

function readQuery(event) {
  return event.queryStringParameters || event.queryString || event.query || {};
}

// 网关关闭了路径透传，函数收到的 path 已去掉 /auth 前缀
function subPath(event) {
  const p = event.path || event.rawPath || '/';
  return p.replace(/\/+$/, '') || '/';
}

// 实测：知乎回调带回的是 authorization_code，而 token 接口的表单字段叫 code。
// 两个名字都接。
function pickCode(q) {
  return q.authorization_code || q.code || '';
}

// ── uid 无损解析 ────────────────────────────────────────────
// 官方明确警告：uid 可能超过 JavaScript 安全整数范围，必须在 JSON 解析阶段
// 无损处理，不能先 parse 成 Number 再 toString —— 那样会静默错号。
// 做法：在解析前把 "uid": 123456789012345678901 改写成字符串字面量。
function parseLossless(text) {
  const patched = String(text).replace(
    /"uid"\s*:\s*(-?\d+)/g,
    (_, digits) => '"uid":"' + digits + '"'
  );
  return JSON.parse(patched);
}

async function exchangeToken(code) {
  const form = new URLSearchParams({
    app_id: APP_ID,
    app_key: APP_KEY,
    grant_type: 'authorization_code',
    redirect_uri: REDIRECT_URI,
    code
  });

  const resp = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  });

  const text = await resp.text();
  let data;
  try { data = JSON.parse(text); }
  catch (e) { return { ok: false, reason: 'token 响应不是合法 JSON', httpStatus: resp.status }; }

  // 实测：业务字段 code=20000 表示成功，不要当错误处理。
  // 判断依据以 access_token 是否存在为准。
  if (!data.access_token) {
    return { ok: false, reason: '响应里没有 access_token', httpStatus: resp.status };
  }
  return { ok: true, accessToken: data.access_token, expiresIn: data.expires_in };
}

// 拿授权用户的基础信息。这个接口只要 OAuth token，不要 Access Secret。
async function fetchUser(accessToken) {
  const resp = await fetch(USER_ENDPOINT, {
    headers: { Authorization: 'Bearer ' + accessToken }
  });
  const text = await resp.text();
  let data;
  try { data = parseLossless(text); }
  catch (e) { return { ok: false, reason: '用户信息不是合法 JSON' }; }

  // 官方警告：不能只看 HTTP 200。用户不存在的历史错误是
  // HTTP 200 + {"code":404,"data":"User don't exist"}。
  // 判断依据是「有没有有效用户标识」，不是 code。
  if (!data || (!data.uid && !data.hash_id)) {
    return { ok: false, reason: '响应里没有有效的用户标识' };
  }
  return {
    ok: true,
    uid: data.uid || data.hash_id,
    name: data.fullname || '',
    avatar: data.avatar_path || ''
  };
}


// Mock 会话能看哪些收藏夹：只有公开的。
// 在建会话时就查一次并固化进会话文档，后续请求照着这份白名单放行，
// 这样「Mock 看不到私密内容」是结构上的保证，不依赖每个端点各自判断。
async function publicFolderTokens() {
  const secret = process.env.ZHIHU_ACCESS_SECRET || '';
  if (!secret) return [];
  try {
    const resp = await fetch('https://developer.zhihu.com/api/v1/user/favlists?Limit=50', {
      headers: {
        Authorization: 'Bearer ' + secret,
        'X-Request-Timestamp': String(Math.floor(Date.now() / 1000))
      }
    });
    const d = await resp.json();
    if (d.Code !== 0) return [];
    return (d.Data.Items || [])
      .filter(f => f.IsPublic)
      .map(f => String(f.UrlToken));
  } catch (e) {
    return [];
  }
}

// ── 路由 ─────────────────────────────────────────────────────

function startLogin() {
  if (MOCK) {
    // Mock 模式不去知乎，直接走自己的回调，把整条链路跑通
    return redirect('./callback?authorization_code=MOCK&mock=1');
  }
  if (!APP_ID || !REDIRECT_URI) {
    return json(503, {
      ok: false,
      note: 'OAuth 尚未配置。App ID / App Key 由赛事页面在创建项目后分配。',
      missing: [!APP_ID ? 'ZHIHU_OAUTH_APP_ID' : null,
                !REDIRECT_URI ? 'ZHIHU_OAUTH_REDIRECT_URI' : null].filter(Boolean)
    });
  }
  const url = AUTHORIZE_ENDPOINT
    + '?app_id=' + encodeURIComponent(APP_ID)
    + '&response_type=code'
    + '&redirect_uri=' + encodeURIComponent(REDIRECT_URI);
  return redirect(url);
}

// 建会话并跳回前端。
// 会话标识走两条通道：
//   Cookie —— 官方要求的承载方式，HttpOnly 让 XSS 读不到
//   URL 片段 #s=... —— 兜底。静态托管和云函数是跨站的，Cookie 在这里是
//     第三方 Cookie，可能被浏览器拦掉。片段不会发给服务器、不进日志，
//     前端读完立刻用 replaceState 抹掉。
// 前端会先试 Cookie，Cookie 能用就不往 localStorage 存，避免削弱 HttpOnly。
async function finish(sid, expiresIn) {
  const maxAge = expiresIn && expiresIn > 0 ? expiresIn : session.TTL_SECONDS;
  const cookie = session.setCookie(sid, maxAge);
  if (FRONTEND_URL) {
    const join = FRONTEND_URL.indexOf('#') >= 0 ? '' : '#';
    return redirect(FRONTEND_URL + join + 's=' + sid, { 'Set-Cookie': cookie });
  }
  return json(200, { ok: true, note: '已建会话。配置 BOYA_FRONTEND_URL 后会自动跳回前端。' },
    { 'Set-Cookie': cookie });
}

async function handleCallback(event) {
  const q = readQuery(event);
  const code = pickCode(q);

  if (MOCK && (q.mock === '1' || code === 'MOCK')) {
    // Mock 会话只能看到公开收藏夹，私密内容一条都拿不到
    const allowed = await publicFolderTokens();
    const sid = await session.create({
      oauthToken: '', uid: 'mock', name: '演示用户', mock: true,
      allowedFolders: allowed, ttl: 3600
    });
    return finish(sid, 3600);
  }

  if (!code) {
    // 探针：直接打开这个 URL 能看到配置状态，用来确认路由可达
    return json(200, {
      service: 'boya auth callback',
      reachable: true,
      receivedQuery: q,
      configured: {
        appId: Boolean(APP_ID), appKey: Boolean(APP_KEY),
        redirectUri: REDIRECT_URI || null, frontendUrl: FRONTEND_URL || null,
        mock: MOCK
      },
      note: '没有收到 authorization_code。这是探针响应，说明路由已通。'
    });
  }

  if (!APP_ID || !APP_KEY) {
    return json(503, {
      ok: false,
      codeParamName: q.authorization_code ? 'authorization_code' : 'code',
      codeLength: code.length,
      note: 'app_id / app_key 还没配置，无法换 token。'
    });
  }

  const tok = await exchangeToken(code);
  if (!tok.ok) return json(502, { ok: false, step: 'exchangeToken', reason: tok.reason });

  const who = await fetchUser(tok.accessToken);
  if (!who.ok) return json(502, { ok: false, step: 'fetchUser', reason: who.reason });

  const sid = await session.create({
    oauthToken: tok.accessToken,
    uid: who.uid, name: who.name, avatar: who.avatar,
    ttl: tok.expiresIn
  });
  return finish(sid, tok.expiresIn);
}

exports.main = async (event) => {
  const route = subPath(event);

  try {
    if (route === '/login') return startLogin();

    if (route === '/me') {
      const s = await session.get(session.readSid(event));
      if (!s) return json(401, { ok: false, reason: '未登录或会话已失效' });
      // 只回身份，绝不回 oauthToken
      return json(200, {
        ok: true,
        uid: s.uid, name: s.name, avatar: s.avatar,
        mock: Boolean(s.mock), expiresAt: s.expiresAt
      });
    }

    if (route === '/logout') {
      const sid = session.readSid(event);
      await session.destroy(sid);
      return json(200, { ok: true, note: '会话已清除' }, { 'Set-Cookie': session.clearCookie() });
    }

    // 其余路径（含历史上直接挂在 /auth/callback 的情况）都走回调
    return await handleCallback(event);
  } catch (err) {
    return json(500, { ok: false, error: String(err && err.message || err).slice(0, 300) });
  }
};
