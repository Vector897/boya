# 伯牙 Boya

把你在知乎留下的痕迹——收藏、关注、创作——整理成一份可读、可检索、可带走的个人知识档案。

知乎黑客松 S3 · 湾区共创季参赛作品 · 赛道：AI × 知识与探索

## 在线体验

**免登录完整体验**（推荐）
https://hello-test-d3gujp80qb568a831-1537773669.tcloudbaseapp.com/boya/?demo=1

**生成你自己的档案**（用知乎账号授权）
https://hello-test-d3gujp80qb568a831-1537773669.tcloudbaseapp.com/boya/

> 首次打开可能先出现腾讯云测试域名的「风险提醒」页，点「确定访问」继续，不是故障。
> 去掉它需要自有域名与 ICP 备案。

## 结构

```
public/              静态前端（零构建）
  index.html         档案页，含「示例」与「登录」两个入口
  demo-archive.json  静态示例快照，不调用接口
functions/
  auth/              知乎 OAuth 回调：换 token、建会话
  api/               档案 API：拉取收藏夹 / 关注 / 创作并整理
cloudbaserc.json     CloudBase 部署配置
```

## 运行

静态页直接用浏览器打开 `public/index.html`，加 `?demo=1` 看示例档案。

## 检查

```bash
node tools/check.js
```

语法、BOM、JSON 可解析、云函数能否真的加载并响应、公共模块是否同步、
示例快照是否自洽、仓库与线上是否一致。每一项都对应踩过的坑，注释写在脚本里。

GitHub Actions 跑的就是这个脚本（`.github/workflows/check.yml`）。

## 部署

部署**由维护者在本地执行**，CI 不自动部署——云函数的环境变量必须随部署一起下发，
而 CI 只能从仓库 Secret 拼这些值，会把本地用真实凭证部署的配置覆盖回去。

```bash
npm i -g @cloudbase/cli
tcb login

node tools/sync-shared.js          # 必须先跑：CloudBase 只打包单个函数目录
node tools/check.js                # 建议先跑

tcb hosting deploy public boya -e <envId>
tcb fn deploy auth --force --config-file cloudbaserc.local.json
tcb fn deploy api  --force --config-file cloudbaserc.local.json
```

`cloudbaserc.local.json` 含环境变量的真实值，已在 `.gitignore` 中，不要提交。

## 服务端环境变量

云函数需要以下环境变量，均在 CloudBase 控制台配置，不写入代码：

| 变量 | 用途 |
|---|---|
| `ZHIHU_ACCESS_SECRET` | 知乎开放平台调用凭证 |
| `ZHIHU_OAUTH_APP_ID` | OAuth 应用 ID |
| `ZHIHU_OAUTH_APP_KEY` | OAuth 应用密钥，仅后端使用 |
| `ZHIHU_OAUTH_REDIRECT_URI` | 回调地址，须与登记值完全一致 |
| `BOYA_FRONTEND_URL` | 换取 token 后跳回的前端地址 |
| `DEEPSEEK_API_KEY` | 主题归纳所用模型的调用凭证 |
| `BOYA_STORAGE_PREFIX` | 会话存储的 fileID 前缀，环境固定值 |

## 接口

所有数据接口都要求会话，未登录一律 401。

| 路径 | 说明 |
|---|---|
| `GET /api/health` | 健康检查，不消耗额度，无需会话 |
| `GET /api/skeleton` | 收藏夹骨架，首屏只等这一次调用 |
| `GET /api/folder?token=` | 单个收藏夹的内容，前端并发拉取 |
| `GET /api/side` | 关注、创作、近期收藏 |
| `GET /api/archive` | 一次性返回完整档案 |
| `POST /api/themes` | 从前端传来的标题归纳主题，**不消耗知乎额度** |
| `GET /auth/login` | 发起知乎 OAuth 授权 |
| `GET /auth/callback` | OAuth 回调，换 token 并建会话 |
| `GET /auth/me` | 当前会话身份，不返回 token |
| `GET /auth/logout` | 清除会话 |

## 隐私

只读不写。不进行点赞、关注、评论、发布等任何写操作。档案默认私有。
示例快照仅包含公开收藏夹。
