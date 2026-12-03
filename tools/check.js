#!/usr/bin/env node
'use strict';

// 回归检查。每一项都对应这个项目真实踩过的坑，不是凑数。
// 本地随时可跑：node tools/check.js
// CI 也跑同一个脚本，所以本地过了 CI 就会过。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
let failed = 0, warned = 0;

function ok(msg) { console.log('  ✓ ' + msg); }
function bad(msg) { console.log('  ✗ ' + msg); failed++; }
function warn(msg) { console.log('  ! ' + msg); warned++; }
function head(msg) { console.log('\n── ' + msg + ' ──'); }

function walk(dir, out = []) {
  for (const n of fs.readdirSync(dir)) {
    if (n === 'node_modules' || n === '.git') continue;
    const p = path.join(dir, n);
    fs.statSync(p).isDirectory() ? walk(p, out) : out.push(p);
  }
  return out;
}
const files = walk(root);

// ───────────────────────────────────────────────────────────
head('1. JS 语法');
// 只查语法。它查不出运行期错误，所以下面还有第 4 项。
const js = files.filter(f => f.endsWith('.js'));
for (const f of js) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch (e) {
    bad(path.relative(root, f) + ' 语法错误');
  }
}
if (!failed) ok(js.length + ' 个 JS 文件语法正常');

// ───────────────────────────────────────────────────────────
head('2. BOM');
// 踩过两次：带 BOM 的 cloudbaserc 让 tcb 报 INVALID_PARAM；
// 带 BOM 的 demo-archive.json 浏览器能读、Node 不能。
const textExt = ['.js', '.json', '.html', '.yml', '.md'];
let bom = 0;
for (const f of files.filter(f => textExt.includes(path.extname(f)))) {
  const b = fs.readFileSync(f);
  if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) { bad(path.relative(root, f) + ' 带 BOM'); bom++; }
}
if (!bom) ok('没有文件带 BOM');

// ───────────────────────────────────────────────────────────
head('3. JSON 可解析');
for (const f of files.filter(f => f.endsWith('.json'))) {
  try { JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { bad(path.relative(root, f) + ' 解析失败: ' + e.message.slice(0, 60)); }
}
ok('全部 JSON 可被 Node 解析');

// ───────────────────────────────────────────────────────────
head('4. 云函数能真的加载并响应');
// 这一项最重要。改完只跑 node --check 曾经漏掉 readQuery is not defined，
// 导致四个端点全部 FUNCTIONS_INVOCATION_FAILED。语法检查查不出这个。
(async () => {
  for (const [name, route] of [['api', '/health'], ['auth', '/']]) {
    try {
      const mod = require(path.join(root, 'functions', name, 'index.js'));
      if (typeof mod.main !== 'function') { bad(name + ' 没有导出 main'); continue; }
      const res = await mod.main({ path: route, queryStringParameters: {}, headers: {} });
      if (!res || typeof res.statusCode !== 'number') bad(name + route + ' 返回值不是合法响应');
      else ok(name + route + ' → HTTP ' + res.statusCode);
    } catch (e) {
      bad(name + route + ' 抛异常: ' + String(e.message).slice(0, 80));
    }
  }

  // ─────────────────────────────────────────────────────────
  head('5. 公共模块已同步');
  // CloudBase 只打包单个函数目录，_shared 下的改动必须复制进每个函数目录。
  // 忘了同步的话改动不生效，而且不报错 —— 最难查的那种。
  const before = {};
  for (const t of ['api', 'auth']) {
    const p = path.join(root, 'functions', t, 'session.js');
    if (fs.existsSync(p)) before[t] = fs.readFileSync(p, 'utf8');
  }
  try {
    execFileSync(process.execPath, [path.join(root, 'tools', 'sync-shared.js')], { stdio: 'pipe' });
  } catch (e) { bad('sync-shared.js 执行失败'); }
  let drift = 0;
  for (const t of Object.keys(before)) {
    const now = fs.readFileSync(path.join(root, 'functions', t, 'session.js'), 'utf8');
    if (now !== before[t]) { bad('functions/' + t + '/session.js 与 _shared 不同步，请先跑 node tools/sync-shared.js'); drift++; }
  }
  if (!drift) ok('api 和 auth 的 session.js 与 _shared 一致');

  // ─────────────────────────────────────────────────────────
  head('6. 示例快照自洽');
  const snapPath = path.join(root, 'public', 'demo-archive.json');
  const d = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
  const folders = d.folders || [];
  const items = folders.reduce((n, f) => n + (f.items || []).length, 0);
  if (folders.length !== d.folderCount) bad('folderCount ' + d.folderCount + ' 与实际 ' + folders.length + ' 不符');
  else if (items !== d.itemCount) bad('itemCount ' + d.itemCount + ' 与实际 ' + items + ' 不符');
  else ok(folders.length + ' 个收藏夹 / ' + items + ' 条，计数自洽');

  // 这个文件是公开部署的，私密收藏夹绝不能进来
  const priv = folders.filter(f => f.isPublic === false);
  if (priv.length) bad('示例快照包含 ' + priv.length + ' 个私密收藏夹：' + priv.map(f => f.title).join('、'));
  else ok('只含公开收藏夹');

  // 预计算主题的指纹必须和当前标题集合对得上，否则线上会回退去调接口
  if (Array.isArray(d.themes) && d.themesFor) {
    const recs = [];
    folders.forEach(f => (f.items || []).forEach(it => { if (it && it.title) recs.push(it.title); }));
    const str = recs.slice().sort().join('\u0001');
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
    const fp = h.toString(36) + '.' + recs.length;
    if (fp !== d.themesFor) warn('预计算主题的指纹已过期（' + d.themesFor + ' ≠ ' + fp + '），示例模式会回退去调接口');
    else ok('预计算主题指纹匹配，示例模式零调用');
  } else {
    warn('示例快照没有预计算主题，示例模式每个访客会触发一次大模型调用');
  }

  // ─────────────────────────────────────────────────────────
  head('7. 仓库版本与线上是否一致');
  // 改成只检查之后没有自动部署了，这一项用来盯「推了但忘了部署」。
  // 不一致只告警不失败 —— 刚推完还没来得及部署是正常状态。
  const LIVE = 'https://hello-test-d3gujp80qb568a831-1537773669.tcloudbaseapp.com/boya/';
  try {
    const crypto = require('crypto');
    const local = crypto.createHash('md5').update(fs.readFileSync(path.join(root, 'public', 'index.html'))).digest('hex');
    const r = await fetch(LIVE, { headers: { 'Cache-Control': 'no-cache' } });
    const live = crypto.createHash('md5').update(Buffer.from(await r.arrayBuffer())).digest('hex');
    if (local === live) ok('线上提供的就是仓库这一版');
    else warn('仓库与线上不一致，记得跑 tcb hosting deploy public boya -e <envId>');
  } catch (e) {
    warn('没能取到线上版本做比对：' + String(e.message).slice(0, 60));
  }

  // ─────────────────────────────────────────────────────────
  console.log('\n' + '═'.repeat(50));
  console.log(failed ? '✗ ' + failed + ' 项失败，' + warned + ' 项告警' : '✓ 全部通过，' + warned + ' 项告警');
  process.exit(failed ? 1 : 0);
})();
