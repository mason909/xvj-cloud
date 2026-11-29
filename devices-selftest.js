const fs = require('fs');
const path = require('path');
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
function response() {
  return { statusCode: 200, body: null, status(v) { this.statusCode = v; return this; }, json(v) { this.body = v; return this; } };
}
function loadRoute(start, end, state, opts) {
  opts = opts || {};
  const calls = [], published = [], logs = [];
  const conn = { query(sql, params) {
    calls.push({ sql, params });
    if (opts.failSql && sql.includes(opts.failSql)) return Promise.reject(new Error('cascade failed'));
    if (sql.includes('SELECT authorized, status FROM devices')) return Promise.resolve(state.device ? [{ authorized: state.device.authorized, status: state.device.status }] : []);
    if (sql.includes('SELECT status FROM devices')) return Promise.resolve(state.device ? [{ status: state.device.status }] : []);
    if (sql.includes('SELECT id, status FROM devices')) return Promise.resolve(state.device ? [{ id: state.device.id, status: state.device.status }] : []);
    if (sql.includes('SELECT name, fingerprint, authorized, status, store FROM devices')) return Promise.resolve(state.device ? [state.device] : []);
    if (sql.includes('SELECT name, fingerprint, authorized, status FROM devices')) return Promise.resolve(state.device ? [state.device] : []);
    if (sql.includes('SELECT id, name, store_name, config FROM rooms')) return Promise.resolve(state.room ? [Object.assign({ store_name: 'S' }, state.room)] : []);
    if (sql.includes('SELECT id, store_name FROM rooms')) return Promise.resolve(state.room ? [Object.assign({ store_name: 'S' }, state.room)] : []);
    if (sql.includes('SELECT id, name, config FROM rooms')) return Promise.resolve(state.room ? [Object.assign({ store_name: 'S' }, state.room)] : []);
    if (sql.includes('SELECT id FROM rooms')) return Promise.resolve(state.room ? [{ id: state.room.id }] : []);
    return Promise.resolve({ affectedRows: 1 });
  } };
  let handler;
  const deps = {
    app: { delete(p, fn) { handler = fn; }, post(p, fn) { handler = fn; } },
    withTransaction(work, done) { Promise.resolve().then(() => work(conn)).then(result => done(null, result), err => done(err)); },
    queryConnection: (c, sql, params) => c.query(sql, params),
    publishAuthRevoked: (id, reason) => published.push({ id, reason }),
    sendAuthResponse: (...args) => published.push({ auth: args }),
    logAction: (...args) => logs.push(args),
    notifyDeviceRoomConfig: (...args) => published.push({ notify: args }),
    normalizeStoreName: value => typeof value === 'string' && value.trim() ? { name: value.trim() } : { error: '店铺名称不能为空' },
    deviceIdCache: new Map(), deviceScreenAt: new Map(), deviceAuxAt: new Map(), deviceFramesAt: new Map(), revReconcileAt: new Map(),
    console: { log() {} }
  };
  new Function(...Object.keys(deps), between(server, start, end) + '\nreturn null;')(...Object.values(deps));
  return { handler, calls, published, logs };
}
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

