// ⚠️ 自动生成，请勿直接编辑此文件。
// 原件：functions/_shared/session.js
// 同步：node tools/sync-shared.js
'use strict';

// ╔══════════════════════════════════════════════════════════════╗
// ║  会话存储 —— 这是本文件的唯一真本                              ║
// ║  functions/auth/session.js 和 functions/api/session.js 是副本， ║
// ║  由 tools/sync-shared.js 生成，不要直接改那两份。              ║
// ╚══════════════════════════════════════════════════════════════╝
//
// 为什么要有它：
//   官方原文「常驻单进程 Demo 可用进程内 Map 保存会话标识、OAuth Token、
//   过期时间和用户身份；多实例或 Serverless 使用共享会话存储。」
//   伯牙跑在云函数上，每次调用可能落在不同实例，进程内 Map 必然丢会话。
//
// 为什么用云存储而不是数据库（这条踩了不少坑，写下来免得重踩）：
//   这个环境是 **PG 模式**（Postgres-Native）。实测结论：
//     · 文档型数据库未开通 —— tcb db nosql 直接报「当前环境未开通文档型数据库」
//     · 用 SQL 建的普通表不算「数据模型」—— app.models.X 报 RESOURCE_NOT_FOUND
//     · 云函数运行时**不预装**任何 CloudBase SDK，要靠 installDependency 云端安装
//     · SDK 必须 3.x —— 2.9 对 PG 模式报「This operation is not supported」
//   云存储是这个环境里函数侧唯一开箱可读写的共享存储，所以会话落在这里。
//   桶 boya-sessions 是私有的，用 SQL 建的：
//     INSERT INTO storage.buckets (id, name, public)
//     VALUES ('boya-sessions','boya-sessions',false)
//
// 安全底线（官方交付验证清单）：
//   1. 浏览器只拿到一串随机会话标识，OAuth Token 全程留在服务端
//   2. 退出或会话失效时清理映射
//   3. Token 失效时停止读取，**绝不降级到 Access Secret 所属账号**
//      —— 否则用户会看到别人的档案，这是最严重的那类事故

const crypto = require('crypto');
const tcb = require('@cloudbase/node-sdk');

const BUCKET = 'boya-sessions';
const TTL_SECONDS = 7 * 24 * 3600;   // 知乎 OAuth 没有 refresh token，到期就重新授权

let _app = null;
function app() {
  if (!_app) _app = tcb.init({ env: process.env.TCB_ENV || tcb.SYMBOL_CURRENT_ENV });
  return _app;
}

// downloadFile / deleteFile 只认完整 fileID，形如
//   cloud://<envId>.<bucketId>/<bucket>/<key>
// 其中 <bucketId> 是环境固定值（例：6865-hello-test-xxx-1537773669），
// 没法从环境 ID 推出来。优先读环境变量；没配就在第一次上传时从返回值里学到并缓存。
let _prefix = process.env.BOYA_STORAGE_PREFIX || '';

function fileIdOf(key) {
  return _prefix ? _prefix + '/' + BUCKET + '/' + key : '';
}

function learnPrefix(fileID) {
  if (_prefix || !fileID) return;
  const i = String(fileID).indexOf('/' + BUCKET + '/');
  if (i > 0) _prefix = String(fileID).slice(0, i);
}

const now = () => Math.floor(Date.now() / 1000);

// 32 字节加密随机数。会话标识是唯一的身份凭据，不能用时间戳或自增。
function newId() {
  return crypto.randomBytes(32).toString('hex');
}

async function put(key, obj) {
  const r = await app().uploadFile({
    cloudPath: BUCKET + '/' + key,
    fileContent: Buffer.from(JSON.stringify(obj))
  });
  learnPrefix(r && (r.fileID || r.fileId));
  return r;
}

async function read(key) {
  const id = fileIdOf(key);
  if (!id) return null;          // 还没学到前缀，当作读不到
  const r = await app().downloadFile({ fileID: id });
  return JSON.parse(String(r.fileContent));
}

