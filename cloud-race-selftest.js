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
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function funcs(deps, block, result) {
  return new Function(...Object.keys(deps), block + '\nreturn ' + result + ';')(...Object.values(deps));
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

(async function () {
  console.log('前端跨请求竞态');
  {
    const pending = new Map();
    const s = { df: 'A', rooms: [], rf: '' };
    const env = { s, asList: x => Array.isArray(x) ? x : [], apiGet: url => {
      const d = deferred(); pending.set(url.split('store=')[1], d); return d.promise;
    }, rd() { env.rendered = (env.rendered || 0) + 1; }, localStorage: { setItem() {} }, console };
    const api = funcs(env, between(html, 'var _lrSeq = 0;', '// 【F-06b】'), '{lr: lr}');
    const a = api.lr();
    s.df = 'B';
    const b = api.lr();
    pending.get('B').resolve([{ id: 'new' }]);
    await b;
    pending.get('A').resolve([{ id: 'old' }]);
    await a;
    eq('旧店响应不能覆盖新房列表', s.rooms.map(x => x.id), ['new']);
    eq('旧店响应不再渲染', env.rendered, 1);
  }
  {
    const s = { df: 'A', rooms: [{ id: 'old' }], rf: 'old', _roomOnline: { old: true } };
    let fetched = '';
    const env = { s, localStorage: { setItem() {} }, rd() {}, lr() { fetched = s.df; },
      _resetWinEditorState: async () => {}, _clearRoomDrafts() {} };
    const api = funcs(env, between(html, 'async function sd(store)', 'function as()'), '{sd: sd}');
    await api.sd('B');
    eq('切店立即清空房间与选中项', [s.rooms, s.rf, s._roomOnline], [[], '', {}]);
    eq('切店后只加载新店', fetched, 'B');
  }
  {
    const s = { df: 'A', rooms: [{ id: 'a1', name: 'A房' }], rf: 'a1', f: '02', _curScene: 'B', pm: [], ms: [{ id: 'm1', filename: '片.mp4' }] };
    const logs = [], modals = [];
    const request = deferred();
    let callUrl = '';
    const env = { s, fetch(url) { callUrl = url; return request.promise; }, confirm: () => true, setMc: x => modals.push(x), esc: String,
      autoCloseModal() {}, lr() {}, logAction(...args) { logs.push(args); } };
    const api = funcs(env, between(html, 'async function rmRoomMat(e, mid)', '// 【F-08d】'), '{rmRoomMat: rmRoomMat}');
    const work = api.rmRoomMat({ stopPropagation() {} }, 'm1');
    s.rf = 'b1'; s.f = '03'; s._curScene = 'A'; s.rooms = [{ id: 'b1', name: 'B房' }];
    request.resolve({ json: async () => ({ success: false, error: '冲突' }) });
    await work;
    eq('删除失败不记录成功审计', logs.length, 0);
    eq('删除提示显示冲突原因', modals[0].includes('冲突'), true);
    eq('删除请求使用点击时上下文', callUrl, '/api/rooms/a1/materials/m1?folder=02&scene=B');
  }
  {
    const s = { df: 'A', rooms: [{ id: 'a1', name: 'A房' }], rf: 'a1', f: '02', _curScene: 'B', pm: [], ms: [{ id: 'm1', filename: '片.mp4' }] };
    const logs = [], request = deferred();
    const env = { s, fetch: () => request.promise, confirm: () => true, setMc() {}, esc: String, autoCloseModal() {}, lr() {}, logAction(...args) { logs.push(args); } };
    const api = funcs(env, between(html, 'async function rmRoomMat(e, mid)', '// 【F-08d】'), '{rmRoomMat: rmRoomMat}');
    const work = api.rmRoomMat({ stopPropagation() {} }, 'm1');
    s.rf = 'b1'; s.f = '03'; s._curScene = 'A'; s.rooms = [{ id: 'b1', name: 'B房' }];
    request.resolve({ json: async () => ({ success: true, sent: 1 }) });
    await work;
    eq('切房后成功审计仍归属原房', logs[0][2].room_id, 'a1');
    eq('切房后审计保留原幕与原目录', [logs[0][2].scene, logs[0][2].folder, logs[0][2].material_name], ['B', '02', '片.mp4']);
  }
  {
    const select = { value: 'A' }, div = { innerHTML: '' }, modal = { classList: { contains: () => true } };
    const pending = new Map();
    const env = { document: { getElementById: id => id === 'pushStore' ? select : id === 'pushRoomsDiv' ? div : modal },
      apiGet: url => { const d = deferred(); pending.set(url.split('store=')[1], d); return d.promise; },
      esc: String, escA: String, console };
    const api = funcs(env, between(html, 'var _pushRoomsSeq = 0;', 'var _pushRooms = [];'), '{loadPushRooms: loadPushRooms}');
    const a = api.loadPushRooms();
    select.value = 'B';
    const b = api.loadPushRooms();
    pending.get('B').resolve([{ id: 'b1', name: 'B房' }]);
    await b;
    pending.get('A').resolve([{ id: 'a1', name: 'A房' }]);
    await a;
    eq('推送弹窗旧店响应不能覆盖新房', div.innerHTML.includes('B房') && !div.innerHTML.includes('A房'), true);
    modal.classList.contains = () => false;
    const c = api.loadPushRooms();
    pending.get('B').resolve([{ id: 'b2', name: '关闭后' }]);
    await c;
    eq('弹窗关闭后不渲染迟到响应', div.innerHTML.includes('关闭后'), false);
  }
  {
    const s = { p: 'devices', _roomOnline: { old: true } };
    const deferredDevices = deferred();
    let applied = 0;
    const env = { s, apiGet: () => deferredDevices.promise, asList: x => x, console, applyRoomDots() { applied++; } };
    const api = funcs(env, between(html, 'async function refreshRoomDots()', 'function applyRoomDots()'), '{refreshRoomDots: refreshRoomDots}');
    const work = api.refreshRoomDots();
    s.p = 'materials';
    deferredDevices.resolve([{ status: 'online', room_id: 'r1' }]);
    await work;
    eq('离开设备页后在线状态不回写', [applied, s._roomOnline], [0, { old: true }]);
  }
  {
    const cleared = [], nodes = {};
    const s = { p: 'devices', devicePollInterval: 1, unregPollInterval: 2 };
    const env = { s, _PAGES: ['devices', 'materials'], _PAGE_MAP: { devices: { el: 'devices', title: '设备' }, materials: { el: 'materials', title: '素材' } },
      flushAutoSync() {}, _syncWindowOverlays() {}, localStorage: { setItem() {} }, clearInterval: id => cleared.push(id),
      document: { querySelectorAll: () => [], getElementById: id => nodes[id] || (nodes[id] = { style: {} }) }, ub() {} };
    const block = between(html, 'function sp(p, force)', "    if (p === 'materials')");
    const api = funcs(env, block + '\n}', '{sp: sp}');
    s._roomDotTimer = 3;
    let padStopped = 0;
    env._padStopPoll = () => padStopped++;
    const api2 = funcs(env, block + '\n}', '{sp: sp}');
    api2.sp('materials');
    eq('离开设备页停止三类轮询', [cleared, s._roomDotTimer, padStopped], [[1, 2, 3], null, 1]);
  }
  {
    const gate = deferred();
    const s = { f: '01', loadingMaterials: false, _lmCallCounter: 0 };
    const nodes = { 'folder-info-name': { innerText: '' }, 'folder-info-note': { innerText: '' } };
    let renders = 0;
    const env = { s, apiGet: async url => url === '/api/materials' ? gate.promise : url === '/api/preset/materials' ? [] : url === '/api/rooms' ? [] : { '02': '新备注' },
      asList: x => x, asObj: x => x, _readPresetMaterials: async () => [], _pruneMaterialSelection() {}, rf() {}, rm() { renders++; },
      document: { getElementById: id => nodes[id] }, console };
    const api = funcs(env, between(html, 'async function lm() {', 'function rf()'), '{lm: lm}');
    const work = api.lm();
    s.f = '02';
    gate.resolve([{ id: 'm1', folder: '02' }]);
    await work;
    eq('加载中切文件夹按当前格显示', nodes['folder-info-name'].innerText, '02');
    eq('加载中切文件夹备注同步更新', nodes['folder-info-note'].innerText, '新备注 (1个)');
    eq('加载结束后清理加载态', s.loadingMaterials, false);
  }

  console.log('\n服务端并发边界');
  {
    let rows = [{ filename: 'Clip.mp4' }, { filename: 'clip (2).mp4' }], queryErr = null, sqlSeen = '';
    const env = { db: { query(sql, args, cb) { sqlSeen = sql; cb(queryErr, rows); } }, clampStr: (v, n) => v.slice(0, n) };
    const block = between(server, 'function uniqueFilename(', '// 流式计算 MD5');
    const api = funcs(env, block, '{uniqueMaterialFilename: uniqueMaterialFilename, uniquePresetFilename: uniquePresetFilename}');
    const material = await new Promise(resolve => api.uniqueMaterialFilename('01', 'clip.mp4', (...args) => resolve(args)));
    eq('素材同目录重名自动续号', material, [null, 'clip (3).mp4', true]);
    const preset = await new Promise(resolve => api.uniquePresetFilename('02', 'clip.mp4', (...args) => resolve(args)));
    eq('预设查重使用预设表', [sqlSeen.includes('preset_materials'), sqlSeen.includes('folder_id')], [true, true]);
    queryErr = new Error('select failed');
    const failed = await new Promise(resolve => api.uniqueMaterialFilename('01', 'x.mp4', (...args) => resolve(args)));
    eq('查重失败向上传递错误', failed[0].message, 'select failed');
  }
  {
    const events = [];
    const env = { _folderTails: new Map(), console };
    const api = funcs(env, between(server, 'function acquireFolderLock(', '// multer 实例'), '{acquireFolderLock: acquireFolderLock}');
    let releaseA;
    api.acquireFolderLock('01', release => { events.push('A-start'); releaseA = release; });
    api.acquireFolderLock('01', release => { events.push('A2-start'); release(); });
    api.acquireFolderLock('02', release => { events.push('B-start'); release(); });
    await tick();
    eq('同目录等待、不同目录并行', events, ['A-start', 'B-start']);
    releaseA(); releaseA();
    await tick();
    eq('同目录第二个任务随后执行且释放幂等', events, ['A-start', 'B-start', 'A2-start']);
    eq('队列完成后清理锁表', env._folderTails.size, 0);
  }
  {
    const callbacks = [];
    let repaired = 0;
    const env = { db: { query(sql, cb) { callbacks.push(cb); } }, ensureDbIndex: () => Promise.resolve(), repairPresetFilenames() { repaired++; }, dbReady: false, dbInitError: null, console };
    const api = funcs(env, between(server, 'function initDatabase()', '// ==================== 版本管理 API'), '{initDatabase: initDatabase}');
    api.initDatabase();
    eq('DDL 未完成前不启动文件名修复', repaired, 0);
    for (let round = 0; round < 20 && !repaired; round++) {
      const pending = callbacks.splice(0);
      pending.slice(1).forEach(cb => cb(null));
      pending.forEach(cb => cb(null));
      await tick();
    }
    eq('全部 DDL 与索引完成后启动修复', repaired, 1);
  }
  {
    let handler;
    const sent = [];
    const oldCfg = JSON.stringify({ scenes: { A: { folder_mappings: { '01': ['m1', 'm2'] }, windows: [] } } });
    const db = { query(sql, args, cb) {
      if (sql.includes('UNION SELECT')) return cb(null, [{ filename: 'a.mp4' }]);
      if (sql.startsWith('SELECT config')) return cb(null, [{ config: oldCfg }]);
      if (sql.startsWith('UPDATE rooms')) return cb(null, { affectedRows: 0 });
      throw new Error('unexpected SQL ' + sql);
    } };
    const env = { app: { delete(p, fn) { handler = fn; } }, db, isSafeFolderName: () => true, isSceneKey: () => true,
      parseRoomConfig: JSON.parse, normalizeMaterialIds: x => Array.isArray(x) ? x : [],
      prefixedFolderKey: (scene, folder) => folder.length === 3 && folder[0] === scene ? folder : scene + folder,
      roomConfigRev: () => 'rev1',
      publishToDeviceCommand: (...args) => sent.push(args), notifyRoomConfigChanged() { throw new Error('must not notify'); }, logAction() {}, console };
    funcs(env, between(server, "app.delete('/api/rooms/:roomId/materials/:materialId'", '// 【S-05b】'), 'null');
    let status = 200, body;
    const res = { status(v) { status = v; return this; }, json(v) { body = v; } };
    handler({ params: { roomId: 'r1', materialId: 'm1' }, query: { folder: '01', scene: 'A' } }, res);
    eq('CAS 冲突返回 409', status, 409);
    eq('CAS 冲突不下发设备删除命令', sent.length, 0);
    eq('CAS 冲突不伪装成功', body.success, undefined);
  }

  {
    let handler;
    const sent = [], notices = [];
    let stored = JSON.stringify({ scenes: { A: { folder_mappings: { 'A03': ['m1'], '01': ['m2'], 'bad/key': ['m3'] } }, B: { folder_mappings: { '03': ['m1'] } } } });
    const db = { query(sql, args, cb) {
      if (sql.includes('UNION SELECT')) return cb(null, [{ filename: 'a.mp4' }]);
      if (sql.startsWith('SELECT config')) return cb(null, [{ config: stored }]);
      if (sql.startsWith('UPDATE rooms')) { stored = args[0]; return cb(null, { affectedRows: 1 }); }
      if (sql.startsWith('SELECT id, fingerprint')) return cb(null, [{ id: 'd1' }, { id: 'd2' }]);
      throw new Error('unexpected SQL ' + sql);
    } };
    const env = { app: { delete(p, fn) { handler = fn; } }, db, isSafeFolderName: x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,10}$/.test(x), isSceneKey: () => true,
      parseRoomConfig: JSON.parse, normalizeMaterialIds: v => Array.isArray(v) ? v : typeof v === 'string' ? [v] : [],
      prefixedFolderKey: (scene, folder) => folder.length === 3 && folder[0] === scene ? folder : scene + folder,
      roomConfigRev: () => 'rev1', publishToDeviceCommand: (...args) => sent.push(args),
      notifyRoomConfigChanged(rid, oldCfg, newCfg, source, cb) { notices.push([rid, oldCfg, newCfg]); cb(1); }, logAction() {}, console };
    funcs(env, between(server, "app.delete('/api/rooms/:roomId/materials/:materialId'", '// 【S-05b】'), 'null');
    const call = materialId => new Promise(resolve => {
      const res = { status(v) { this.code = v; return this; }, json(body) { resolve({ status: this.code || 200, body }); } };
      handler({ params: { roomId: 'r1', materialId }, query: { folder: '09', scene: 'A' } }, res);
    });
    const removedRes = await call('m1');
    eq('房间移除按真实命中目录下发', sent.map(x => x[1].folder), ['A03', 'A03']);
    eq('已带幕前缀目录不重复叠加', sent.every(x => x[1].folder !== 'AA03'), true);
    eq('删除指令计数按实际下发条数', removedRes.body.sent, 2);
    eq('另一幕同 ID 映射保留', JSON.parse(stored).scenes.B.folder_mappings['03'], ['m1']);
    sent.length = 0;
    const absentRes = await call('gone');
    eq('未映射素材不发本地删除命令', [sent.length, absentRes.body.sent, absentRes.body.was_removed], [0, 0, false]);
    const unsafeRes = await call('m3');
    eq('非法历史目录清映射但不虚报删除指令', [sent.length, unsafeRes.body.sent, unsafeRes.body.was_removed], [0, 0, true]);
  }

  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
