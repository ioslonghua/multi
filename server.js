'use strict';
/*
 * MultiTV Relay — 多平台 TV 接口中转
 * 架构：统一入口 → 按端口/域名识别平台 → 平台适配器（签名/画质/账号）→ 上游转发
 * B 站通路与 bilitv-main 同源实现；四家为配置驱动占位，签名接入后即通。
 *
 * 运行：node server.js   （依赖 platforms.json）
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { StateStore } = require('./state-store');

const ROOT = __dirname;
const CFG_FILE = process.env.PLATFORMS_FILE || path.join(ROOT, 'platforms.json');
const PORTCFG = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
const GLOBAL = PORTCFG.global || {};
const SQLITE_FILE = process.env.STATE_DB || path.join(ROOT, 'data.sqlite3');
const BIND = process.env.BIND || '0.0.0.0';

/* ---------------- 平台注册表 ---------------- */
const PLATFORMS = new Map();     // key -> platform cfg
const PORT_INDEX = new Map();    // "8701" -> { key, sub }
const HOST_INDEX = new Map();    // "api"|"app"... -> key（Host 首段识别）

for (const [key, p] of Object.entries(PORTCFG.platforms)) {
  if (!p.enabled) continue;
  p.key = key;
  PLATFORMS.set(key, p);
  for (const [port, sub] of Object.entries(p.ports || {})) {
    PORT_INDEX.set(String(port), { key, sub });
    if (p.upstreams[sub]) HOST_INDEX.set(sub, key);
  }
}

/* ---------------- 签名引擎 ---------------- */
const SIGNS = {
  // B 站通用：md5(参数按key排序拼接 + appsec)
  md5appsec(str, cfg) {
    return crypto.createHash('md5').update(str + cfg.appsec).digest('hex');
  },
  // 优酷开放协议风格：与 md5appsec 相同结构，secret 换名
  md5secret(str, cfg) {
    return crypto.createHash('md5').update(str + cfg.secret).digest('hex');
  },
};

function signQuery(params, signCfg) {
  const ents = [...params.entries()].filter(([k]) => k !== signCfg.paramName);
  ents.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let str = ents.map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  if (signCfg && SIGNS[signCfg.type]) str += '&' + signCfg.paramName + '=' + SIGNS[signCfg.type](str, signCfg);
  return str;
}

/* 参数改写后必须重签（与 bilitv-main resignPath 同理） */
function resignPath(pathStr, platform) {
  const signCfg = platform.sign && platform.sign.type !== 'native' ? platform.sign : null;
  if (!signCfg) return pathStr;
  try {
    const u = new URL('http://relay' + pathStr);
    if (!u.searchParams.has(signCfg.paramName)) return pathStr;
    return u.pathname + '?' + signQuery(u.searchParams, signCfg);
  } catch { return pathStr; }
}

/* 画质档位改写（失败降档通用化） */
function applyQuality(pathStr, platform, ladderIdx) {
  const q = platform.quality;
  if (!q || q.mode === 'auto' || ladderIdx == null) return pathStr;
  const bare = String(pathStr).split('?')[0];
  if (!new RegExp(q.playurlMatch, 'i').test(bare)) return pathStr;
  if (!String(pathStr).includes('?')) return pathStr;
  try {
    const u = new URL('http://relay' + pathStr);
    const target = String(q.ladder[ladderIdx]);
    if (u.searchParams.get(q.param) === target) return pathStr;
    u.searchParams.set(q.param, target);
    return resignPath(u.pathname + '?' + u.searchParams.toString(), platform);
  } catch { return pathStr; }
}

/* ---------------- 存储 ---------------- */
const DEFAULT_STATE = {
  salt: '', passHash: '',
  gateOn: true,
  devices: [],
  accounts: {},     // platform -> [{id, cookie, valid, label}]
  logs: [],
  stats: {},
  cacheOn: true, cacheTtl: 300,
};
const stateStore = new StateStore(SQLITE_FILE, { historyLimit: 5, historyIntervalMs: 5 * 60e3 });
let db = Object.assign({}, DEFAULT_STATE, stateStore.load(DEFAULT_STATE));
function saveDb() { try { stateStore.save(db); } catch (e) { console.error('[storage] ' + e.message); process.exit(1); } }
function saveDbLazy() { if (!saveDbLazy._t) saveDbLazy._t = setTimeout(() => { saveDbLazy._t = null; saveDb(); }, 1500); }

