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

  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
