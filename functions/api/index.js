'use strict';

// 伯牙 — 档案 API
//
// GET /api/archive  读取当前身份的收藏夹、收藏、关注、创作，整理成统一结构返回。
//
// 身份有两种，取决于有没有 OAuth token：
//   只带 Access Secret                 → 读 Secret 所属账号本人（当前阶段）
//   Access Secret + X-OAuth-Token      → 读该授权用户（OAuth 接通后）
//
// 密钥只在这一层，绝不下发到前端。

const BASE = 'https://developer.zhihu.com/api/v1';
const ACCESS_SECRET = process.env.ZHIHU_ACCESS_SECRET || '';
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';

const { summarize } = require('./themes');
const session = require('./session');

// 单次请求最多拉几个收藏夹的明细。每个夹子一次调用，控制额度和延迟。
const MAX_FOLDERS_DETAIL = 8;

function json(statusCode, obj) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    },
    body: JSON.stringify(obj)
  };
}

function readQuery(event) {
  // CloudBase 的 HTTP 事件在不同版本里字段名不一致，三种都兜住
  return event.queryStringParameters || event.queryString || event.query || {};
}

// POST 的 body 在网关里可能是字符串，也可能被 base64 包过一层
function readBody(event) {
  let raw = event.body;
  if (raw == null) return {};
  if (typeof raw === 'object') return raw;
  if (event.isBase64Encoded) {
    try { raw = Buffer.from(raw, 'base64').toString('utf8'); } catch (e) { return {}; }
  }
  try { return JSON.parse(raw); } catch (e) { return {}; }
}

function readHeaders(event) {
  const h = event.headers || event.header || {};
  const out = {};
  Object.keys(h).forEach(k => { out[k.toLowerCase()] = h[k]; });
  return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function callOnce(path, oauthToken) {
  const headers = {
    Authorization: 'Bearer ' + ACCESS_SECRET,
    'X-Request-Timestamp': String(Math.floor(Date.now() / 1000))
  };
  // 代表其他授权用户读取时，两个凭证一起带
  if (oauthToken) headers['X-OAuth-Token'] = oauthToken;

  const resp = await fetch(BASE + path, { headers });
  const text = await resp.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { ok: false, code: -1, message: '响应不是合法 JSON' };
  }

  // 开放平台统一外层：Code=0 为成功
  if (data.Code !== 0) {
    return { ok: false, code: data.Code, message: data.Message || '调用失败' };
  }
  return { ok: true, data: data.Data };
}

// 30001 既是「当日额度耗尽」也是「瞬时频率超限」，两者返回同一个码，只能靠重试区分：
// 重试几次还是 30001，基本就是当日额度真的没了。
async function call(path, oauthToken, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    last = await callOnce(path, oauthToken);
    if (last.ok) return last;
    // 非频率类错误不重试；-1 是响应体坏掉，也值得重试一次
    if (last.code !== 30001 && last.code !== -1) return last;
    await sleep(500 * (i + 1));
  }
  return last;
}

