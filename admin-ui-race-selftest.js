// 管理台前端竞态回归：只抠 public/index.html 的源码切片，不起服务、不连数据库。
// 跑法：node admin-ui-race-selftest.js
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + g + '\n      want ' + w); }
}
function between(start, end) {
  const a = src.indexOf(start), b = src.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error('missing block ' + start);
  return src.slice(a, b);
}
function make(deps, code, result) {
  return new Function(...Object.keys(deps), code + '\nreturn ' + result + ';')(...Object.values(deps));
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const clone = value => JSON.parse(JSON.stringify(value));

(async function () {
  console.log('撤销历史归属');
  {
    let autosaves = 0;
    const s = { rf: 'A', _curScene: 'A', _winCache: [{ id: 'a1' }], _selWin: { id: 'a1' }, rooms: [
      { id: 'A', config: JSON.stringify({ scenes: { A: { windows: [{ id: 'a1' }] } } }) },
      { id: 'B', config: JSON.stringify({ scenes: { A: { windows: [{ id: 'b1' }] } } }) }
    ] };
    const env = { s, _winCacheKey: () => s.rf + '|' + s._curScene,
      _setWinCache(wins) { s._winCache = wins; }, _loadRoomCfg: r => typeof r.config === 'string' ? JSON.parse(r.config) : r.config,
      renderWinEditorFull() {}, autoSyncWinConfig() { autosaves++; } };
    const api = make(env, between('var _winUndo =', 'function copyWin()'), '{undoWin:undoWin,redoWin:redoWin,_winRemember:_winRemember,_winClearHistory:_winClearHistory,key:function(){return _winUndoKey;}}');
    api._winRemember();
    s._winCache = [{ id: 'a2' }];
    api.undoWin();
    eq('同房间撤销恢复正常', s._winCache.map(w => w.id), ['a1']);
    api.redoWin();
    eq('同房间重做恢复正常', s._winCache.map(w => w.id), ['a2']);
    api._winRemember();
    s.rf = 'B'; s._winCache = [{ id: 'b1' }];
    const before = autosaves;
    api.undoWin();
    eq('旧房间历史不能写入新房间', s._winCache.map(w => w.id), ['b1']);
    eq('归属不符时撤销不触发保存', autosaves, before);
    eq('归属不符时清空历史', api.key(), '');
  }
  {
    const cleared = [];
    const env = { s: { _wpDraft: null, _psDraft: null, _logoDraft: null, _logoErr: '', _logoNote: '', _pad: null, _winBaseRev: 'rev' },
      _wpLearnReset() {}, _winClearHistory() { cleared.push('history'); }, _padStopPoll() {} };
    make(env, between('function _clearRoomDrafts()', 'async function sr(id)'), '_clearRoomDrafts();');
    eq('清空房间草稿同步清撤销历史', cleared, ['history']);
  }
  {
    const cleared = [];
    const env = { s: { rf: 'B', rooms: [{ id: 'A' }, { id: 'B' }] }, _winUndoKey: 'A|A', _winUndo: [1], _winRedo: [2], _winUndoAt: 3,
      confirm: () => true, apiCall: async () => ({}), alert() {}, _clearRoomDrafts() { cleared.push('current'); },
      _winClearHistory() { cleared.push('history'); }, lr: async () => {}, localStorage: { removeItem() {} } };
    const api = make(env, between('async function dr(e, id)', '// 同一房间的配置写入'), '{dr:dr}');
    await api.dr({ stopPropagation() {} }, 'A');
    eq('删除历史所属的非当前房间也清历史', cleared, ['history']);
    eq('删除非当前房间保留当前选中', env.s.rf, 'B');
  }

  console.log('三张表按房间共享串行写队列');
  {
    let cloud = { rev: 0, cfg: { scenes: { A: { windows: [], play_settings: {} }, B: { windows: [], play_settings: {} } } } };
    const gets = [], puts = [], firstPut = deferred();
    let holdFirst = true;
    const s = { rf: 'r1', rooms: [{ id: 'r1', config_rev: 'rev-0', config: JSON.stringify(cloud.cfg) }],
      _wpDraft: { roomId: 'r1', baseCodes: {} }, _psDraft: null, _logoDraft: null, _wpMode: false, _psMode: false, _logoMode: false,
      _wpErr: '', _psErr: '', _logoErr: '' };
    const env = { s, console, flushAutoSync: async () => {},
      apiGet: async url => {
        gets.push(url);
        return { id: 'r1', config_rev: 'rev-' + cloud.rev, config: JSON.stringify(cloud.cfg) };
      },
      apiCall: async (url, opts) => {
        const body = JSON.parse(opts.body);
        puts.push({ url, body, atGet: gets.length });
        eq('PUT 携带刚读到的 baseRev ' + puts.length, body.baseRev, 'rev-' + cloud.rev);
        if (holdFirst) { holdFirst = false; await firstPut.promise; }
        cloud.cfg = JSON.parse(body.config); cloud.rev++;
        return { success: true, config_rev: 'rev-' + cloud.rev };
      },
      _loadRoomCfg: room => JSON.parse(room.config), _wpDraftOf: () => s._wpDraft,
      _wpFlatOfDraft: () => ({ '01|panel': 'AA' }), _wpFlatOfCfg: cfg => Object.fromEntries((cfg.wallpanel_bindings || []).map(x => [x.folder + '|' + x.source, x.frame])),
      _wpMergeCodes: (base, mine, latest) => ({ flat: Object.assign({}, base, mine, latest), kept: 0 }),
      _wpFromFlat: flat => Object.entries(flat).map(([key, frame]) => { const [folder, source] = key.split('|'); return { folder, source, frame }; }),
      _wpCodeFields: rows => ({ wallpanel_bindings: rows }),
      _wpAdoptCodes() {}, renderWpEditor() {}, _wpPaintCodes() {},
      _psMergePair: (snap, tables) => ({ A: { '01': { logo: true } }, B: {}, kept: 0 }),
      _psTablesOf: cfg => ({ A: cfg.scenes.A.play_settings, B: cfg.scenes.B.play_settings }),
      _psAdoptMerged() {}, renderPsEditor() {}, _logoStatus() {} };
    const code = between('var _roomSaveQueues =', 'var _winSaveTail =')
      + between('function _applyRoomRev(', '// 编辑器浮层')
      + between('function _wpAutoSaveCodes(', '/**\n * 串口参数')
      + between('function _wpSaveSnap(', '/** 保存前自检')
      + between('function _psSaveSnap(', '/**\n * 保存这一页')
      + between('function _logoSaveSnap(', 'function _logoSize(');
    const api = make(env, code, '{_wpAutoSaveCodes:_wpAutoSaveCodes,_wpSaveSnap:_wpSaveSnap,_psSaveSnap:_psSaveSnap,_logoSaveSnap:_logoSaveSnap}');
    const jobs = [
      api._wpAutoSaveCodes('', true),
      api._wpSaveSnap({ roomId: 'r1', fields: { wallpanel_baud: 9600 }, want: {} }),
      api._psSaveSnap({ roomId: 'r1', A: { '01': { logo: true } }, B: {}, baseA: {}, baseB: {} }),
      api._logoSaveSnap({ roomId: 'r1', want: 'new', logo: { url: '/logo.png' } })
    ];
    await tick();
    eq('四类写入同时发起也只允许一个 GET→PUT 在飞', [gets.length, puts.length], [1, 1]);
    firstPut.resolve();
    await Promise.all(jobs);
    eq('四类写入全部串行落库', [puts.length, puts.map(x => Object.keys(JSON.parse(x.body.config)).sort().join(','))], [4, ['scenes,wallpanel_bindings', 'scenes,wallpanel_baud,wallpanel_bindings', 'scenes,wallpanel_baud,wallpanel_bindings', 'logo,scenes,wallpanel_baud,wallpanel_bindings']]);
    eq('后一笔在前一笔落库后才读取', puts.map(x => x.atGet), [1, 2, 3, 4]);
    eq('最终配置保留墙板码', cloud.cfg.wallpanel_bindings.some(x => x.frame === 'AA'), true);
    eq('最终配置保留串口参数', cloud.cfg.wallpanel_baud, 9600);
    eq('最终配置保留播放设置', cloud.cfg.scenes.A.play_settings['01'].logo, true);
    eq('最终配置保留 LOGO', cloud.cfg.logo.url, '/logo.png');
    eq('内存版本推进到最后一次保存', [s.rooms[0].config_rev, s._winBaseRev], ['rev-4', 'rev-4']);
  }

  console.log('调试开关跨房隔离');
  {
    const flush = deferred(), response = deferred();
    const s = { rf: 'A', rooms: [{ id: 'A', config: '{"debug":false}' }, { id: 'B', config: '{"debug":false}' }] };
    const paints = [], requests = [];
    const cb = { checked: true };
    const env = { s, document: { getElementById: () => cb }, _paintDebugToggle: on => paints.push(on),
      flushAutoSync: () => flush.promise, fetch: url => { requests.push(url); return response.promise; },
      _loadRoomCfg: room => JSON.parse(room.config), apiCall: async (url, opts) => { requests.push(url); return { config_rev: 'rev-A' }; },
      _applyRoomRev(rid, rev) { s.rooms.find(r => r.id === rid).config_rev = rev; }, _roomDebugOn() { return false; }, alert() {} };
    const api = make(env, between('async function toggleRoomDebug()', '// 操作日志'), '{toggleRoomDebug:toggleRoomDebug}');
    const work = api.toggleRoomDebug();
    s.rf = 'B'; paints.length = 0;
    flush.resolve();
    await work;
    eq('flush 后切房不再发 A 房请求', requests, []);
    eq('切房后不重画调试 DOM', paints, []);
    const response2 = deferred(), requests2 = [];
    const env2 = { s: { rf: 'A', rooms: [{ id: 'A', config: '{"debug":false}' }, { id: 'B', config: '{"debug":false}' }] },
      document: { getElementById: () => cb }, _paintDebugToggle: on => paints.push(on), flushAutoSync: async () => {},
      fetch: url => { requests2.push(url); return response2.promise; }, _loadRoomCfg: room => JSON.parse(room.config),
      apiCall: async (url, opts) => { requests2.push(url); return { config_rev: 'rev-A2' }; },
      _applyRoomRev() {}, _roomDebugOn() { return false; }, alert() {} };
    const api2 = make(env2, between('async function toggleRoomDebug()', '// 操作日志'), '{toggleRoomDebug:toggleRoomDebug}');
    const work2 = api2.toggleRoomDebug();
    await tick();
    env2.s.rf = 'B'; paints.length = 0;
    response2.resolve({ ok: true, json: async () => ({ id: 'A', config: '{"debug":false}' }) });
    await work2;
    eq('GET 在飞时切房 PUT 仍归属 A 房', requests2, ['/api/rooms/A', '/api/rooms/A']);
    eq('A 房回包更新 A 房缓存', JSON.parse(env2.s.rooms[0].config).debug, true);
    eq('A 房回包不写 B 房缓存', JSON.parse(env2.s.rooms[1].config).debug, false);
    eq('A 房回包不重画 B 房 DOM', paints, []);
  }

  console.log('副屏与截图弹层代次');
  {
    let timerId = 0;
    const timers = new Map();
    const modal = { html: '', show: false };
    const s = { ds: [], rf: '' };
    const env = { s, _modalAutoTimer: null, _modalSeq: 0, _deviceModalOp: 0, _auxTimer: null, _shotTimer: null,
      document: { getElementById: id => id === 'm' ? { classList: { add() { modal.show = true; }, remove() { modal.show = false; }, contains: () => modal.show } }
        : id === 'mc' ? { set innerHTML(v) { modal.html = v; }, get innerHTML() { return modal.html; } } : null },
      stopPreview() {}, setMc(html) { modal.html = html; }, esc: String, asList: x => x || [], rmDevice() {}, alert() {},
      setTimeout(fn) { const id = ++timerId; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); } };
    const code = between('function setMc(', '// 判定预览介质')
      + between('var _auxTimer =', '// 【F-04e】')
      + between('var _shotTimer =', 'async function pushUpdate(');
    const getAux = deferred();
    let shotGets = 0;
    const commandPosts = [];
    env.apiPost = async url => { commandPosts.push(url); return {}; };
    let getImpl = async url => url === '/api/devices' ? getAux.promise : (++shotGets, Promise.resolve({ available: false }));
    env.apiGet = (...args) => getImpl(...args);
    env.autoCloseModal = () => {};
    const api = make(env, code, '{deviceSecondaryDisplay:deviceSecondaryDisplay,deviceScreenshot:deviceScreenshot,closeModal:closeModal,openModal:openModal,timers:function(){return timers.size;}}');
    await api.deviceSecondaryDisplay('d1', true, true);
    eq('副屏等待弹层只启动一个轮询', [modal.show, timers.size], [true, 1]);
    const [auxId, auxTick] = timers.entries().next().value;
    timers.delete(auxId);
    const oldAux = auxTick();
    api.closeModal();
    eq('关闭弹层停止副屏轮询', timers.size, 0);
    await api.deviceScreenshot('d1', true);
    eq('关闭再打开只启动一个截图轮询', timers.size, 1);
    const shotHtml = modal.html;
    getAux.resolve([{ id: 'd1', secondary_display: true }]);
    await oldAux;
    eq('迟到副屏响应不能接管新截图弹层', modal.html, shotHtml);
    eq('迟到副屏响应不新增定时器', timers.size, 1);
    const [shotId, shotTick] = timers.entries().next().value;
    timers.delete(shotId);
    const oldShot = shotTick();
    await oldShot;
    eq('截图轮询未拿到新图时续轮询', timers.size, 1);
    api.closeModal();
    eq('关闭截图弹层停止轮询', timers.size, 0);

    const staleRead = deferred();
    let staleReads = 0;
    getImpl = () => ++staleReads === 1 ? staleRead.promise : Promise.resolve({ available: false });
    const postsBefore = commandPosts.length;
    const stale = api.deviceScreenshot('old', true);
    await tick();
    api.closeModal();
    await api.deviceScreenshot('new', true);
    await tick();
    staleRead.resolve({ available: true, ts: 1 });
    await stale;
    eq('迟到截图的前置 GET 不继续发命令', commandPosts.slice(postsBefore), ['/api/devices/new/command']);
  }

  console.log('停止试播跨房与代次隔离');
  {
    const pending = deferred();
    const s = { rf: 'A', _preview: { roomId: 'A', scene: 'A', folder: '01', material_id: 'm1' } };
    const calls = [];
    const env = { s, _pvCallId: 0, _pvStopId: 0, _pvHere() { return s._preview && s._preview.roomId === s.rf ? s._preview : null; },
      apiPost(url, body) { calls.push({ url, body }); return pending.promise; }, refreshPvBar() {}, refreshPvCards() {} };
    const api = make(env, between('async function pvMat(', '// 【F-11】'), '{stopPv:stopPv}');
    const work = api.stopPv();
    s.rf = 'B'; s._preview = { roomId: 'B', scene: 'B', folder: '02', material_id: 'm2' };
    pending.resolve({ success: true });
    await work;
    eq('A 房停止回包不清除 B 房试播', s._preview.material_id, 'm2');
    eq('停止请求使用点击时房间', calls[0].url, '/api/rooms/A/preview/stop');

    const attempts = [deferred(), deferred()];
    let n = 0;
    env.apiPost = (url, body) => { calls.push({ url, body }); return attempts[n++].promise; };
    const api2 = make(env, between('async function pvMat(', '// 【F-11】'), '{stopPv:stopPv}');
    s.rf = 'A'; s._preview = { roomId: 'A', scene: 'A', folder: '01', material_id: 'm1' };
    const failing = api2.stopPv();
    attempts[0].reject(new Error('target gone'));
    await tick();
    eq('定向停止失败后向原房间发兜底停止', calls[calls.length - 1].body, {});
    s.rf = 'B'; s._preview = { roomId: 'B', material_id: 'm2' };
    attempts[1].reject(new Error('late failure'));
    await failing;
    eq('迟到兜底失败也不覆盖新房试播', s._preview.material_id, 'm2');

    const sameRoom = deferred();
    env.apiPost = () => sameRoom.promise;
    const api3 = make(env, between('async function pvMat(', '// 【F-11】'), '{stopPv:stopPv}');
    s.rf = 'A'; s._preview = { roomId: 'A', material_id: 'old' };
    const oldStop = api3.stopPv();
    s._preview = { roomId: 'A', material_id: 'new' };
    sameRoom.resolve({ success: true });
    await oldStop;
    eq('同房新试播也不被旧停止回包清掉', s._preview.material_id, 'new');
  }

  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