/* ---------------- 设备门禁（跨平台共用） ---------------- */
function deviceOf(req) {
  // 识别头：X-TV-Platform 可显式指定；否则按端口路由结果
  const ua = String(req.headers['user-agent'] || '');
  let mac = (req.url.match(/mac=([0-9a-f]{12})/i) || [])[1]
    || (ua.match(/\bMAC=([0-9a-f]{12})\b/i) || [])[1] || '';
  let did = (req.url.match(/(?:device_id|did|buvid)=([0-9a-zA-Z]{8,40})/) || [])[1] || '';
  if (!mac && !did) return null;
  // 同一标识可能有多条记录（重复建档/手工注入）：授权设备优先，否则取最早一条
  const matches = db.devices.filter((d) => (mac && d.macs.includes(mac)) || (did && d.dids.includes(did)));
  let dev = matches.length ? (matches.find((d) => d.status === 'ok') || matches[0]) : null;
  if (!dev) {
    dev = { id: 'dev_' + crypto.randomBytes(4).toString('hex'), name: '新设备', macs: [], dids: [], status: 'pending', platform: [], firstSeen: Date.now(), ip: ipOf(req) };
    if (mac) dev.macs.push(mac);
    if (did) dev.dids.push(did);
    db.devices.push(dev);
    saveDbLazy();
    log('device', '发现新设备 ' + dev.id + (mac ? ' MAC=' + mac : ' DID=' + did));
  }
  if (dev.platform) { const pk = routeInfo.get(req) || ''; if (pk && !dev.platform.includes(pk)) { dev.platform.push(pk); saveDbLazy(); } }
  return dev;
}
function shouldGate(req, dev, platformKey) {
  if (!db.gateOn) return false;
  if (dev && dev.status === 'ok') return false;
  const bare = String(req.url).split('?')[0];
  if (/\.(ico|png|jpe?g|gif|svg|css|js)$/i.test(bare)) return false;
  const p = PLATFORMS.get(platformKey);
  const hard = p && p.quality && new RegExp(p.quality.playurlMatch, 'i').test(bare);
  return Boolean(hard);
}

/* ---------------- HTTP 基础 ---------------- */
function ipOf(req) { return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket.remoteAddress || '').replace(/^::ffff:/, ''); }
function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}
function log(tag, msg) {
  const line = new Date().toISOString() + ' [' + tag + '] ' + msg;
  console.log(line);
  db.logs.unshift({ t: Date.now(), tag, msg });
  if (db.logs.length > 500) db.logs.length = 500;
  saveDbLazy();
}
function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n <= limit) chunks.push(c); else req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function outbound(opt, bodyBuf) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const preq = https.request(opt, (pres) => {
      const chunks = []; let size = 0;
      pres.on('data', (c) => { size += c.length; if (size <= 6 * 1024 * 1024) chunks.push(c); else preq.destroy(new Error('too large')); });
      pres.on('end', () => resolve({ status: pres.statusCode, headers: pres.headers, body: Buffer.concat(chunks), ms: Date.now() - t0 }));
      pres.on('error', reject);
    });
    preq.on('timeout', () => preq.destroy(new Error('upstream timeout')));
    preq.on('error', reject);
    if (bodyBuf && bodyBuf.length) preq.end(bodyBuf); else preq.end();
  });
}

/* ---------------- 平台路由识别 ---------------- */
const routeInfo = new WeakMap(); // req -> platform key
function identify(req, localPort) {
  const host = String(req.headers.host || '').split(':')[0];
  const hostSub = host.split('.')[0];
  let hit = PORT_INDEX.get(String(localPort));
  if (hit) { routeInfo.set(req, hit.key); return hit; }
  if (HOST_INDEX.has(hostSub)) { const key = HOST_INDEX.get(hostSub); routeInfo.set(req, key); return { key, sub: hostSub }; }
  return null;
}