(async function () {
  console.log('未注册设备服务端边界');
  eq('事务提交回调不返回 mysql2 Query', /result => \{\s*conn\.commit\(commitErr => \{\s*if \(commitErr\) commitErr\.commitUncertain = true;\s*finish\(commitErr, result\);\s*\}\);\s*\}/.test(server), true);
  eq('事务回滚回调不返回 mysql2 Query', /workErr => \{\s*conn\.rollback\(\(\) => finish\(workErr\)\);\s*\}/.test(server), true);
  {
    const calls = [];
    const db = { query(sql, args, cb) {
      calls.push({ sql, args });
      if (sql.includes('ORDER BY (status')) return cb(null, [{ id: 'blocked1', status: 'blocked' }]);
      cb(null, []);
    } };
    const api = new Function('db', 'escapeLike', between(server, 'function findDeviceByIdentity(', '/**\n * MQTT 消息分发处理器') + '\nreturn findDeviceByIdentity;')(db, x => x.replace(/_/g, '\\_'));
    let found;
    api('newid', 'blockedfp', (err, row) => { found = row; });
    eq('同指纹屏蔽行优先于新身份', found.id, 'blocked1');
    eq('精确命中时不走宽泛前缀查询', calls.length, 1);
    calls.length = 0;
    db.query = (sql, args, cb) => { calls.push({ sql, args }); cb(null, []); };
    api('abc_defgh', 'fp', () => {});
    eq('旧身份前缀查询转义下划线', calls[1].args[0], 'abc\\_defgh%');
  }
  {
    eq('心跳只更新命中的规范设备 ID', /UPDATE devices SET status = \?, status_data = \?, online_time = NOW\(\) WHERE id = \? AND status <> 'blocked'/.test(server), true);
    eq('新设备入库前再次排除已屏蔽指纹', /WHERE NOT EXISTS \(SELECT 1 FROM devices WHERE fingerprint = \? AND status = 'blocked'\)/.test(server), true);
    eq('服务端自己的吊销广播不会回环撤销授权', /data\.action === 'deauthorize' && data\.source !== 'server'/.test(server), true);
    eq('授权配置发送前复核设备仍已授权', /JOIN devices d ON d\.id = \?[\s\S]*?d\.authorized = 1 AND d\.status <> 'blocked'/.test(server), true);
  }
  {
    const state = { device: { id: 'd1', authorized: 1, status: 'online' } };
    const r = loadRoute("app.delete('/api/devices/:id'", '// 【S-05g】', state);
    const res = response();
    r.handler({ params: { id: 'd1' } }, res);
    await new Promise(setImmediate);
    eq('已授权设备不能删除', res.statusCode, 409);
    eq('拒绝删除时不发吊销广播', r.published.length, 0);
  }
  {
    const state = { device: { id: 'd1', authorized: 0, status: 'blocked' } };
    const r = loadRoute("app.delete('/api/devices/:id'", '// 【S-05g】', state);
    const res = response();
    r.handler({ params: { id: 'd1' } }, res);
    await new Promise(setImmediate);
    eq('屏蔽记录不能删除黑名单', res.statusCode, 409);
    eq('拒绝删除黑名单时不发广播', r.published.length, 0);
  }
  {
    const state = { device: { id: 'd1', authorized: 0, status: 'offline' } };
    const r = loadRoute("app.delete('/api/devices/:id'", '// 【S-05g】', state, { failSql: 'DELETE FROM device_logs' });
    const res = response();
    r.handler({ params: { id: 'd1' } }, res);
    await new Promise(setImmediate); await Promise.resolve();
    eq('级联删除失败返回 500', res.statusCode, 500);
    eq('级联删除失败不广播吊销', r.published.length, 0);
    eq('级联删除按版本、日志、设备顺序执行', r.calls.filter(x => x.sql.startsWith('DELETE')).map(x => x.sql.split(' ')[2]).join(','), 'device_versions,device_logs');
    eq('级联任一步失败即停止后续删除', r.calls.some(x => x.sql === 'DELETE FROM devices WHERE id = ?'), false);
  }
  {
    const state = { device: { id: 'd1', authorized: 0, status: 'offline' } };
    const r = loadRoute("app.post('/api/devices/:id/block'", '// 【S-05e】', state);
    const res = response();
    r.handler({ params: { id: 'd1' } }, res);
    await new Promise(setImmediate);
    eq('未授权设备可以屏蔽', res.body, { success: true });
    eq('屏蔽成功后广播吊销', r.published[0].reason, '设备已被屏蔽');
  }
  {
    const state = { device: { id: 'd1', authorized: 0, status: 'blocked' } };
    const r = loadRoute("app.post('/api/devices/:id/block'", '// 【S-05e】', state);
    const res = response();
    r.handler({ params: { id: 'd1' } }, res);
    await new Promise(setImmediate);
    eq('重复屏蔽幂等成功', res.body, { success: true });
    eq('重复屏蔽不重复广播', r.published.length, 0);
  }
  {
    const state = { device: { id: 'd1', authorized: 0, status: 'blocked' } };
    const r = loadRoute("app.post('/api/devices/:id/deauthorize'", '// 【S-05f】', state);
    const res = response();
    r.handler({ params: { id: 'd1' } }, res);
    await new Promise(setImmediate);
    eq('屏蔽设备不能通过解绑解除屏蔽', res.statusCode, 409);
    eq('拒绝解绑时不修改设备', r.calls.length, 1);
  }
  {
    const state = { device: { id: 'd1', authorized: 0, status: 'blocked' }, room: { id: 'r1' } };
    const r = loadRoute("app.post('/api/devices/:id/authorize'", '// ============================================================================\n// 📦 素材管理 API', state);
    const res = response();
    r.handler({ params: { id: 'd1' }, query: { store: 'S', room_id: 'r1' } }, res);
    await new Promise(setImmediate);
    eq('屏蔽设备不能重新授权', res.statusCode, 409);
    eq('拒绝授权时不发送授权广播', r.published.length, 0);
  }
  {
    const state = { device: { id: 'd1', authorized: 0, status: 'offline' }, room: { id: 'r1' } };
    const r = loadRoute("app.post('/api/devices/:id/authorize'", '// ============================================================================\n// 📦 素材管理 API', state);
    const res = response();
    r.handler({ params: { id: 'd1' }, query: { store: 'S', room_id: 'r1' } }, res);
    await new Promise(setImmediate); await Promise.resolve();
    eq('离线设备授权后保持离线', /status = IF\(status = 'online', 'online', 'offline'\)/.test(r.calls.find(x => x.sql.startsWith('UPDATE')).sql), true);
    eq('授权成功后发送真实设备 ID', r.published[0].auth[0], 'd1');
  }
  {
    const state = { device: { id: 'd1', authorized: 0, status: 'offline' }, room: null };
    const r = loadRoute("app.post('/api/devices/:id/authorize'", '// ============================================================================\n// 📦 素材管理 API', state);
    const res = response();
    r.handler({ params: { id: 'd1' }, query: { store: 'S', room_id: 'missing' } }, res);
    await new Promise(setImmediate);
    eq('授权不能绑定不存在的房间', res.statusCode, 400);
  }
  {
    const state = { device: { id: 'd1', authorized: 0, status: 'offline' }, room: { id: 'r1' } };
    const r = loadRoute("app.post('/api/devices/:id/bind-room'", '// 【S-05i】', state);
    const res = response();
    r.handler({ params: { id: 'd1' }, body: { room_id: 'r1' } }, res);
    await new Promise(setImmediate);
    eq('未授权设备不能单独绑房', res.statusCode, 409);
  }
  {
    const state = { device: { id: 'd1', authorized: 1, status: 'online' }, room: null };
    const r = loadRoute("app.post('/api/devices/:id/bind-room'", '// 【S-05i】', state);
    const res = response();
    r.handler({ params: { id: 'd1' }, body: { room_id: 'missing' } }, res);
    await new Promise(setImmediate);
    eq('绑房不能指向不存在的房间', res.statusCode, 400);
  }

  console.log('未注册设备前端边界');
  {
    const block = between(html, 'async function blockDevice(', '// 相对时间显示');
    eq('忽略和删除走统一鉴权封装', block.includes("apiPost('/api/devices/'") && block.includes("apiCall('/api/devices/'"), true);
    eq('未注册操作不再直接使用 fetch', /fetch\(/.test(block), false);
    eq('提交期间禁用按钮防重复操作', (block.match(/btn\.disabled = true/g) || []).length, 2);
    eq('轮询签名包含最后在线时间', /_unregSignature\(ds\)/.test(html) && /x\.online_time/.test(html), true);
    eq('最后在线时间经过转义', /esc\(timeAgo\(d\.online_time\)\)/.test(html), true);
    const pd = between(html, 'async function pd()', 'function _pruneMaterialSelection(');
    eq('设备轮询带请求序号和页面守卫', /s\._pdSeq/.test(pd) && /s\.p !== 'devices'/.test(pd), true);
    eq('设备轮询覆盖全部编辑态', ['_windowEditorActive', '_wpMode', '_psMode', '_cropMode', '_logoMode', '_padMode'].every(x => pd.includes(x)), true);
    eq('未授权设备不点亮房间在线点', /d\.authorized === 1 && d\.status === 'online' && d\.room_id/.test(html), true);
    eq('授权弹窗拒绝过期响应', /s\._authSeq/.test(html), true);
  }
  {
    const node = { innerHTML: '' };
    const requests = [deferred(), deferred()];
    let i = 0;
    const s = { p: 'unregistered', stores: ['S'], _unregSeq: 0 };
    const deps = {
      s, document: { getElementById: () => node },
      apiGet: () => requests[i++].promise,
      loadStores: async () => {}, asList: x => Array.isArray(x) ? x : [],
      esc: String, escA: String, escJsA: String, timeAgo: () => 'now'
    };
    const api = new Function(...Object.keys(deps), between(html, 'function _unregSignature(', '// 相对时间显示') + '\nreturn {lu:lu};')(...Object.values(deps));
    const first = api.lu();
    const second = api.lu();
    requests[1].resolve([{ id: 'new', status: 'online', first_seen: '', online_time: '', model: 'NEW' }]);
    await second;
    requests[0].resolve([{ id: 'old', status: 'offline', first_seen: '', online_time: '', model: 'OLD' }]);
    await first;
    eq('旧列表响应不能覆盖新结果', node.innerHTML.includes('NEW') && !node.innerHTML.includes('OLD'), true);
  }
  console.log('结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exitCode = fail ? 1 : 0;
})().catch(err => { console.error(err); process.exitCode = 1; });
