const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + g + '\n      want ' + w); }
}
function slice(start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('未找到测试区块: ' + start);
  return src.slice(a, b);
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

(async function () {
  console.log('配置版本冲突');
  const callBlock = slice('async function apiCall(', '/** POST 一发空/给定 body');
  const callApi = new Function('fetch', callBlock + '\nreturn apiCall;')(async () => ({
    ok: false, status: 409, json: async () => ({ error: '配置已更新，请重试' })
  }));
  let callErr;
  try { await callApi('/api/rooms/r1', { method: 'PUT' }); } catch (e) { callErr = e; }
  eq('apiCall 保留 HTTP 409 状态', [callErr.message, callErr.status], ['配置已更新，请重试', 409]);

  const updateBlock = slice('async function _updateRoomConfig(', '// 把预设库映射进');
  function updateEnv() {
    const state = { gets: [], puts: [], attempts: 0 };
    const rooms = [
      { id: 'r1', config_rev: 'rev-1', config: JSON.stringify({ scenes: { A: { windows: ['old'] } } }) },
      { id: 'r1', config_rev: 'rev-2', config: JSON.stringify({ scenes: { A: { windows: ['fresh'] } } }) },
      { id: 'r1', config_rev: 'rev-3', config: JSON.stringify({ scenes: { A: { windows: ['newest'] } } }) }
    ];
    const apiGet = async url => { state.gets.push(url); return JSON.parse(JSON.stringify(rooms[Math.min(state.gets.length - 1, rooms.length - 1)])); };
    const apiCall = async (url, opts) => {
      state.puts.push({ url, body: JSON.parse(opts.body) });
      if (state.puts.length < state.attempts) throw Object.assign(new Error('conflict'), { status: 409 });
      return { success: true };
    };
    const _loadRoomCfg = room => JSON.parse(room.config);
    const fn = new Function('apiGet', 'apiCall', '_loadRoomCfg', updateBlock + '\nreturn _updateRoomConfig;')(apiGet, apiCall, _loadRoomCfg);
    return { state, fn, rooms };
  }
  const retry = updateEnv();
  retry.state.attempts = 2;
  const saved = await retry.fn('r 1', cfg => { cfg.scenes.A.folder_mappings = { '03': ['m1'] }; });
  eq('冲突后重新读取房间', retry.state.gets.length, 2);
  eq('第二次保存使用新版本基线', retry.state.puts[1].body.baseRev, 'rev-2');
  eq('重试保留云端刚写入的其它配置', saved.config.scenes.A.windows, ['fresh']);
  eq('重试重新施加本处映射', JSON.parse(retry.state.puts[1].body.config).scenes.A.folder_mappings['03'], ['m1']);
  eq('房间 ID 编码进请求路径', retry.state.gets[0], '/api/rooms/r%201');

  const repeated = updateEnv();
  repeated.state.attempts = 99;
  let repeatedErr;
  try { await repeated.fn('r1', () => {}); } catch (e) { repeatedErr = e; }
  eq('持续冲突最多尝试三次', [repeatedErr.status, repeated.state.gets.length], [409, 3]);

  const missing = updateEnv();
  missing.rooms[0] = { id: 'r1', config: JSON.stringify({}) };
  let missingErr;
  try { await missing.fn('r1', () => {}); } catch (e) { missingErr = e; }
  eq('缺少配置版本时拒绝盲写', missingErr.message, '房间配置版本缺失，请刷新后重试');

  console.log('选择清理与素材检索');
  const pruneBlock = slice('function _pruneMaterialSelection()', 'function ub(');
  const pruneState = { ms: [{ id: 'm1' }], selected: ['m1', 'gone'], p: 'materials' };
  new Function('s', 'ub', pruneBlock + '\n_pruneMaterialSelection();')(pruneState, () => {});
  eq('失效选择项被清除', pruneState.selected, ['m1']);

  console.log('预设列表响应顺序');
  const pmReadBlock = slice('async function _readPresetMaterials()', '// 【F-03b】');
  const pmState = { pm: [{ id: 'old' }] };
  const pmOld = deferred(), pmNew = deferred();
  const pmRequests = [pmOld, pmNew];
  const pmRead = new Function('s', 'apiGet', 'asList', pmReadBlock + '\nreturn _readPresetMaterials;')(
    pmState, () => pmRequests.shift().promise, x => Array.isArray(x) ? x : []
  );
  const oldRead = pmRead();
  const newRead = pmRead();
  pmNew.resolve([{ id: 'new' }]);
  await newRead;
  pmOld.resolve([{ id: 'stale' }]);
  eq('旧预设响应不回灌新列表', [await oldRead, pmState.pm], [null, [{ id: 'new' }]]);
  const pmFail = deferred(), pmFresh = deferred();
  const failState = { pm: [] };
  const failQueue = [pmFail, pmFresh];
  const guardedRead = new Function('s', 'apiGet', 'asList', pmReadBlock + '\nreturn _readPresetMaterials;')(
    failState, () => failQueue.shift().promise, x => Array.isArray(x) ? x : []
  );
  const staleFail = guardedRead();
  const freshRead = guardedRead();
  pmFresh.resolve([{ id: 'fresh' }]);
  await freshRead;
  pmFail.reject(new Error('old request failed'));
  eq('旧预设请求失败不打扰新页面', await staleFail, null);
  eq('进入素材页只走统一加载链', !src.includes("fetch('/api/preset/materials').then") && src.includes("s.rf = null;\n        lm();"), true);

  const renderBlock = slice('function setMaterialQuery(', '// 单击预览走事件委托');
  const grid = { innerHTML: '' }, count = { textContent: '' };
  const elements = { g: grid, materialResultCount: count };
  const state = {
    f: '01', selected: [], _materialQuery: '', _materialSort: 'newest', _materialFilter: 'all',
    ms: [
      { id: 'a', folder: '01', filename: 'alpha.mp4', url: '/a.mp4', type: 'video', resolution: '1920,1080', created_at: '2026-01-01' },
      { id: 'b', folder: '01', filename: 'beta.webm', url: '/b.webm', type: 'video', created_at: '2026-03-01' },
      { id: 'c', folder: '01', filename: 'gamma.mp4', url: '/c.mp4', type: 'video', created_at: '2026-02-01' },
      { id: 'd', folder: '02', filename: 'alpha-other.mp4', url: '/d.mp4', type: 'video', created_at: '2026-04-01' }
    ],
    pm: [{ url: '/b.webm' }]
  };
  const renderApi = new Function('s', 'document', 'esc', 'escA', 'escJsA', '_presetUrlSet', renderBlock + '\nreturn {setMaterialQuery, setMaterialSort, setMaterialFilter, rm, _resolutionBadge};')(
    state, { getElementById: id => elements[id] }, String, String, String, () => new Set((state.pm || []).map(p => p.url))
  );
  renderApi.rm();
  eq('默认最新上传排序', grid.innerHTML.indexOf('beta.webm') < grid.innerHTML.indexOf('gamma.mp4'), true);
  eq('分辨率角标格式化为宽×高', grid.innerHTML.includes('<span class="card-res">1920×1080</span>'), true);
  eq('无分辨率时不显示空角标', renderApi._resolutionBadge(''), '');
  eq('房间映射保留分辨率字段', src.includes('resolution: m.resolution'), true);
  eq('房间缩略图使用分辨率角标容器', src.includes("<div class=\"card-pv\">' + t + '</div>"), true);
  eq('分辨率角标定位在缩略图左下角', /\.card-res\{[^}]*left:6px;[^}]*bottom:6px;/.test(src), true);
  eq('删除与预设按钮盖在缩略图上', /\.card-del\{[^}]*z-index:6/.test(src) && /\.card-preset\{[^}]*z-index:6/.test(src), true);
  eq('结果计数只统计当前文件夹', count.textContent, '显示 3 / 3 个');
  renderApi.setMaterialQuery('ALPHA');
  eq('搜索忽略大小写', [grid.innerHTML.includes('alpha.mp4'), grid.innerHTML.includes('beta.webm'), count.textContent], [true, false, '显示 1 / 3 个']);
  renderApi.setMaterialQuery('');
  renderApi.setMaterialFilter('preset');
  eq('预设筛选只显示已复制素材', [grid.innerHTML.includes('beta.webm'), grid.innerHTML.includes('alpha.mp4'), count.textContent], [true, false, '显示 1 / 3 个']);
  renderApi.setMaterialFilter('unpreset');
  eq('未预设筛选与预设筛选互补', [grid.innerHTML.includes('beta.webm'), grid.innerHTML.includes('alpha.mp4'), count.textContent], [false, true, '显示 2 / 3 个']);
  renderApi.setMaterialFilter('all');
  renderApi.setMaterialSort('name-desc');
  eq('名称降序排序', grid.innerHTML.indexOf('gamma.mp4') < grid.innerHTML.indexOf('beta.webm'), true);
  renderApi.setMaterialQuery('not-found');
  eq('空筛选结果有明确提示', grid.innerHTML.includes('没有符合筛选条件的素材'), true);
  eq('搜索、排序、筛选控件已接入页面', ['id="materialSearch"', 'id="materialSort"', 'id="materialFilter"'].every(x => src.includes(x)), true);

  console.log('批量上传失败隔离');
  const uploadBlock = slice('function ul(files)', '// 【F-03c】');
  function uploadEnv(outcomes) {
    const env = { alerts: [], requests: [], lmCalls: 0 };
    const els = { up: { style: {} }, pf: { style: {} }, pt: { textContent: '' }, fi: { value: 'selected' } };
    class XHR {
      constructor() { this.upload = {}; this.status = 0; this.responseText = ''; }
      open(method, url) { this.method = method; this.url = url; env.requests.push({ method, url }); }
      send() {
        const result = outcomes.shift();
        if (result === 'network') { this.onerror(); return; }
        this.status = result;
        this.responseText = result === 200 ? '{"success":true}' : '{"error":"bad file"}';
        this.onload();
      }
    }
    class FormData { append() {} }
    env.s = { f: '03', _uploading: false };
    env.fn = new Function('s', 'document', 'XMLHttpRequest', 'FormData', 'lm', 'alert', 'console', uploadBlock + '\nreturn ul;')(
      env.s, { getElementById: id => els[id] }, XHR, FormData,
      () => { env.lmCalls++; }, message => env.alerts.push(message), { log() {} }
    );
    env.els = els;
    return env;
  }
  const upload = uploadEnv([500, 200, 'network']);
  upload.fn([{ name: 'bad.mp4' }, { name: 'good.mp4' }, { name: 'offline.mp4' }]);
  await tick();
  eq('单个失败不阻断后续文件', upload.requests.length, 3);
  eq('上传完成后解除任务锁', upload.s._uploading, false);
  eq('上传完成清空文件输入', upload.els.fi.value, '');
  eq('上传完成隐藏进度条', upload.els.up.style.display, 'none');
  eq('完成后刷新素材列表', upload.lmCalls, 1);
  eq('汇总报告真实成功失败数', upload.alerts[0].startsWith('上传完成：成功 1 个，失败 2 个'), true);
  eq('上传 URL 带当前文件夹', upload.requests[0].url, '/api/upload?folder=03');
  const busy = uploadEnv([200]);
  busy.s._uploading = true;
  busy.fn([{ name: 'x.mp4' }]);
  eq('上传锁定时重复触发零请求', busy.requests.length, 0);

  console.log('预设复制与删除忙态');
  const cpBlock = slice('async function cp2p(', '// ==================== 设备管理');
  const cpGate = deferred();
  const cpState = { f: '01', p: 'materials', ms: [{ id: 'm1', filename: 'a.mp4', url: '/uploads/01/a.mp4' }], pm: [] };
  let cpPosts = 0;
  const cpAlerts = [];
  const cpApi = new Function('s', 'apiPost', 'alert', 'rm', 'lp', 'lm', 'logAction', cpBlock + '\nreturn cp2p;')(
    cpState, () => { cpPosts++; return cpGate.promise; }, msg => cpAlerts.push(msg), () => {}, () => {}, () => {}, () => {}
  );
  const cpWork = cpApi('m1');
  await cpApi('m1');
  eq('复制预设连点只发一次请求', cpPosts, 1);
  eq('复制期间显示单项忙态', cpState._cp2pBusy.m1, true);
  cpGate.resolve({ existed: true, id: 'pm_1' });
  await cpWork;
  eq('复制完成解除忙态', cpState._cp2pBusy.m1, undefined);
  eq('服务端幂等结果有明确提示', cpAlerts[0].includes('未重复添加'), true);

  const dpmBlock = slice('async function dpm(', '// 【F-04】 未注册设备');
  const usageGate = deferred(), deleteGate = deferred();
  const dpmState = { pm: [{ id: 'pm_1', filename: 'a.mp4', folder_id: '01' }] };
  let dpmGets = 0, dpmConfirm = null, dpmRenders = 0;
  const dpmApi = new Function('s', 'apiGet', 'apiCall', 'asObj', 'asList', 'esc', 'fmtBytes', 'confirmModal', 'prm', 'alert', 'lp', 'lm', 'lr', dpmBlock + '\nreturn dpm;')(
    dpmState, () => { dpmGets++; return usageGate.promise; }, () => deleteGate.promise,
    x => x || {}, x => Array.isArray(x) ? x : [], String, String,
    (title, html, text, cb) => { dpmConfirm = cb; }, () => { dpmRenders++; }, () => {}, () => {}, () => {}, () => {}
  );
  const dpmWork = dpmApi({ stopPropagation() {} }, 'pm_1');
  await dpmApi({ stopPropagation() {} }, 'pm_1');
  eq('预设删除查询连点只发一次', dpmGets, 1);
  eq('影响面查询期间禁用删除', dpmState._dpmBusy.pm_1, true);
  usageGate.resolve({ preset: dpmState.pm[0], bytes: 1, rooms: [], src_materials: [{ id: 'm1', filename: 'a.mp4' }] });
  await dpmWork;
  eq('取消确认不会留下忙态', dpmState._dpmBusy.pm_1, undefined);
  const dpmDeleteWork = dpmConfirm();
  eq('真正删除期间再次禁用', dpmState._dpmBusy.pm_1, true);
  deleteGate.resolve({ success: true });
  await dpmDeleteWork;
  eq('预设删除完成解除忙态', dpmState._dpmBusy.pm_1, undefined);
  eq('预设删除成功先从列表摘除', dpmState.pm.length, 0);
  eq('删除按钮忙态只有一个 title', /class="card-del"[^>]*title="删除中…"[^>]*>/.test(src) && !/class="card-del"[^>]*title="删除预设[^>]*title="删除中/.test(src), true);

  console.log('预设映射上下文与历史字符串');
  const idsBlock = slice('function _materialIds(', '// 把预设库映射进');
  const mapBlock = slice('function _paintMapPresetBusy(', '// 文件夹级「复制到房间」');
  const mapIdsApi = new Function(idsBlock + '\nreturn _materialIds;')();
  const mapGate = deferred();
  const mapState = { rf: 'r1', f: '01', _curScene: 'A', rooms: [{ id: 'r1', name: '201' }] };
  let mapGets = 0, mapUpdates = 0, mapAlert = '', mapLog = null;
  const mapButtons = { mapPresetFolderBtn: {}, mapPresetAllBtn: {} };
  const mapApi = new Function('s', 'apiGet', '_updateRoomConfig', 'asList', '_materialIds', 'alert', 'confirm', 'flushAutoSync', 'document', 'lr', 'logAction', 'updateRoomDebugToggle', mapBlock + '\nreturn mapPreset;')(
    mapState, url => { mapGets++; return url === '/api/preset/materials' ? mapGate.promise : Promise.resolve([]); },
    async (rid, mutate) => { mapUpdates++; mutate({ scenes: { A: { folder_mappings: { '01': 'm_old' } }, B: { folder_mappings: {} } } }); return { room: { name: '201' } }; },
    x => Array.isArray(x) ? x : [], mapIdsApi, msg => { mapAlert = msg; }, () => true, async () => {},
    { getElementById: id => mapButtons[id] }, () => {}, data => { mapLog = data; }, () => {}
  );
  const mapWork = mapApi();
  await mapApi();
  eq('预设映射连点只读一次列表', mapGets, 1);
  eq('映射期间两个入口均禁用', [mapButtons.mapPresetFolderBtn.disabled, mapButtons.mapPresetAllBtn.disabled], [true, true]);
  mapState.rf = 'r2'; mapState._curScene = 'B'; mapState.f = '02';
  mapGate.resolve([{ id: 'pm_new', folder_id: '01', url: '/uploads/01/a.mp4' }]);
  await mapWork;
  eq('切房切幕后取消旧映射', [mapUpdates, mapAlert.includes('已取消')], [0, true]);
  eq('取消映射后解除忙态', [mapState._mapPresetBusy, mapButtons.mapPresetFolderBtn.disabled], [false, false]);

  const scalarCfg = { scenes: { A: { folder_mappings: { '01': 'm_old' } }, B: { folder_mappings: {} } } };
  let scalarAlert = '';
  const scalarApi = new Function('s', 'apiGet', '_updateRoomConfig', 'asList', '_materialIds', 'alert', 'confirm', 'flushAutoSync', 'document', 'lr', 'logAction', 'updateRoomDebugToggle', mapBlock + '\nreturn mapPreset;')(
    { rf: 'r1', f: '01', _curScene: 'A' },
    async url => url === '/api/preset/materials'
      ? [{ id: 'pm_same', folder_id: '01', url: '/same.mp4' }, { id: 'pm_new', folder_id: '01', url: '/new.mp4' }]
      : [{ id: 'm_old', url: '/same.mp4' }],
    async (rid, mutate) => { mutate(scalarCfg); return { room: { name: '201' } }; },
    x => Array.isArray(x) ? x : [], mapIdsApi, msg => { if (/失败|取消/.test(msg)) scalarAlert = msg; }, () => true, async () => {},
    { getElementById: () => null }, () => {}, () => {}, () => {}
  );
  await scalarApi();
  eq('历史字符串映射归一后保留', scalarCfg.scenes.A.folder_mappings['01'], ['m_old', 'pm_new']);
  eq('同文件预设按 URL 去重', scalarCfg.scenes.A.folder_mappings['01'].includes('pm_same'), false);
  eq('字符串映射写入无异常提示', scalarAlert, '');

  console.log('推送快照与字符串映射');
  const pushBlock = slice('function _paintPushBusy(', 'document.onkeydown');
  const pushGate = deferred();
  const pushState = { df: '', pushMs: [{ id: 'm_new', folder: '02', url: '/new.mp4' }, { id: 'm_add', folder: '03', url: '/add.mp4' }], ms: [{ id: 'm_old', url: '/new.mp4' }], pm: [] };
  const pushCfg = { scenes: { A: { folder_mappings: { '02': 'm_old' } }, B: { folder_mappings: {} } } };
  let pushFlushes = 0, pushClosed = 0, pushLog = null;
  const pushChecks = [{ value: 'r1' }];
  const pushApi = new Function('s', '_pushRooms', '_pushScene', 'document', 'alert', 'closeModal', 'lr', 'logAction', 'flushAutoSync', '_updateRoomConfig', '_materialIds', pushBlock + '\nreturn {doPushToRoom, setScene(v){_pushScene=v;}};')(
    pushState, [{ id: 'r1', name: '201' }], 'A',
    { querySelectorAll: sel => sel === '.room-check:checked' ? pushChecks : [], querySelector: () => null, getElementById: id => id === 'pushStore' ? { value: 'S' } : {} },
    () => {}, () => { pushClosed++; }, () => {}, (action, type, data) => { pushLog = data; },
    () => { pushFlushes++; return pushGate.promise; },
    async (rid, mutate) => { mutate(pushCfg, { config: JSON.stringify(pushCfg) }); return { room: {} }; }, mapIdsApi
  );
  const pushWork = pushApi.doPushToRoom();
  await pushApi.doPushToRoom();
  eq('推送连点只等待一次前置保存', pushFlushes, 1);
  pushState.pushMs = [{ id: 'evil', folder: '04', url: '/evil' }];
  pushState.ms = [];
  pushApi.setScene('B');
  pushGate.resolve();
  await pushWork;
  eq('推送使用点击时的素材与场景快照', [pushCfg.scenes.A.folder_mappings['02'], pushCfg.scenes.A.folder_mappings['03'], pushCfg.scenes.B.folder_mappings], [['m_old'], ['m_add'], {}]);
  eq('迟到变更不污染本次写入', pushCfg.scenes.A.folder_mappings['04'], undefined);
  eq('推送日志记录原始素材与场景', [pushLog.material_ids, pushLog.scene, pushLog.store_name], [['m_new', 'm_add'], 'A', 'S']);
  eq('推送完成关闭弹窗并解锁', [pushClosed, pushState._pushBusy], [1, false]);

  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