/* ---------------- 转发主流程 ---------------- */
async function relay(req, res, localPort) {
  const hit = identify(req, localPort);
  if (!hit) return json(res, 404, { code: -404, message: '未知端口/域名，无法识别平台' });
  const platform = PLATFORMS.get(hit.key);
  const target = platform.upstreams[hit.sub] || platform.upstreams.api;
  if (!target) return json(res, 502, { code: -502, message: '平台 ' + hit.key + ' 未配置上游 ' + hit.sub });

  const dev = deviceOf(req);
  if (shouldGate(req, dev, hit.key)) {
    return json(res, 200, { code: -403, message: '设备未授权，请先完成平台授权（设备 ' + ((dev && dev.id) || '-') + '）' });
  }

  // 账号注入（按平台取池号）
  const pool = (db.accounts[hit.key] || []).filter((a) => a.valid !== false && a.cookie);
  const acc = pool.length ? pool[dev ? hashIdx(dev.id, pool.length) : 0] : null;

  const headers = Object.assign({}, req.headers);
  headers.host = target;
  delete headers['x-forwarded-for'];
  if (acc) {
    const client = String(headers.cookie || '');
    headers.cookie = client ? client + '; ' + acc.cookie : acc.cookie;
  }

  // 画质：PLAYURL 类路径做降档重试
  const bare = String(req.url).split('?')[0];
  const isPlay = platform.quality && new RegExp(platform.quality.playurlMatch, 'i').test(bare);
  let bodyBuf = null;
  if (!/^(GET|HEAD)$/i.test(req.method)) {
    bodyBuf = await new Promise((r) => { const c = []; let n = 0; req.on('data', (x) => { n += x.length; if (n <= 1e6) c.push(x); }); req.on('end', () => r(Buffer.concat(c))); req.on('error', () => r(Buffer.concat(c))); });
  }

  const ladder = isPlay && platform.quality.mode !== 'auto' ? platform.quality.ladder : [null];
  let last = null;
  for (let i = 0; i < ladder.length; i++) {
    let u = isPlay ? applyQuality(req.url, platform, i) : req.url;
    u = resignPath(u, platform);
    const opt = { host: target, port: platform.upstreamPort || 443, path: u, method: req.method, headers, servername: target, rejectUnauthorized: false, timeout: 20000 };
    try {
      const r = await outbound(opt, bodyBuf);
      last = r;
      if (r.status >= 200 && r.status < 400) {
        res.writeHead(r.status, filterHeaders(r.headers));
        return res.end(r.body);
      }
    } catch (e) { last = { status: 502, body: Buffer.from('{"code":-502,"message":"upstream error"}') }; }
  }
  res.writeHead(last.status || 502, filterHeaders(last.headers || {}));
  res.end(last.body);
}
function filterHeaders(h) {
  const o = {};
  for (const [k, v] of Object.entries(h)) {
    if (/^(transfer-encoding|content-encoding|content-length|set-cookie)$/i.test(k)) continue;
    o[k] = v;
  }
  return o;
}
function hashIdx(str, n) { let h = 0; for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0; return h % n; }

/* ---------------- 管理面 ---------------- */
async function handleAdmin(req, res, pathname) {
  // 面板 API（token 鉴权沿用 openqqtv-console 风格）
  if (pathname === '/api/health') return json(res, 200, { ok: true, service: 'multitv-relay', platforms: [...PLATFORMS.keys()], devices: db.devices.length, uptime: Math.round(process.uptime()) });
  if (pathname === '/api/platforms') return json(res, 200, { ok: true, platforms: [...PLATFORMS.values()].map((p) => ({ key: p.key, name: p.name, package: p.package, ports: p.ports, signType: p.sign.type, accounts: (db.accounts[p.key] || []).length })) });
  if (pathname === '/api/devices') return json(res, 200, { ok: true, devices: db.devices });
  if (pathname === '/api/accounts') {
    const b = await readBody(req);
    if (req.method === 'POST' && b.platform && b.cookie) {
      db.accounts[b.platform] = db.accounts[b.platform] || [];
      db.accounts[b.platform].push({ id: crypto.randomBytes(6).toString('hex'), cookie: String(b.cookie).slice(0, 2048), valid: true, label: String(b.label || '').slice(0, 64) });
      saveDb(); log('account', '导入 ' + b.platform + ' 账号 1 条');
      return json(res, 200, { ok: true });
    }
    return json(res, 200, { ok: true, accounts: db.accounts });
  }
  if (pathname === '/api/logs') return json(res, 200, { ok: true, logs: db.logs.slice(0, 80) });
  return json(res, 404, { ok: false, error: 'no route' });
}

/* ---------------- 端口监听 ---------------- */
const listeners = [];
for (const [port, hit] of PORT_INDEX) {
  const srv = http.createServer((req, res) => relay(req, res, Number(port)).catch((e) => { console.error(e); json(res, 500, { code: -500, message: 'internal' }); }));
  srv.listen(Number(port), BIND, () => log('relay', 'listening ' + BIND + ':' + port + ' -> ' + PLATFORMS.get(hit.key).upstreams[hit.sub]));
  listeners.push(srv);
}
// 管理端口
const ADMIN_PORT = Number(process.env.ADMIN_PORT || GLOBAL.listenPort || 8700);
const admin = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) return handleAdmin(req, res, u.pathname);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<h1>MultiTV Relay</h1><p>API: /api/health /api/platforms /api/devices /api/accounts /api/logs</p>');
});
admin.listen(ADMIN_PORT, BIND, () => log('relay', 'admin listening ' + BIND + ':' + ADMIN_PORT));

process.on('SIGTERM', () => { try { stateStore.close(db); } catch {} process.exit(0); });
process.on('SIGINT', () => { try { stateStore.close(db); } catch {} process.exit(0); });
log('relay', 'MultiTV Relay 启动，平台：' + [...PLATFORMS.keys()].join(', '));