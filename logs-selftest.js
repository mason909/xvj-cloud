const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');
const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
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
function funcs(deps, block, result) {
  return new Function(...Object.keys(deps), block + '\nreturn ' + result + ';')(...Object.values(deps));
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function response() {
  return {
    statusCode: 200, body: null,
    status(v) { this.statusCode = v; return this; },
    json(v) { this.body = v; return this; }
  };
}
function captureRoutes(block, deps, names) {
  const routes = {};
  const env = Object.assign({ app: { get(p, ...handlers) { routes[p] = handlers; } } }, deps);
  funcs(env, block, 'null');
  names.forEach(name => { if (!routes[name]) throw new Error('route not registered: ' + name); });
  return routes;
}
function callRoute(handlers, req, res) {
  let i = 0;
  const next = err => { if (err) throw err; if (++i < handlers.length) handlers[i](req, res, next); };
  handlers[0](req, res, next);
}

function frontendEnv() {
  const values = {
    logDeviceFilter: '', logLevelFilter: '', logModuleFilter: '', logQuery: '', logFrom: '', logTo: '',
    opTargetFilter: 'all', opActionFilter: 'all', opLimit: '50', opSearch: '', opFrom: '', opTo: ''
  };
  const nodes = {};
  ['logList', 'logStats', 'logMoreWrap', 'logMoreBtn', 'logDeviceFilter', 'logModuleFilter', 'opList', 'opNote', 'opMoreWrap', 'opMoreBtn'].forEach(id => {
    nodes[id] = { value: values[id] || '', innerHTML: '', innerText: '', textContent: '', style: {}, scrollTop: 0, disabled: false, options: [] };
  });
  const doc = { getElementById: id => nodes[id] || (id.indexOf('opd') === 0 ? (nodes[id] = { style: { display: 'none' } }) : null), createElement: () => ({ style: {}, click() {}, remove() {} }), body: { appendChild() {} } };
  const s = { p: 'logs', deviceLogs: [], opLogs: [], _opOpen: {}, _logSeq: 0, _opLogSeq: 0, _logKey: '', _opLogKey: '', _opFacetsLoaded: true, deviceLogTotal: 0 };
  return { values, nodes, doc, s };
}

(async function () {
  console.log('服务端日志边界');
  {
    const block = between(server, 'function clampOffset(', '/**\n * 删单个文件');
    const helpers = funcs({}, block, '{clampOffset:clampOffset,logDateMs:logDateMs,escapeLike:escapeLike,DEVICE_LOG_MODULE_SQL:DEVICE_LOG_MODULE_SQL}');
    eq('offset 非法值归零', [helpers.clampOffset(-1), helpers.clampOffset('x'), helpers.clampOffset('20')], [0, 0, 20]);
    eq('offset 上限保护', helpers.clampOffset('99999999'), 1000000);
    eq('epoch 毫秒校验', [helpers.logDateMs(''), helpers.logDateMs('123'), helpers.logDateMs('bad'), helpers.logDateMs('-1')], [null, 123, null, null]);
    eq('LIKE 通配符转义', helpers.escapeLike('a%_\\b'), 'a\\%\\_\\\\b');
    eq('模块 SQL 只认标准级别开头', /LOWER\(SUBSTRING_INDEX\(message/.test(helpers.DEVICE_LOG_MODULE_SQL), true);
  }
  {
    const block = between(server, 'function logAction(', '// operation_logs 保留策略');
    const calls = [];
    const env = { db: { query(sql, args, cb) { calls.push({ sql, args }); cb(null); } }, clampStr: (v, n) => String(v).slice(0, n), console: { error() {} } };
    const api = funcs(env, block, '{logAction:logAction}');
    let callbackErr = null;
    api.logAction('x'.repeat(80), 'y'.repeat(80), { text: 'z'.repeat(70000) }, err => { callbackErr = err; });
    eq('日志写入回调收到结果', callbackErr, null);
    eq('action/target 按列宽截断', calls[0].args.slice(0, 2).map(x => x.length), [50, 50]);
    eq('超长 details 按字节截断', Buffer.byteLength(calls[0].args[2], 'utf8') <= 65535 && calls[0].args[2].endsWith('(截断)'), true);
    calls.length = 0;
    api.logAction('a', 'b', '中'.repeat(70000), () => {});
    eq('中文 details 不超过 TEXT 字节上限', Buffer.byteLength(calls[0].args[2], 'utf8') <= 65535 && !calls[0].args[2].includes('\ufffd'), true);
    env.db.query = (sql, args, cb) => cb(new Error('db down'));
    let failed = null;
    api.logAction('a', 'b', null, err => { failed = err.message; });
    eq('写入失败传给回调', failed, 'db down');
  }
  {
    const block = between(server, "app.get('/api/logs', requireAuth", '// 【S-10f】');
    eq('两个日志查询路由都带鉴权', (block.match(/app\.get\('\/api\/logs[^']*', requireAuth/g) || []).length, 2);
    const calls = [];
    const db = { query(sql, args, cb) {
      if (typeof args === 'function') { cb = args; args = []; }
      calls.push({ sql, args });
      if (sql.includes('COUNT(*) AS total FROM operation_logs')) return cb(null, [{ total: 9 }]);
      if (sql.includes('GROUP BY action, target')) return cb(null, [{ action: 'login', target: 'session', n: 2 }, { action: 'login', target: 'room', n: 1 }]);
      return cb(null, [{ id: 9, action: 'login', target: 'session', details: '{}', created_at: '2026-11-29 10:00:00' }]);
    } };
    const routes = captureRoutes(block, { requireAuth: (req, res, next) => next(), clampLimit: (v, d, m) => Math.min(Math.max(parseInt(v, 10) || d, 1), m), clampOffset: v => Math.max(parseInt(v, 10) || 0, 0), clampStr: (v, n) => String(v || '').slice(0, n), logDateMs: v => v == null || v === '' ? null : Number(v), escapeLike: v => String(v).replace(/[\\%_]/g, c => '\\' + c), db, console }, ['/api/logs', '/api/logs/facets']);
    const res = response();
    callRoute(routes['/api/logs'], { query: { limit: '2', offset: '4', target: 'session', action: 'login', q: '50%_', from: '1000', to: '2000' } }, res);
    eq('操作日志分页回包', res.body, { logs: [{ id: 9, action: 'login', target: 'session', details: '{}', created_at: '2026-11-29 10:00:00' }], total: 9, limit: 2, offset: 4, has_more: true });
    eq('操作日志筛选与时间进入 SQL', [calls[0].args, calls[0].sql.includes('created_at >=') && calls[0].sql.includes('created_at <=')], [['session', 'login', '%50\\%\\_%', 1, 2], true]);
    const facets = response();
    callRoute(routes['/api/logs/facets'], { query: {} }, facets);
    eq('筛选项去重排序', facets.body, { actions: ['login'], targets: ['room', 'session'] });
    const bad = response();
    callRoute(routes['/api/logs'], { query: { from: '2000', to: '1000' } }, bad);
    eq('倒置时间范围返回 400', bad.statusCode, 400);
  }
  {
    const block = between(server, "app.get('/api/device_logs', requireAuth", '// 【S-11a】');
    const helpers = funcs({}, between(server, 'function clampOffset(', '/**\n * 删单个文件'), '{clampOffset:clampOffset,logDateMs:logDateMs,escapeLike:escapeLike,DEVICE_LOG_MODULE_SQL:DEVICE_LOG_MODULE_SQL}');
    const calls = [];
    const db = { query(sql, args, cb) {
      if (typeof args === 'function') { cb = args; args = []; }
      calls.push({ sql, args });
      if (sql.includes('SUM(level')) return cb(null, [{ total: 12, errors: 2, warns: 3, infos: 6, debugs: 1 }]);
      if (sql.includes('SELECT id, device_id')) return cb(null, [{ id: 12, device_id: 'd1', log_time: '1', level: 'ERROR', message: 'ERROR MQTT send failed', created_at: '' }]);
      if (sql.includes('AS module')) return cb(null, [{ module: 'MQTT', n: 4 }]);
      if (sql.includes('SELECT device_id')) return cb(null, [{ device_id: 'd1' }]);
      throw new Error('unexpected SQL ' + sql);
    } };
    const routes = captureRoutes(block, Object.assign({ requireAuth: (req, res, next) => next(), clampLimit: (v, d, m) => Math.min(Math.max(parseInt(v, 10) || d, 1), m), clampStr: (v, n) => String(v || '').slice(0, n), db, console }, helpers), ['/api/device_logs']);
    const res = response();
    callRoute(routes['/api/device_logs'], { query: { device_id: 'd1', level: 'error', module: 'MQTT', q: '50%_', from: '1000', to: '2000', offset: '200' } }, res);
    eq('设备日志统计与分页回包', res.body, { logs: [{ id: 12, device_id: 'd1', log_time: '1', level: 'ERROR', message: 'ERROR MQTT send failed', created_at: '' }], total: 12, limit: 100, offset: 200, has_more: false, levels: { error: 2, warn: 3, info: 6, debug: 1 }, modules: [{ name: 'MQTT', count: 4 }], devices: ['d1'] });
    eq('设备日志筛选使用转义关键词', calls[1].args.slice(0, -2), ['d1', '%50\\%\\_%', 1, 2, 'ERROR', 'MQTT']);
    const bad = response();
    callRoute(routes['/api/device_logs'], { query: { from: 'bad' } }, bad);
    eq('设备日志非法时间返回 400', bad.statusCode, 400);
  }
  {
    const block = between(server, 'function ensureDbIndex(', '// operation_logs 保留策略');
    const calls = [];
    const db = { query(sql, args, cb) {
      if (typeof args === 'function') { cb = args; args = []; }
      calls.push({ sql, args });
      if (sql.includes('information_schema.statistics')) return cb(null, [{ n: calls.length === 1 ? 1 : 0 }]);
      cb(null);
    } };
    const api = funcs({ db }, block, '{ensureDbIndex:ensureDbIndex}');
    await api.ensureDbIndex('operation_logs', 'idx_action_created', 'action, created_at');
    eq('已有索引不重复创建', calls.length, 1);
    await api.ensureDbIndex('operation_logs', 'idx_target_created', 'target, created_at');
    eq('旧库缺失索引自动补齐', calls[2].sql, 'ALTER TABLE `operation_logs` ADD INDEX `idx_target_created` (target, created_at)');
    db.query = (sql, args, cb) => {
      if (typeof args === 'function') { cb = args; args = []; }
      cb(sql.includes('information_schema.statistics') ? null : Object.assign(new Error('duplicate'), { code: 'ER_DUP_KEYNAME' }), sql.includes('information_schema.statistics') ? [{ n: 0 }] : []);
    };
    let resolved = false;
    await api.ensureDbIndex('operation_logs', 'idx_created_at', 'created_at').then(() => { resolved = true; });
    eq('并发建索引冲突可幂等忽略', resolved, true);
  }
  {
    const block = between(server, "app.post('/api/log'", '// 全局错误日志中间件');
    eq('写日志接口显式鉴权', block.includes("app.post('/api/log', requireAuth"), true);
    let writeCb;
    let handler;
    funcs({ app: { post(p, ...handlers) { handler = handlers[handlers.length - 1]; } }, requireAuth: (req, res, next) => next(), logAction(action, type, detail, cb) { writeCb = cb; } }, block, 'null');
    const res = response();
    handler({ body: { action: 'login', type: 'session' } }, res);
    eq('写入未完成前不返回成功', res.body, null);
    writeCb(null);
    eq('写入完成后返回成功', res.body, { success: true });
    const missing = response();
    handler({ body: { action: 'login' } }, missing);
    eq('缺少写入参数返回 400', missing.statusCode, 400);
    const blank = response();
    handler({ body: { action: '   ', type: 'session' } }, blank);
    eq('空白写入参数返回 400', blank.statusCode, 400);
    const failed = response();
    handler({ body: { action: 'login', type: 'session' } }, failed);
    writeCb(new Error('down'));
    eq('写入失败返回 500', failed.statusCode, 500);
  }

  console.log('前端日志边界');
  {
    const block = between(html, 'function _logValue(', 'async function loadDeviceLogs(');
    const api = funcs({ _opDate: t => new Date(String(t).replace(' ', 'T')) }, block, '{_logDateMs:_logDateMs,_logRange:_logRange,_parseDeviceMessage:_parseDeviceMessage,_mergeLogRows:_mergeLogRows}');
    const csv = funcs({}, between(html, 'function _csvCell(', 'function exportLogs('), '{_csvCell:_csvCell}');
    const opDetails = funcs({}, between(html, 'function _parseOpDetails(', 'function _csvCell('), '{_parseOpDetails:_parseOpDetails}');
    eq('JSON null 详情归一为原始文本', opDetails._parseOpDetails('null'), { _raw: 'null' });
    eq('JSON 数组详情归一为原始文本', opDetails._parseOpDetails('[]'), { _raw: '[]' });
    eq('JSON 字符串详情归一为原始文本', opDetails._parseOpDetails('"text"'), { _raw: 'text' });
    const d = new Date(api._logDateMs('2026-11-29', true));
    eq('日期范围结束日补到 23:59:59', [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()], [2026, 11, 29, 23, 59, 59, 999]);
    eq('非法日期不被自动归一化', isNaN(api._logDateMs('2026-02-30 10:00')), true);
    eq('非标准消息完整保留', api._parseDeviceMessage('MQTT Connected OK!'), { module: '', action: '', message: 'MQTT Connected OK!' });
    eq('标准消息拆出模块动作', api._parseDeviceMessage('ERROR MQTT send failed'), { module: 'MQTT', action: 'send', message: 'failed' });
    eq('合并刷新按 id 去重且新记录在前', api._mergeLogRows([{ id: 5 }, { id: 4 }], [{ id: 6 }, { id: 5 }], true).map(x => x.id), [6, 5, 4]);
    eq('CSV 引号转义', csv._csvCell('a,"b"'), '"a,""b"""');
    eq('CSV 公式注入防护', csv._csvCell('=1+1'), '"\'=1+1"');
    eq('CSV 制表符公式注入防护', csv._csvCell('\t=1+1'), '"\'\t=1+1"');
  }
  {
    const env = frontendEnv();
    const pending = [];
    const block = between(html, 'async function loadDeviceLogs(', 'function toggleLogAutoRefresh()');
    const helpers = funcs({ s: env.s, document: env.doc, esc: String, escA: String, _opDate: t => new Date(String(t).replace(' ', 'T')) }, between(html, 'function _logValue(', 'async function loadDeviceLogs('), '{_logValue:_logValue,_logRange:_logRange,_logRequestKey:_logRequestKey,_logUrl:_logUrl,_parseDeviceMessage:_parseDeviceMessage,_logTimestamp:_logTimestamp,_mergeLogRows:_mergeLogRows,_renderDeviceLogs:_renderDeviceLogs}');
    const deps = Object.assign({ s: env.s, document: env.doc, asList: x => Array.isArray(x) ? x : [], apiGet: url => { const d = deferred(); pending.push({ url, d }); return d.promise; }, console, esc: String, escA: String }, helpers);
    const api = funcs(deps, block, '{loadDeviceLogs:loadDeviceLogs}');
    const a = api.loadDeviceLogs();
    env.values.logQuery = 'new';
    const b = api.loadDeviceLogs();
    pending[1].d.resolve({ logs: [{ id: 2, device_id: 'd', level: 'info', message: 'INFO MQTT new ok' }], total: 1, levels: { info: 1 }, modules: [], devices: ['d'] });
    await b;
    pending[0].d.resolve({ logs: [{ id: 1, device_id: 'd', level: 'info', message: 'old' }], total: 1, levels: { info: 1 }, modules: [], devices: ['d'] });
    await a;
    eq('设备日志旧响应不能覆盖新筛选', env.s.deviceLogs.map(x => x.id), [2]);
    eq('设备日志渲染使用新结果', env.nodes.logList.innerHTML.includes('MQTT') && !env.nodes.logList.innerHTML.includes('>old<'), true);
    const bg = api.loadDeviceLogs(false, true);
    pending[2].d.resolve({ logs: [{ id: 3, device_id: 'd', level: 'info', message: 'INFO MQTT latest ok' }], total: 3, levels: { info: 3 }, modules: [], devices: ['d'] });
    await bg;
    eq('自动刷新保留已加载历史', env.s.deviceLogs.map(x => x.id), [3, 2]);
    const more = api.loadDeviceLogs(true);
    eq('加载更多从已加载条数开始', new URL(pending[3].url, 'http://x').searchParams.get('offset'), '2');
    pending[3].d.resolve({ logs: [{ id: 1, device_id: 'd', level: 'info', message: 'old' }], total: 3, levels: { info: 3 }, modules: [], devices: ['d'] });
    await more;
    eq('加载更多追加历史', env.s.deviceLogs.map(x => x.id), [3, 2, 1]);
  }
  {
    const env = frontendEnv();
    env.s.p = 'operations';
    const pending = [];
    const helpers = funcs({ s: env.s, document: env.doc, esc: String, escA: String }, between(html, 'function _logValue(', 'function _parseDeviceMessage('), '{_logValue:_logValue,_logRange:_logRange,_logRequestKey:_logRequestKey,_logUrl:_logUrl}');
    const block = between(html, 'async function loadOpLogs(', 'function toggleOpDetail(');
    const api = funcs(Object.assign({ s: env.s, document: env.doc, asList: x => Array.isArray(x) ? x : [], apiGet: url => { const d = deferred(); pending.push({ url, d }); return d.promise; }, console, esc: String, loadOpFacets() {}, _renderOpLogs() {}, _mergeLogRows: (a, b) => b.concat(a) }, helpers), block, '{loadOpLogs:loadOpLogs}');
    const a = api.loadOpLogs();
    env.values.opSearch = 'new';
    const b = api.loadOpLogs();
    pending[1].d.resolve({ logs: [{ id: 2, action: 'login', target: 'session', details: '{}' }], total: 1 });
    await b;
    pending[0].d.resolve({ logs: [{ id: 1, action: 'update', target: 'room', details: '{}' }], total: 1 });
    await a;
    eq('操作记录旧响应不能覆盖新筛选', env.s.opLogs.map(x => x.id), [2]);
    env.s.p = 'materials';
    const c = api.loadOpLogs();
    pending[2].d.resolve({ logs: [{ id: 3, action: 'update', target: 'room', details: '{}' }], total: 1 });
    await c;
    eq('离开操作页后迟到响应不回写', env.s.opLogs.map(x => x.id), [2]);
  }
  {
    const env = frontendEnv();
    env.s.p = 'operations';
    env.s.opLogs = [{ id: 7, action: 'login', target: 'session', details: '{"source":"127.0.0.1"}', created_at: '2026-11-29 10:00:00' }];
    const block = between(html, 'function _parseOpDetails(', 'async function loadOpLogs(');
    const summary = funcs({}, between(html, 'function _opSummary(', 'function _parseOpDetails('), '{_opSummary:_opSummary}');
    eq('登录摘要显示来源', summary._opSummary({ source: '127.0.0.1' }), '来源 127.0.0.1');
    const api = funcs({ s: env.s, document: env.doc, asList: x => Array.isArray(x) ? x : [], esc: String, escA: String, _opDate: t => new Date(String(t).replace(' ', 'T')), _opTone: () => '', _opSummary: summary._opSummary, timeAgo: () => 'now' }, block, '{_renderOpLogs:_renderOpLogs}');
    api._renderOpLogs();
    eq('默认详情收起', env.nodes.opList.innerHTML.includes('id="opd7" style="display:none"'), true);
    const toggleBlock = between(html, 'function toggleOpDetail(', 'function toggleOpAutoRefresh()');
    const toggle = funcs({ s: env.s, document: env.doc }, toggleBlock, '{toggleOpDetail:toggleOpDetail}');
    toggle.toggleOpDetail({ getAttribute: () => '7' });
    eq('详情按日志 ID 记录展开', env.s._opOpen, { 7: true });
    env.s.opLogs.push({ id: 8, action: 'update', target: 'room', details: '{}', created_at: '2026-11-29 10:01:00' });
    api._renderOpLogs();
    eq('刷新后已展开详情保持展开', env.nodes.opList.innerHTML.includes('id="opd7" style="display:block"'), true);
    env.s.opLogs.push({ id: 9, action: 'update', target: 'room', details: 'null', created_at: '2026-11-29 10:02:00' });
    api._renderOpLogs();
    eq('JSON null 详情不导致整页崩溃', env.nodes.opList.innerHTML.includes('id="opd9"'), true);
  }
  {
    const block = between(html, 'async function logAction(action, type, detail)', '// 【F-08】');
    const ok = funcs({ fetch: async () => ({ ok: true, json: async () => ({ success: true }) }), console }, block, '{logAction:logAction}');
    eq('审计写入成功返回 true', await ok.logAction('a', 'b'), true);
    const bad = funcs({ fetch: async () => ({ ok: false, status: 500, json: async () => ({ error: 'down' }) }), console: { error() {} } }, block, '{logAction:logAction}');
    eq('审计写入失败返回 false', await bad.logAction('a', 'b'), false);
  }

  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