// 限制并发。实测一次打 11 个并发请求会被限流，关注和创作两块直接拿不到。
async function mapLimited(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

const now = () => Math.floor(Date.now() / 1000);

function toFolder(f) {
  return {
    token: String(f.UrlToken),
    title: f.Title || '',
    description: f.Description || '',
    isPublic: f.IsPublic,
    url: f.Url || '',
    items: []
  };
}

function toItem(it) {
  return {
    type: it.ContentType,
    title: it.Title || '',
    summary: it.Summary || '',
    url: it.Url || '',
    createdAt: it.CreatedAt,
    favTime: it.FavTime,
    likeCount: it.LikeCount,
    author: it.Author ? { name: it.Author.Name, url: it.Author.Url } : null
  };
}

function sidePayload(followees, contents, recent) {
  return {
    followeeCount: followees.ok ? (followees.data.Items || []).length : null,
    contentCount: contents.ok ? (contents.data.Items || []).length : null,
    followees: followees.ok
      ? (followees.data.Items || []).map(u => ({
          name: u.Fullname, url: u.Url,
          headline: u.Headline || '', followerCount: u.FollowerCount
        }))
      : [],
    contents: contents.ok
      ? (contents.data.Items || []).map(c => ({
          type: c.ContentType, title: c.Title || '',
          url: c.Url || '', createdAt: c.CreatedAt, likeCount: c.LikeCount
        }))
      : [],
    recentCollections: recent.ok
      ? (recent.data.Items || []).map(c => ({
          title: c.Title || '', url: c.Url || '', favTime: c.FavTime
        }))
      : [],
    // 哪几块没取到，前端据此做降级提示而不是假装没事
    degraded: [
      followees.ok ? null : 'followees',
      contents.ok ? null : 'contents',
      recent.ok ? null : 'recentCollections'
    ].filter(Boolean)
  };
}

// Code 到人话的映射。额度耗尽和鉴权失败要分开，前端提示不一样。
function explain(code) {
  switch (code) {
    case 20001: return { status: 401, msg: '鉴权失败，凭证可能已失效' };
    case 30001: return { status: 429, msg: '调用频率或当日额度已达上限，请稍后再试' };
    case 30002: return { status: 429, msg: '配额已用尽' };
    case 30003: return { status: 403, msg: '请求被风控拒绝' };
    case 10001: return { status: 400, msg: '请求参数有误' };
    default:    return { status: 502, msg: '上游服务异常' };
  }
}

// 网关路由挂在 /api 上且关闭路径透传，所以函数收到的 path 已去掉 /api 前缀：
// 访问 /api/archive → 这里拿到 /archive。一条路由覆盖所有 /api/* 子路径。
function subPath(event) {
  const p = event.path || event.rawPath || '/';
  return p.replace(/\/+$/, '') || '/';
}

exports.main = async (event) => {
  const route = subPath(event);

  // 健康检查，不消耗任何额度
  if (route === '/' || route === '/health') {
    return json(200, {
      service: 'boya api',
      reachable: true,
      configured: {
        accessSecret: Boolean(ACCESS_SECRET),
        deepseek: Boolean(DEEPSEEK_API_KEY)
      },
      routes: ['/skeleton', '/folder', '/side', '/archive', '/themes']
    });
  }


  if (!ACCESS_SECRET) {
    return json(500, { error: '服务端未配置 ZHIHU_ACCESS_SECRET' });
  }

  // ── 身份校验：以下所有端点都要会话 ──────────────────────────
  //
  // 这一关之前，/api/skeleton 是完全公开的 —— 任何人拿到 URL 就能读到
  // Access Secret 所属账号的全部收藏夹，私密夹也在内。这是个真实的泄露口，
  // 加会话这一层的首要目的就是堵住它。
  const sess = await session.get(session.readSid(event));
  if (!sess) {
    return json(401, { error: '请先登录', needLogin: true });
  }

  const isMock = Boolean(sess.mock);

  // 官方红线：「Token 过期或鉴权失败时停止读取，不切换到 Access Secret 所属账号」。
  // 真实会话一旦没有可用 token 就直接拒绝，绝不静默降级 —— 那会让用户看到别人的档案。
  if (!isMock && !sess.oauthToken) {
    return json(401, { error: '授权已失效，请重新登录', needLogin: true });
  }

  // Mock 会话（仅 BOYA_MOCK_OAUTH=1 时存在）读的是 Access Secret 所属账号，
  // 但只放行建会话时固化下来的公开收藏夹白名单，私密内容一条都拿不到。
  const oauthToken = isMock ? null : sess.oauthToken;
  const allowed = Array.isArray(sess.allowedFolders) ? sess.allowedFolders : [];
  const visible = f => !isMock || allowed.indexOf(String(f.UrlToken)) >= 0;

  const query = readQuery(event);

  // ── /themes：把前端已有的标题归纳成主题 ──────────────────────
  // 刻意不在这里重新调知乎接口。前端渐进加载跑完后手里已经握有全部标题，
  // 直接 POST 上来即可，于是主题归纳完全不消耗开放平台额度 —— 演示时
  // 哪怕当日额度已耗尽，这个功能照样能跑。
  // 它不消耗知乎额度，但**仍然要求会话**：示例模式的主题是随快照预计算的，
  // 不走这个接口，所以这里收紧不会影响未登录体验。开放给匿名调用等于
  // 把大模型额度暴露给任何人，而且没有速率限制。
  if (route === '/themes') {
    if (!DEEPSEEK_API_KEY) {
      return json(503, { error: '服务端未配置 DEEPSEEK_API_KEY' });
    }

    const body = readBody(event);
    const seen = new Set();
    const items = (Array.isArray(body.items) ? body.items : [])
      .filter(it => it && typeof it.title === 'string' && it.title.trim())
      .map(it => ({
        // 上限放宽到 300：实测有 209 字符的标题（专栏类），截到 120 会让
        // 返回的证据和前端的完整标题对不上，点不回原文
        title: it.title.trim().slice(0, 300),
        folder: typeof it.folder === 'string' ? it.folder.slice(0, 40) : ''
      }))
      .filter(it => {
        if (seen.has(it.title)) return false;
        seen.add(it.title);
        return true;
      })
      .slice(0, 120);

    if (items.length < 4) {
      return json(400, {
        error: '收藏条目太少，至少 4 条才能归纳主题',
        got: items.length
      });
    }

    const r = await summarize(items, DEEPSEEK_API_KEY);
    if (!r.ok) {
      return json(502, { error: '主题归纳失败', detail: r.detail });
    }
    // 结果是草稿：前端会让用户逐条确认或改写，最终那句话由用户拍板。
    return json(200, { themes: r.themes, basedOn: items.length, draft: true });
  }

  // ── 渐进加载的三个端点 ────────────────────────────────────
  // 整份档案要串 11 次上游调用，一次性返回要 6–10 秒。
  // 拆开之后首屏只等 1 次调用，剩下的边加载边填。

  if (route === '/skeleton') {
    const fav = await call('/user/favlists?Limit=50', oauthToken);
    if (!fav.ok) {
      const e = explain(fav.code);
      return json(e.status, { error: e.msg, code: fav.code });
    }
    return json(200, {
      generatedAt: now(),
      identity: isMock ? 'mock' : 'oauth-user',
      viewer: { name: sess.name || '', mock: isMock },
      folders: (fav.data.Items || []).filter(visible).map(toFolder)
    });
  }

  if (route === '/folder') {
    const token = query.token || query.Token;
    if (!token) return json(400, { error: '缺少 token 参数' });
    // 不能只在 skeleton 里过滤 —— 否则直接拿私密夹的 token 调这里就绕过去了
    if (isMock && allowed.indexOf(String(token)) < 0) {
      return json(403, { error: '演示会话只能查看公开收藏夹' });
    }
    const r = await call(
      '/user/favlist_contents?Limit=50&FavlistUrlToken=' + encodeURIComponent(token),
      oauthToken
    );
    if (!r.ok) {
      const e = explain(r.code);
      return json(e.status, { error: e.msg, code: r.code, token });
    }
    return json(200, { token, items: (r.data.Items || []).map(toItem) });
  }

  if (route === '/side') {
    const [followees, contents, recent] = await mapLimited(
      ['/user/followees?Limit=50',
       '/user/contents?ContentType=all&Limit=50',
       '/user/collections?Limit=50'],
      2,
      p => call(p, oauthToken)
    );
    // 近期收藏是跨夹子的，会混进私密夹的条目，Mock 会话直接不给
    return json(200, sidePayload(followees, contents, isMock ? { ok: false } : recent));
  }

  if (route !== '/archive') {
    return json(404, { error: '未知路径', path: route });
  }

  // ── /archive：一次性返回完整档案，留给需要整份数据的场景 ──

  // 1. 收藏夹列表
  const fav = await call('/user/favlists?Limit=50', oauthToken);
  if (!fav.ok) {
    const e = explain(fav.code);
    return json(e.status, { error: e.msg, code: fav.code });
  }
  const folders = (fav.data.Items || []).filter(visible).map(toFolder);

  // 2. 每个夹子的内容。并发限 3，超了会被限流
  await mapLimited(folders.slice(0, MAX_FOLDERS_DETAIL), 3, async f => {
    const r = await call(
      '/user/favlist_contents?Limit=50&FavlistUrlToken=' + encodeURIComponent(f.token),
      oauthToken
    );
    if (!r.ok) {
      // 失败要让前端看得见，不能静默当成空夹子
      f.error = explain(r.code).msg;
      return;
    }
    f.items = (r.data.Items || []).map(toItem);
  });

  // 3. 关注、创作、近期收藏。同样限并发，任一失败只丢该块
  const [followees, contents, recent] = await mapLimited(
    ['/user/followees?Limit=50',
     '/user/contents?ContentType=all&Limit=50',
     '/user/collections?Limit=50'],
    2,
    p => call(p, oauthToken)
  );

  return json(200, Object.assign({
    generatedAt: now(),
    identity: isMock ? 'mock' : 'oauth-user',
    viewer: { name: sess.name || '', mock: isMock },
    folderCount: folders.length,
    itemCount: folders.reduce((n, f) => n + f.items.length, 0),
    folders
  }, sidePayload(followees, contents, isMock ? { ok: false } : recent)));
};