async function del(key) {
  const id = fileIdOf(key);
  if (!id) return;
  await app().deleteFile({ fileList: [id] });
}

/**
 * 建会话。返回会话标识，调用方把它交给浏览器。
 * @param {object} data { oauthToken, uid, name, avatar, mock, allowedFolders, ttl }
 */
async function create(data) {
  const sid = newId();
  const t = now();
  await put(sid + '.json', {
    oauthToken: data.oauthToken || '',
    // uid 可能超出 JS 安全整数范围，官方要求无损处理，所以全程按字符串存取
    uid: String(data.uid || ''),
    name: data.name || '',
    avatar: data.avatar || '',
    mock: Boolean(data.mock),
    // Mock 会话的可见范围白名单。真实会话为空数组，不受此限制
    //（真实会话的边界由知乎自己的 OAuth 授权范围决定）。
    allowedFolders: Array.isArray(data.allowedFolders) ? data.allowedFolders : [],
    createdAt: t,
    expiresAt: t + (data.ttl && data.ttl > 0 ? data.ttl : TTL_SECONDS)
  });
  return sid;
}

/**
 * 取会话。过期的当作不存在，并顺手删掉。
 * 返回 null 表示未登录或已失效 —— 调用方必须据此拒绝，不能回退到别的身份。
 */
async function get(sid) {
  if (!sid || !/^[0-9a-f]{64}$/.test(sid)) return null;
  let doc;
  try {
    doc = await read(sid + '.json');
  } catch (e) {
    return null;              // 不存在、已删除、读失败，一律当未登录
  }
  if (!doc) return null;
  if (doc.expiresAt && doc.expiresAt < now()) {
    // 过期即清理，对应官方「会话失效时清理映射」
    try { await del(sid + '.json'); } catch (e) {}
    return null;
  }
  return doc;
}

/** 退出登录：删除映射。 */
async function destroy(sid) {
  if (!sid || !/^[0-9a-f]{64}$/.test(sid)) return false;
  try { await del(sid + '.json'); return true; }
  catch (e) { return false; }
}

// ── HTTP 层的会话标识读写 ────────────────────────────────────
//
// 官方要求用 HttpOnly + Secure Cookie 承载会话标识。这里两条通道都留：
//
//   Cookie（首选）—— 符合官方要求，XSS 读不到
//   X-Boya-Session 请求头（兜底）
//
// 为什么必须有兜底：静态托管在 *.tcloudbaseapp.com，云函数在
// *.app.tcloudbase.com，**是跨站的**。Cookie 在这里属于第三方 Cookie，
// Chrome 正在逐步拦截，只走 Cookie 会让一部分用户直接登不上。
// 网关实测是回显具体 Origin 且带 allow-credentials，所以两条通道都能用。
// 等有了自有域名（同站），删掉兜底那一行即可。

const COOKIE_NAME = 'boya_sid';

function readSid(event) {
  const h = event.headers || event.header || {};
  const low = {};
  Object.keys(h).forEach(k => { low[k.toLowerCase()] = h[k]; });

  const raw = low.cookie || '';
  const hit = String(raw).split(';').map(s => s.trim())
    .find(s => s.indexOf(COOKIE_NAME + '=') === 0);
  if (hit) return hit.slice(COOKIE_NAME.length + 1);

  return low['x-boya-session'] || '';
}

function setCookie(sid, maxAge) {
  // SameSite=None 是跨站传递的前提，它要求同时带 Secure
  return COOKIE_NAME + '=' + sid +
    '; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=' +
    (maxAge == null ? TTL_SECONDS : maxAge);
}

function clearCookie() {
  return COOKIE_NAME + '=; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=0';
}

module.exports = {
  create, get, destroy,
  readSid, setCookie, clearCookie,
  COOKIE_NAME, TTL_SECONDS, BUCKET
};
