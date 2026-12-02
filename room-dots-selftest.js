// 一次性自检：房间 tab 在线小绿点（2026-12-02）。
// 覆盖：轮询起表与 10s 节拍、进页即拉一拍、降频补拍监听、同一时刻只发一条请求、
//      只认「已授权且在线且有房间」的设备、在线/离线切换时点子的增删、非 devices 页不发请求。
// 不连库、不起服务：从 public/index.html 抠出该区块，用假 DOM 在 Node 里跑。
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');

const startMark = '// 房间 tab 右上角在线小绿点';
const endMark = 'async function sd(store)';
const start = src.indexOf(startMark);
const end = src.indexOf(endMark, start);
if (start < 0 || end < 0) throw new Error('未找到房间绿点区块');
const block = src.slice(start, end);

// ---- 假 DOM ----
function makeTab(id) {
  return {
    _dots: [],
    getAttribute(k) { return k === 'data-room' ? id : null; },
    querySelector(sel) { return sel === '.room-dot' ? (this._dots[0] || null) : null; },
    appendChild(d) { d.parentNode = this; this._dots.push(d); },
    removeChild(d) { const i = this._dots.indexOf(d); if (i >= 0) this._dots.splice(i, 1); }
  };
}
const tabs = [makeTab('r1'), makeTab('r2'), makeTab('r3')];
const listeners = {};
const document = {
  hidden: false,
  querySelectorAll(sel) { return sel === '#df .tab[data-room]' ? tabs : []; },
  createElement() { return { className: '', parentNode: null }; },
  addEventListener(type, fn) { listeners[type] = fn; }
};

// ---- 假环境 ----
const s = { p: 'devices', _roomOnline: {}, _roomDotTimer: null };
let fetchCalls = 0;
let nextList = [];
let pending = null;            // 有值时不立刻回包，用 pending.resolve 控制
const apiGet = () => {
  fetchCalls++;
  if (pending) return pending.promise;
  return Promise.resolve(nextList);
};
const asList = (v) => (Array.isArray(v) ? v : []);
const intervals = [];
const setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };
const clearInterval = () => {};

const env = new Function('document', 's', 'apiGet', 'asList', 'setInterval', 'clearInterval', 'console',
  block + '\nreturn {_ensureRoomDotPoll, refreshRoomDots, _setRoomDots, applyRoomDots};');
const api = env(document, s, apiGet, asList, setInterval, clearInterval, console);

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + g + '\n      want ' + w); }
};
const ok = (label, cond) => eq(label, !!cond, true);
const flush = () => new Promise((r) => setTimeout(r, 0));

(async () => {
  // 进页兜底起表：10s 节拍 + 立即拉一拍
  nextList = [{ authorized: 1, status: 'online', room_id: 'r1' }];
  api._ensureRoomDotPoll();
  await flush();
  eq('节拍 10s', intervals.length === 1 ? intervals[0].ms : null, 10000);
  eq('进页立即拉一拍', fetchCalls, 1);
  api._ensureRoomDotPoll();
  eq('重复调用不叠加定时器', intervals.length, 1);

  // 在线判定与增删点子
  eq('r1 亮点', tabs[0]._dots.length, 1);
  eq('r2 无点', tabs[1]._dots.length, 0);
  nextList = [
    { authorized: 1, status: 'online', room_id: 'r1' },
    { authorized: 1, status: 'offline', room_id: 'r2' },
    { authorized: 0, status: 'online', room_id: 'r3' },
    { authorized: 1, status: 'online', room_id: null }
  ];
  await api.refreshRoomDots();
  eq('离线/未授权/无房间都不亮点', [tabs[0]._dots.length, tabs[1]._dots.length, tabs[2]._dots.length], [1, 0, 0]);
  nextList = [{ authorized: 1, status: 'offline', room_id: 'r1' }];
  await api.refreshRoomDots();
  eq('离线后撤点', tabs[0]._dots.length, 0);

  // 慢回包不叠加请求
  let release;
  pending = { promise: new Promise((r) => { release = r; }), resolve: null };
  const before = fetchCalls;
  const p1 = api.refreshRoomDots();
  const p2 = api.refreshRoomDots();
  eq('进行中再点不重复发请求', fetchCalls - before, 1);
  release([{ authorized: 1, status: 'online', room_id: 'r2' }]);
  await Promise.all([p1, p2]);
  pending = null;
  eq('回包后按最新数据亮点', tabs[1]._dots.length, 1);

  // 离开 devices 页不发请求
  const beforeLeave = fetchCalls;
  s.p = 'materials';
  await api.refreshRoomDots();
  eq('非 devices 页不发请求', fetchCalls - beforeLeave, 0);

  // 切回前台补一拍（后台定时器被降频的兜底）
  s.p = 'devices';
  document.hidden = false;
  const beforeVis = fetchCalls;
  ok('注册了 visibilitychange', !!listeners.visibilitychange);
  nextList = [];
  listeners.visibilitychange();
  await flush();
  eq('回前台立即补拍', fetchCalls - beforeVis, 1);

  // 结构回归：rd() 不再自建 30s 表；sp('devices') 兜底起表
  ok('rd() 走 _ensureRoomDotPoll', /applyRoomDots\(\);\s*\n\s*_ensureRoomDotPoll\(\);/.test(src));
  ok('rd() 无旧 30s 定时器', !/setInterval\(refreshRoomDots, 30000\)/.test(src));
  ok("sp('devices') 兜底起表", /lr\(\);\s*\n\s*_ensureRoomDotPoll\(\);/.test(src));
  ok('pd() 复用同一设备列表刷点', /s\.ds = list;\s*\n\s*_setRoomDots\(list\);/.test(src));

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
