'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');

const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, '../platforms.json'), 'utf8'));
const SRC = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');

/** 从源码中抽出纯函数做单测（不启服务） */
function extract(name) {
  const start = SRC.indexOf('function ' + name);
  assert.ok(start > -1, '函数 ' + name + ' 存在');
  const i = SRC.indexOf('{', start);
  let depth = 0;
  for (let j = i; j < SRC.length; j++) {
    if (SRC[j] === '{') depth++;
    else if (SRC[j] === '}') { depth--; if (depth === 0) return SRC.slice(start, j + 1); }
  }
  throw new Error('unbalanced');
}

// 签名函数依赖 SIGNS 表，一并抽出
const signBlock = SRC.slice(SRC.indexOf('const SIGNS = {'), SRC.indexOf('function signQuery'));
const sandbox = { crypto, Buffer, URL, console, JSON };
vm.runInNewContext(
  signBlock + '\n' + extract('signQuery') + '\n' + extract('resignPath') +
  '\nthis.signQuery=signQuery;this.resignPath=resignPath;',
  sandbox
);
const { signQuery, resignPath } = sandbox;
const bili = CFG.platforms.bilibili;

test('平台配置完整：五家平台、14 端口不冲突、必填字段齐全', () => {
  const p = CFG.platforms;
  assert.deepEqual(Object.keys(p).sort(), ['bilibili', 'iqiyi', 'mango', 'tencent', 'youku']);
  const ports = new Set();
  for (const [k, v] of Object.entries(p)) {
    assert.ok(v.name && v.package, k + ' 缺少 name/package');
    assert.ok(v.upstreams && Object.keys(v.upstreams).length, k + ' 缺少 upstreams');
    assert.ok(v.sign && v.sign.type, k + ' 缺少 sign.type');
    assert.ok(v.quality && v.quality.playurlMatch, k + ' 缺少 quality.playurlMatch');
    for (const port of Object.keys(v.ports || {})) {
      assert.ok(!ports.has(port), '端口冲突: ' + port);
      ports.add(port);
    }
  }
  assert.equal(ports.size, 14);
});

test('B站签名与官方算法一致：md5(排序参数+appsec)', () => {
  const cfg = bili.sign;
  const params = new URLSearchParams('b=2&a=1&sign=ignore');
  const got = signQuery(params, cfg);
  const base = 'a=1&b=2';
  const expect = base + '&sign=' + crypto.createHash('md5').update(base + cfg.appsec).digest('hex');
  assert.equal(got, expect);
});

test('改参数后 resignPath 重算签名', () => {
  const out = resignPath('/x/tv/playurl?a=1&b=2&sign=deadbeef', bili);
  assert.match(out, /^\/x\/tv\/playurl\?/);
  assert.doesNotMatch(out, /sign=deadbeef/);
  assert.match(out, /sign=[0-9a-f]{32}$/);
});

test('无 sign 的路径不擅自加签', () => {
  assert.equal(resignPath('/x/tv/index?build=1', bili), '/x/tv/index?build=1');
});

test('native 签名的平台不做本地重签', () => {
  assert.equal(resignPath('/getvinfo?a=1&sign=x', CFG.platforms.tencent), '/getvinfo?a=1&sign=x');
});

test('画质档位：4K→1080P→720P 逐级降', () => {
  assert.deepEqual(bili.quality.ladder, [120, 80, 64]);
  assert.equal(bili.quality.param, 'qn');
});

test('各平台账号字段与抓包习惯一致', () => {
  assert.ok(bili.accountCookieFields.includes('SESSDATA'));
  assert.ok(CFG.platforms.tencent.accountCookieFields.includes('vusession'));
  assert.ok(CFG.platforms.youku.accountCookieFields.includes('P_ck'));
  assert.ok(CFG.platforms.iqiyi.accountCookieFields.includes('authcookie'));
  assert.ok(CFG.platforms.mango.accountCookieFields.includes('mgtv_openid'));
});

test('端口索引：B站 8701-8706 全部映射到 api/app/passport/account/bangumi/member', () => {
  const ports = Object.keys(bili.ports);
  assert.deepEqual(ports, ['8701', '8702', '8703', '8704', '8705', '8706']);
  assert.deepEqual(ports.map((x) => bili.ports[x]), ['api', 'app', 'passport', 'account', 'bangumi', 'member']);
});