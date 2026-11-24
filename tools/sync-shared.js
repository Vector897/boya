#!/usr/bin/env node
'use strict';

// 把 functions/_shared/ 下的公共模块复制到每个云函数目录。
//
// 为什么要这么干：CloudBase 部署时只打包单个函数目录（functionRoot/<函数名>/），
// 目录外的文件不会被带上，所以公共代码没法用相对路径跨目录 require。
// 复制是最省事且不引入打包器的办法。
//
// 规矩：只改 _shared/ 下的原件，副本带「自动生成」头，任何人不要直接编辑。
// 部署前（本地和 CI）都要先跑这个脚本。

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const shared = path.join(root, 'functions', '_shared');
const targets = ['auth', 'api'];

const BANNER = [
  '// ⚠️ 自动生成，请勿直接编辑此文件。',
  '// 原件：functions/_shared/%NAME%',
  '// 同步：node tools/sync-shared.js',
  ''
].join('\n');

if (!fs.existsSync(shared)) {
  console.error('× 找不到 functions/_shared');
  process.exit(1);
}

const files = fs.readdirSync(shared).filter(f => f.endsWith('.js'));
if (!files.length) {
  console.error('× _shared 下没有 .js 文件');
  process.exit(1);
}

let count = 0;
for (const f of files) {
  const src = fs.readFileSync(path.join(shared, f), 'utf8');
  const out = BANNER.replace('%NAME%', f) + src;
  for (const t of targets) {
    const dir = path.join(root, 'functions', t);
    if (!fs.existsSync(dir)) { console.error('× 没有函数目录 ' + t); process.exit(1); }
    const dest = path.join(dir, f);
    const old = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null;
    if (old === out) { console.log('  = ' + t + '/' + f + '（无变化）'); continue; }
    fs.writeFileSync(dest, out, { encoding: 'utf8' });
    console.log('  → ' + t + '/' + f);
    count++;
  }
}
console.log('同步完成，更新 ' + count + ' 个文件');
