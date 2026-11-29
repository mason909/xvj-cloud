const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + g + '\n      want ' + w); }
}
function between(src, start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error('missing block ' + start);
  return src.slice(a, b);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function settle() {
  for (let i = 0; i < 10; i++) await tick();
}
function response() {
  return { statusCode: 200, body: null, done: false, status(v) { this.statusCode = v; return this; }, json(v) { this.body = v; this.done = true; return this; } };
}
function loadRoute(start, end, responder, extra) {
  const calls = [], events = [], logs = [], published = [];
  const conn = { query(sql, params) {
    calls.push({ sql, params });
    try { return Promise.resolve(responder(sql, params, calls)); }
    catch (err) { return Promise.reject(err); }
  } };
  let handler;
  const deps = Object.assign({
    app: { delete(p, fn) { handler = fn; }, post(p, fn) { handler = fn; }, put(p, fn) { handler = fn; } },
    withTransaction(work, done) {
      events.push('begin');
      Promise.resolve().then(() => work(conn)).then(result => { events.push('commit'); done(null, result); }, err => { events.push('rollback'); done(err); });
    },
    queryConnection: (c, sql, params) => c.query(sql, params),
    logAction: (...args) => logs.push(args),
    publishToDeviceCommand: (...args) => { events.push('publish'); published.push(args); },
    publishAuthRevoked: (...args) => { events.push('revoke'); },
    normalizeStoreName: nameApi.normalizeStoreName,
    normalizeRoomName: nameApi.normalizeRoomName,
    guardPresetWrite: (res, work) => work(),
    validateNewPresetRefs: (nextCfg, existingCfg, done) => done(null),
    crypto,
    padPairTails: new Map(),
    console: { log() {} }
  }, extra || {});
  new Function(...Object.keys(deps), between(server, start, end) + '\nreturn null;')(...Object.values(deps));
  return { handler, calls, events, logs, published };
}
async function invoke(route, req) {
  const res = response();
  route.handler(req, res);
  for (let i = 0; i < 20 && !res.done; i++) await tick();
  return res;
}
function funcs(deps, block, result) {
  return new Function(...Object.keys(deps), block + '\nreturn ' + result + ';')(...Object.values(deps));
}
const nameApi = new Function(between(server, 'function normalizeStoreName(', "app.get('/api/stores'") + '\nreturn {normalizeStoreName, normalizeRoomName};')();

(async function () {
  console.log('客户/房间服务端边界');
  eq('客户名去首尾空格', nameApi.normalizeStoreName('  MAGO  ').name, 'MAGO');
  eq('空白客户名拒绝', nameApi.normalizeStoreName('   ').error, '店铺名称不能为空');
  eq('超长客户名拒绝', nameApi.normalizeStoreName('x'.repeat(101)).error, '店铺名称不能超过 100 个字符');
  eq('房间名去首尾空格', nameApi.normalizeRoomName(' 201 ').name, '201');
  eq('超长房间名拒绝', nameApi.normalizeRoomName('x'.repeat(51)).error, '房间名称不能超过 50 个字符');

  {
    const route = loadRoute("app.put('/api/stores/:name'", '// 【S-11d】', sql => {
      if (sql.includes('SELECT id, name FROM stores')) return [{ id: 1, name: 'OLD' }];
      if (sql.includes('SELECT id, store_name FROM rooms')) return [{ id: 'r1', store_name: 'OLD' }, { id: 'r2', store_name: 'OLD' }];
      return { affectedRows: 1 };
    }, { normalizeStoreName: nameApi.normalizeStoreName });
    const res = await invoke(route, { params: { name: 'OLD' }, body: { newName: ' NEW ' } });
    eq('店铺改名成功', [res.statusCode, res.body.newName, res.body.rooms_updated], [200, 'NEW', 2]);
    eq('店铺改名先锁客户再锁房间', route.calls.slice(0, 2).map(x => x.sql.includes('FOR UPDATE')), [true, true]);
    eq('店铺改名同步设备', route.calls.some(x => x.sql === 'UPDATE devices SET store = ? WHERE store = ?'), true);
    eq('店铺改名提交后记审计', [route.events.includes('commit'), route.logs.length], [true, 1]);
  }
  {
    const route = loadRoute("app.put('/api/stores/:name'", '// 【S-11d】', sql => {
      if (sql.includes('SELECT id, name FROM stores')) return [{ id: 1, name: 'OLD' }];
      if (sql.includes('SELECT id, store_name FROM rooms')) return [{ id: 'r1', store_name: 'NEW' }];
      return { affectedRows: 1 };
    });
    const res = await invoke(route, { params: { name: 'OLD' }, body: { newName: 'NEW' } });
    eq('目标客户名已有房间时拒绝改名', res.statusCode, 409);
    eq('冲突改名不写库', route.calls.filter(x => x.sql.startsWith('UPDATE')).length, 0);
  }
  {
    const route = loadRoute("app.put('/api/stores/:name'", '// 【S-11d】', sql => {
      if (sql.includes('SELECT id, name FROM stores')) return [{ id: 1, name: 'OLD' }];
      if (sql.includes('SELECT id, store_name FROM rooms')) return [];
      if (sql === 'UPDATE devices SET store = ? WHERE store = ?') throw new Error('device update failed');
      return { affectedRows: 1 };
    });
    const res = await invoke(route, { params: { name: 'OLD' }, body: { newName: 'NEW' } });
    eq('店铺改名设备更新失败返回 500', res.statusCode, 500);
    eq('店铺改名失败回滚且不记成功审计', [route.events.includes('rollback'), route.logs.length], [true, 0]);
  }
  {
    const route = loadRoute("app.delete('/api/stores/:name'", '// 顶层裸建表', sql => {
      if (sql.includes('SELECT id FROM stores')) return [{ id: 1 }];
      if (sql.includes('SELECT id FROM rooms')) return [{ id: 'r1' }];
      return { affectedRows: 1 };
    });
    const res = await invoke(route, { params: { name: 'OLD' } });
    eq('名下有房间不能删客户', res.statusCode, 409);
    eq('拒绝删客户不执行删除', route.calls.some(x => x.sql.startsWith('DELETE FROM stores')), false);
  }
  {
    const route = loadRoute("app.delete('/api/stores/:name'", '// 顶层裸建表', sql => {
      if (sql.includes('SELECT id FROM stores')) return [{ id: 1 }];
      if (sql.includes('SELECT id FROM rooms')) return [];
      if (sql.includes('SELECT id FROM devices')) return [{ id: 'd1' }];
      return { affectedRows: 1 };
    });
    const res = await invoke(route, { params: { name: 'OLD' } });
    eq('仍有已授权设备不能删客户', res.statusCode, 409);
    eq('设备未处理时不删客户', route.calls.some(x => x.sql.startsWith('DELETE FROM stores')), false);
  }
  {
    const route = loadRoute("app.delete('/api/stores/:name'", '// 顶层裸建表', sql => {
      if (sql.includes('SELECT id FROM stores')) return [{ id: 1 }];
      if (sql.includes('SELECT id FROM rooms')) return [];
      if (sql.includes('SELECT id FROM devices')) return [];
      return { affectedRows: 1 };
    });
    const res = await invoke(route, { params: { name: 'OLD' } });
    eq('空客户可删除并清理历史设备归属', [res.statusCode, route.calls.some(x => x.sql.startsWith("UPDATE devices SET store = ''"))], [200, true]);
  }

  {
    const ids = [];
    const route = loadRoute("app.post('/api/rooms'", '// 【S-04i】', sql => {
      if (sql.startsWith('INSERT INTO rooms')) { ids.push(sql); return { affectedRows: 1 }; }
      return { affectedRows: 1 };
    }, { prepareRoomConfig: () => ({ cfg: {} }) });
    const a = await invoke(route, { body: { store_name: ' S ', name: ' 201 ' } });
    const b = await invoke(route, { body: { store_name: 'S', name: '202' } });
    eq('建房使用规范化客户与房间名', route.calls.find(x => x.sql.startsWith('INSERT INTO rooms')).params.slice(1, 3), ['S', '201']);
    eq('同毫秒建房 ID 不碰撞', a.body.id !== b.body.id, true);
    eq('建房先锁客户', route.calls.some(x => x.sql === 'SELECT id FROM stores WHERE name = ? FOR UPDATE'), true);
  }
  {
    const route = loadRoute("app.post('/api/rooms'", '// 【S-04i】', sql => {
      if (sql.startsWith('INSERT INTO rooms')) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
      return { affectedRows: 1 };
    }, { prepareRoomConfig: () => ({ cfg: {} }) });
    const res = await invoke(route, { body: { store_name: 'S', name: '201' } });
    eq('重复房名返回 409', res.statusCode, 409);
    eq('重复房名不记创建审计', route.logs.length, 0);
  }
  {
    const route = loadRoute("app.put('/api/rooms/:id'", '// 【S-04b】', sql => {
      if (sql.includes('SELECT name FROM rooms')) return [];
      return { affectedRows: 1 };
    });
    const res = await invoke(route, { params: { id: 'gone' }, body: { name: '201' } });
    eq('改名不存在的房间返回 404', res.statusCode, 404);
  }
  {
    const route = loadRoute("app.delete('/api/rooms/:id'", '// 【S-16a】', sql => {
      if (sql.includes('SELECT name, store_name FROM rooms')) return [];
      return { affectedRows: 1 };
    }, { padPairCodes: new Map() });
    const res = await invoke(route, { params: { id: 'gone' } });
    eq('删除不存在的房间返回 404', res.statusCode, 404);
    eq('删房不存在时不发停播命令', route.published.length, 0);
  }
  {
    const route = loadRoute("app.delete('/api/rooms/:id'", '// 【S-16a】', sql => {
      if (sql.includes('SELECT name, store_name FROM rooms')) return [{ name: '201', store_name: 'S' }];
      if (sql.includes('SELECT id, fingerprint FROM devices')) return [{ id: 'd1', fingerprint: 'fp1' }];
      if (sql === 'DELETE FROM room_pads WHERE room_id = ?') throw new Error('pad delete failed');
      return { affectedRows: 1 };
    }, { padPairCodes: new Map() });
    const res = await invoke(route, { params: { id: 'r1' } });
    eq('删房 PAD 清理失败返回 500', res.statusCode, 500);
    eq('删房失败不发停播命令且不记成功审计', [route.published.length, route.logs.length], [0, 0]);
  }
  {
    const route = loadRoute("app.delete('/api/rooms/:id'", '// 【S-16a】', sql => {
      if (sql.includes('SELECT name, store_name FROM rooms')) return [{ name: '201', store_name: 'S' }];
      if (sql.includes('SELECT id, fingerprint FROM devices')) return [{ id: 'd1', fingerprint: 'fp1' }];
      return { affectedRows: 1 };
    }, { padPairCodes: new Map() });
    const res = await invoke(route, { params: { id: 'r1' } });
    eq('删房成功返回解绑设备数', [res.statusCode, res.body.devices_unbound], [200, 1]);
    eq('停播与撤销授权在事务提交后发', route.events.slice(-3), ['commit', 'publish', 'revoke']);
    eq('删房按设备→PAD→房间顺序清理', route.calls.filter(x => /^(UPDATE devices|DELETE FROM room_pads|DELETE FROM rooms)/.test(x.sql)).map(x => x.sql.startsWith('UPDATE') ? x.sql.split(' ')[0] + ':' + x.sql.split(' ')[1] : x.sql.split(' ')[0] + ':' + x.sql.split(' ')[2]), ['UPDATE:devices', 'DELETE:room_pads', 'DELETE:rooms']);
  }

  console.log('PAD 与客户管理交叉边界');
  const pad = {};
  const padNames = ['sha256Hex', 'padCodeHash', 'padTokenHash', 'normalizePadKey', 'normalizePadName', 'padTokenOf',
    'padLastSeenMs', 'padOnline', 'padPublicView', 'padDeviceBrief', 'padFindPairRoom', 'padBindFail', 'padBindLocked',
    'padPairCodes', 'padBindFails', 'PAD_ONLINE_MS', 'PAD_CODE_RE', 'PAD_CODE_TTL_MS', 'PAD_BIND_MAX_FAILS', 'PAD_BIND_LOCK_MS'];
  new Function('exports', 'crypto', between(server, 'const PAD_ONLINE_MS =', '/** 房间当前的主执行器') + '\nObject.assign(exports, {' + padNames.join(',') + '});')(pad, crypto);
  {
    pad.padPairCodes.clear();
    const route = loadRoute("app.post('/api/rooms/:id/pad/pair'", '// 【S-16c】', sql => {
      if (sql.includes('SELECT id, name FROM rooms')) return [];
      return { affectedRows: 1 };
    }, pad);
    const res = await invoke(route, { params: { id: 'gone' } });
    eq('不存在的房间不能生成配对码', [res.statusCode, pad.padPairCodes.size], [404, 0]);
  }
  {
    pad.padPairCodes.clear();
    const route = loadRoute("app.post('/api/rooms/:id/pad/pair'", '// 【S-16c】', sql => {
      if (sql.includes('SELECT id, name FROM rooms')) return [{ id: 'r1', name: '201' }];
      if (sql.includes('SELECT id FROM room_pads')) return [{ id: 'p1' }];
      return { affectedRows: 1 };
    }, pad);
    const res = await invoke(route, { params: { id: 'r1' } });
    eq('已绑定 PAD 的房间不能重复配对', [res.statusCode, pad.padPairCodes.size], [409, 0]);
  }
  {
    pad.padPairCodes.clear();
    const code = '01234567';
    pad.padPairCodes.set('r1', { hash: pad.padCodeHash(code), exp: Date.now() + 60000 });
    let inserted = 0;
    const route = loadRoute("app.post('/api/pad/bind'", '// PAD 报到', sql => {
      if (sql.includes('SELECT id, name, store_name FROM rooms')) {
        pad.padPairCodes.set('r1', { hash: pad.padCodeHash(code), exp: Date.now() + 120000 });
        return [{ id: 'r1', name: '201', store_name: 'S' }];
      }
      if (sql.startsWith('INSERT INTO room_pads')) inserted++;
      return { affectedRows: 1 };
    }, Object.assign({}, pad, { loginSource: () => '127.0.0.1' }));
    const res = await invoke(route, { body: { code, pad_key: 'padkey123' } });
    eq('配对码被换新后旧请求不能绑定', res.statusCode, 409);
    eq('失效配对码不插入 PAD', inserted, 0);
  }
  {
    pad.padPairCodes.clear();
    const code = 'ABCDEF12';
    pad.padPairCodes.set('r1', { hash: pad.padCodeHash(code), exp: Date.now() + 60000 });
    const route = loadRoute("app.post('/api/pad/bind'", '// PAD 报到', sql => {
      if (sql.includes('SELECT id, name, store_name FROM rooms')) return [{ id: 'r1', name: '201', store_name: 'S' }];
      if (sql.includes('SELECT id FROM room_pads WHERE room_id')) return [];
      if (sql.includes('SELECT id, room_id FROM room_pads WHERE pad_key')) return [];
      if (sql.includes('SELECT id, name, status FROM devices')) return [{ id: 'd1', name: 'BOX', status: 'online' }];
      return { affectedRows: 1 };
    }, Object.assign({}, pad, { loginSource: () => '127.0.0.1' }));
    const res = await invoke(route, { body: { code, pad_key: 'padkey123', name: 'PAD' } });
    eq('PAD 配对成功发一次性 token', [res.statusCode, !!res.body.token, res.body.device.id], [200, true, 'd1']);
    eq('PAD 配对成功后消费配对码', pad.padPairCodes.has('r1'), false);
    eq('PAD 绑定先锁房间', route.calls[0].sql.includes('FROM rooms WHERE id = ? FOR UPDATE'), true);
    eq('PAD key 查重不加间隙锁', route.calls.find(x => x.sql.includes('FROM room_pads WHERE pad_key')).sql.includes('FOR UPDATE'), false);
  }
  {
    pad.padPairCodes.clear();
    const tails = new Map(), works = [], responses = [response(), response()];
    const respond = sql => {
      if (sql.includes('SELECT id, name FROM rooms')) return [{ id: 'r1', name: '201' }];
      if (sql.includes('SELECT id FROM room_pads')) return [];
      return { affectedRows: 1 };
    };
    const route = loadRoute("app.post('/api/rooms/:id/pad/pair'", '// 【S-16c】', respond,
      Object.assign({}, pad, { padPairTails: tails, withTransaction(work, done) { works.push({ work, done }); } }));
    const conn = { query(sql, params) { route.calls.push({ sql, params }); return Promise.resolve(respond(sql, params)); } };
    route.handler({ params: { id: 'r1' } }, responses[0]);
    route.handler({ params: { id: 'r1' } }, responses[1]);
    await settle();
    eq('同房配对码生成事务串行', works.length, 1);
    works[0].done(null, await works[0].work(conn));
    await settle();
    eq('前一个响应完成后才生成下一个码', [works.length, responses[0].done, responses[1].done], [2, true, false]);
    works[1].done(null, await works[1].work(conn));
    await settle();
    eq('配对码 Map 保留最后返回的码', [pad.padPairCodes.get('r1').hash === pad.padCodeHash(responses[1].body.code), tails.size], [true, 0]);
  }
  {
    const route = loadRoute("app.delete('/api/rooms/:id/pad'", '// 【S-05h】', sql => {
      if (sql.includes('SELECT id FROM rooms')) return [];
      return { affectedRows: 1 };
    }, pad);
    const res = await invoke(route, { params: { id: 'gone' } });
    eq('房间删除后不能残留 PAD 解绑操作', res.statusCode, 404);
  }

  console.log('设备与客户归属边界');
  {
    const route = loadRoute("app.post('/api/devices/:id/authorize'", '// ============================================================================\n// 📦 素材管理 API', sql => {
      if (sql.includes('SELECT id, store_name FROM rooms')) return [{ id: 'r1', store_name: 'S1' }];
      if (sql.includes('SELECT id, status FROM devices')) return [{ id: 'd1', status: 'offline' }];
      return { affectedRows: 1 };
    }, Object.assign({ sendAuthResponse() {} }, nameApi));
    const res = await invoke(route, { params: { id: 'd1' }, query: { store: 'S2', room_id: 'r1' }, body: {} });
    eq('授权拒绝客户与房间不一致', res.statusCode, 400);
    eq('归属冲突不修改设备', route.calls.some(x => x.sql.startsWith('UPDATE devices SET authorized')), false);
  }
  {
    const route = loadRoute("app.post('/api/devices/:id/authorize'", '// ============================================================================\n// 📦 素材管理 API', sql => {
      if (sql.includes('SELECT id, status FROM devices')) return [{ id: 'd1', status: 'offline' }];
      return { affectedRows: 1 };
    }, Object.assign({ sendAuthResponse() {} }, nameApi));
    const res = await invoke(route, { params: { id: 'd1' }, query: { store: 'S' }, body: {} });
    eq('无房授权先锁客户再锁设备', [res.statusCode, route.calls[0].sql.startsWith('INSERT INTO stores'), route.calls[1].sql.includes('FROM devices')], [200, true, true]);
  }
  {
    const route = loadRoute("app.post('/api/devices/:id/bind-room'", '// 【S-05i】', sql => {
      if (sql.includes('SELECT id, name, store_name, config FROM rooms')) return [{ id: 'r2', name: '202', store_name: 'S2', config: '{}' }];
      if (sql.includes('SELECT name, fingerprint, authorized, status, store FROM devices')) return [{ name: 'BOX', fingerprint: 'fp', authorized: 1, status: 'online', store: 'S1' }];
      return { affectedRows: 1 };
    }, { notifyDeviceRoomConfig() {} });
    const res = await invoke(route, { params: { id: 'd1' }, body: { room_id: 'r2' } });
    eq('跨客户绑房同步设备所属客户', [res.statusCode, route.calls.find(x => x.sql.startsWith('UPDATE devices SET room_id')).params], [200, ['r2', 'S2', 'd1']]);
    eq('绑房先锁房间再锁设备', route.calls[0].sql.includes('FROM rooms'), true);
  }

  console.log('客户/房间前端边界');
  {
    const s = { stores: ['OLD'], storeDetails: [] }, oldResponse = deferred(), freshResponse = deferred();
    let renders = 0, n = 0;
    const env = { s, apiGet: () => (n++ === 0 ? oldResponse : freshResponse).promise, asList: x => x, localStorage: { setItem() {} }, rd() { renders++; }, console };
    const api = funcs(env, between(html, 'var _storesSeq = 0;', '// 预设素材'), '{loadStores: loadStores}');
    const old = api.loadStores(), fresh = api.loadStores();
    freshResponse.resolve([{ name: 'NEW' }]);
    oldResponse.resolve([{ name: 'OLD' }]);
    await fresh; await old;
    eq('旧客户列表响应不能覆盖新列表', [s.stores, renders], [['NEW'], 1]);
  }
  {
    const s = { p: 'devices', df: '已删除客户', rf: 'old', stores: [], _wpDraft: {}, _roomSelectSeq: 0, _roomDetailSeq: 0 };
    let reloaded = '', renders = 0, cleared = 0;
    const env = { s, apiGet: async () => [{ name: '客户甲' }], asList: x => x,
      localStorage: { setItem() {} }, lr: async () => { reloaded = s.df; },
      _clearRoomDrafts() { cleared++; s._wpDraft = null; }, rd() { renders++; }, console };
    const api = funcs(env, between(html, 'var _storesSeq = 0;', '// 预设素材'), '{loadStores: loadStores}');
    await api.loadStores();
    eq('已删除客户自动纠正到首个有效客户', [s.df, s.rf, reloaded, s._wpDraft], ['客户甲', '', '客户甲', null]);
    eq('纠正客户时作废旧房请求并清理草稿', [cleared, s._roomSelectSeq, s._roomDetailSeq, renders], [1, 1, 1, 1]);
  }
  {
    const s = { rf: 'old', rooms: [{ id: 'old' }], _wpDraft: {}, _psDraft: {}, _logoDraft: {}, _pad: {} };
    const gate = deferred(), details = { a: deferred(), b: deferred() };
    let resets = 0, paints = 0;
    const env = { s, localStorage: { setItem() {} }, _resetWinEditorState: async () => { resets++; await gate.promise; },
      _wpLearnReset() {}, _padStopPoll() {}, _padBegin() {}, rd() {}, rmDevice() { paints++; }, _winClearHistory() {},
      apiGet: url => details[url.split('/').pop()].promise, console };
    const api = funcs(env, between(html, 'var _roomSelectSeq = 0;', '// 【F-06c】'), '{sr: sr}');
    const a = api.sr('a'), b = api.sr('b');
    gate.resolve(); await a;
    details.b.resolve({ id: 'b', config_rev: 'rev-b' });
    await b;
    details.a.resolve({ id: 'a', config_rev: 'rev-a' });
    await tick();
    eq('连续切房以最后一次选择为准', [s.rf, resets, s._wpDraft, s._psDraft, s._logoDraft, s._pad], ['b', 2, null, null, null, null]);
    eq('旧房间详情不覆盖新房', [s.rooms.map(x => x.id), s._winBaseRev], [['old'], 'rev-b']);
    eq('新房详情只重绘一次', paints, 2);
  }
  {
    const s = { df: 'A', rooms: [], rf: '' }, pending = deferred();
    let modal, request, selected = '';
    const env = { s, inputModal(title, label, value, cb) { modal = cb; }, apiPost: (url, body) => { request = { url, body }; return pending.promise; },
      loadStores: async () => {}, lr: async () => {}, sr: async id => { selected = id; }, alert() {}, console };
    const api = funcs(env, between(html, 'function createRoom()', '// 删除房间'), '{createRoom: createRoom}');
    api.createRoom();
    const work = modal('201');
    s.df = 'B';
    pending.resolve({ id: 'room_new' });
    await work;
    eq('建房使用弹窗打开时的客户', request.body.store_name, 'A');
    eq('操作中切店不抢选新房', selected, '');
  }
  {
    const s = { df: 'A', rooms: [{ id: 'r1' }, { id: 'r2' }], rf: 'r2' }, pending = deferred();
    const removed = [];
    const env = { s, confirm: () => true, apiCall: () => pending.promise, localStorage: { removeItem: v => removed.push(v) },
      _clearRoomDrafts() {}, lr: async () => {}, alert() {}, _winUndoKey: '', _winClearHistory() {} };
    const api = funcs(env, between(html, 'async function dr(e, id)', '// 同一房间的配置写入'), '{dr: dr}');
    const work = api.dr({ stopPropagation() {} }, 'r1');
    pending.resolve({ success: true });
    await work;
    eq('删除非当前房间保留当前选择', [s.rf, removed], ['r2', []]);
    eq('删除后本地列表移除对应房间', s.rooms.map(x => x.id), ['r2']);
  }
  {
    const s = { df: 'A' }, pending = deferred(), selected = [];
    let modal, request;
    const env = { s, inputModal(title, label, value, cb) { modal = cb; },
      apiPost: (url, body) => { request = { url, body }; return pending.promise; },
      loadStores: async () => {}, sd: async name => { selected.push(name); }, alert() {} };
    const api = funcs(env, between(html, 'function as()', 'async function ds('), '{as: as}');
    api.as();
    const work = modal('C');
    s.df = 'B';
    pending.resolve({ success: true, name: 'C', existed: false });
    await work;
    eq('新建客户使用弹窗打开时的客户上下文', [request.url, request.body], ['/api/stores', { name: 'C' }]);
    eq('新建客户期间切店不抢选', selected, []);
  }
  {
    const s = { p: 'devices', df: 'A', rf: 'r1', stores: ['A', 'B'], storeDetails: [{ name: 'A' }, { name: 'B' }], rooms: [{ id: 'r1' }], _roomOnline: { r1: true } };
    const alerts = [], reloaded = [];
    let cleared = 0, painted = 0;
    const env = { s, confirm: () => true, apiCall: async () => ({ success: true }),
      localStorage: { setItem() {} }, _clearRoomDrafts() { cleared++; }, rd() { painted++; },
      loadStores: async () => false, lr: async () => { reloaded.push(s.df); }, rmDevice() {}, alert: text => alerts.push(text) };
    const api = funcs(env, between(html, 'async function ds(', '// 【F-07】'), '{ds: ds}');
    await api.ds({ stopPropagation() {} }, 'A');
    eq('删店刷新失败也先移除本地客户并切换', [s.stores, s.df, s.rf, s.rooms, reloaded], [['B'], 'B', '', [], ['B']]);
    eq('删店刷新失败有明确提示', [alerts.length, alerts[0].includes('列表刷新失败'), cleared, painted], [1, true, 1, 1]);
  }

  console.log('结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exitCode = fail ? 1 : 0;
})().catch(err => { console.error(err); process.exitCode = 1; });
