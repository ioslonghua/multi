# MultiTV Relay · 多平台 TV 接口中转

把单平台（B 站）中转扩展为**五平台适配器架构**：B 站（云视听小电视）、腾讯视频（云视听极光）、优酷（CIBN 酷喵）、爱奇艺（银河奇异果）、芒果 TV。统一入口、统一设备授权、统一账号池、统一画质策略。

## 状态：什么能用，什么要你填

| 平台 | 通链路 | 签名 | 账号池 | 状态 |
|---|---|---|---|---|
| 哔哩哔哩 | ✅ 端口/上游/改写全通，实测打到真实上游 | ✅ md5(排序参数+appsec)，已实现 | ✅ SESSDATA 等 | **开箱可用** |
| 腾讯视频 | ✅ 路由/门禁/改写框架通 | ⚠️ 占位 `native` | ✅ 字段已定义 | 需抓包填上游域名 + 接签名 |
| 优酷 | ✅ 同上 | ⚠️ 占位 `native` | ✅ 同上 | 需抓包填域名 + client_secret |
| 爱奇艺 | ✅ 同上 | ⚠️ 占位 `native` | ✅ 同上 | 需抓包填域名 + authcookie 规则 |
| 芒果 TV | ✅ 同上 | ⚠️ 占位 `native` | ✅ 同上 | 需抓包填域名 + atc 参数 |

**为什么四家不能直接开箱**：每家 TV 端的 API 域名、签名算法（多半在 `lib*.so` 里）、会员凭据格式都不同，且不公开。框架把所有接入点都留出来了，抓一次包就能填。

## 架构

```
客户端(TV/盒子)
   │  按端口或 Host 首段识别平台
   ▼
┌──────────────────────────────────────────┐
│ server.js  统一入口（14 个监听端口）      │
│  ├ 设备识别（MAC/DID）→ 门禁              │
│  ├ 账号池（按平台分池，设备粘性分配）      │
│  ├ 画质改写（4K→1080P→720P 降档重试）     │
│  ├ 签名重算（改参数必须重签）             │
│  └ 上游转发（超时、体积上限、头部过滤）    │
└──────────────────────────────────────────┘
   │
   ▼  platforms.json 驱动
bilibili(api/app/passport/account/bangumi/member) · tencent(api/media) · youku · iqiyi · mango
```

## 快速开始

```bash
npm ci                      # better-sqlite3
node server.js              # 14 个中转端口 + 1 个管理端口 8700
```

| 平台 | 端口 | 说明 |
|---|---|---|
| B 站 | 8701 api / 8702 app / 8703 passport / 8704 account / 8705 bangumi / 8706 member | 与 bilitv-main 的 8601-8606 同构 |
| 腾讯 | 8711 api / 8712 media | |
| 优酷 | 8721 api / 8722 play | |
| 爱奇艺 | 8731 api / 8732 play | |
| 芒果 | 8741 api / 8742 play | |
| 管理面 | 8700 | `/api/health` `/api/platforms` `/api/devices` `/api/accounts` `/api/logs` |

## 设备授权

- 请求带 `mac=`（12 位 hex）或 `device_id=`/`buvid=` 即被识别，首次自动建档为 `pending`
- 取流类接口（`playurl`、`getvinfo` 等）未授权一律 `code:-403`
- 授权：把设备 `status` 改为 `ok`（多平台共用一套设备表）
- 同一标识有多条记录时，**授权设备优先匹配**（已修复先匹配先赢的 bug）

## 各平台接入步骤（四家通用）

1. **抓包**：盒子挂 `mitmproxy`/Charles，打开目标 App 播放一集，抓 JSON 请求
2. **填上游**：把抓到的 Host 填进 `platforms.json` 对应平台的 `upstreams`，端口填进 `ports`
3. **填签名**：若签名是 `md5(排序参数+secret)` 结构，改 `sign.type` 为 `md5appsec`/`md5secret` 并填密钥；若是原生 so 算出，用 jadx 看 `lib*.so` 的 JNI 导出，把算法写成模块并注册到 `SIGNS`
4. **填账号**：`POST /api/accounts {platform, cookie}`，cookie 按该平台 `accountCookieFields` 拼
5. **验证**：`curl localhost:8711/<抓包里的路径>?mac=<你的盒子>`，对比直连结果

## 实测证据（本机）

- B 站：经 8701 转发 `/x/v2/param`，返回与直连上游**逐字节一致**的 JSON
- 门禁：未授权 `-403`；授权设备放行后打到上游返回上游自己的 `-400`（证明真的出去了）
- 四家：路由识别正确（各自端口），占位上游返回 `502`，填入真实域名即通
- 测试：`npm test` 8/8 通过

## 与现有项目的关系

- `bilitv-main`（55/55 测试通过的完整 B 站中转）：**保持不动**；本项目 B 站通路是它的精简复刻，两者可并存
- `openqqtv-console`：TV 端 App 群控平台，负责把盒子拉到目标应用；本中转负责内容解析，互补

## License

ISC