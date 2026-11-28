// 一次性自检：把前端「窗口写库串行队列」从 public/index.html 抠出来跑断言（不起服务、不连库、不动数据）。
// 这块改动的全部风险都在时序上（谁先发、谁后发、排队期间用户切了房间怎么办），所以断言只盯时序。
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');

function grab(name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('未找到 ' + name);
  // async 关键字在 'function' 前面，不从它起头抠出来的就是个普通函数，里面的 await 直接语法错
  const start = src.slice(i - 6, i) === 'async ' ? i - 6 : i;
  const eol = src.indexOf('\n', start);
  if (src.slice(start, eol).trim().endsWith('}')) return src.slice(start, eol);   // 单行函数
  const j = src.indexOf('\n}\n', i);
  if (j < 0) throw new Error('未找到 ' + name + ' 结尾');
  return src.slice(start, j + 2);
}
const names = ['_winCacheKey', '_setWinCache', '_getWinCache', '_restoreWinOp', 'flushAutoSync', '_queueWinSave', '_applyRoomRev', '_putWindowOverlays', '_putLogoGrid', 'saveWindows', '_saveWindows'];
// 队列的两个模块级状态自己造（_winSaveTail 是尾巴，_autoSyncTimer 用来模拟"防抖里还压着一次编辑"）
const code = 'var _autoSyncTimer = null;\nvar _winSaveTail = Promise.resolve();\nvar _winSaveLastAt = 0;\nvar _winSaveGapMs = 0;\n' + names.map(grab).join('\n');

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + g + '\n      want ' + w); }
};
const tick = () => new Promise(r => setTimeout(r, 0));

/** 造一个只有队列逻辑的沙箱：假 fetch 记录每次请求，何时成功由测试说了算 */
function cfgOf(winsA, winsB) {
  return { scenes: { A: { windows: winsA, master: { brightness: 1 } }, B: { windows: winsB || [] } } };
}
function cfgStr(winsA, winsB) {
  return JSON.stringify({ scenes: { A: { windows: winsA, master: { brightness: 1 } }, B: { windows: winsB || [] } } });
}
function mkEnv() {
  const h = { sent: [], alerts: [], cleared: 0 };   // sent 的顺序就是请求真正抵达服务端的顺序
  const s = {
    rf: 'room_1', _curScene: 'A',
    rooms: [{ id: 'room_1', config: cfgOf([{ id: 'w1', name: '一' }]) },
            { id: 'room_2', config: cfgOf([{ id: 'w9', name: '别间的' }]) }],
    _winCache: null, _winKey: null, _selWin: null, _winBaseRev: 'room_1_rev'
  };
  const fetch = function (url, init) {
    const rec = { url, body: JSON.parse(init.body), live: init.body.includes('"live":true'), at: Date.now() };
    h.sent.push(rec);
    return new Promise(function (res) {
      // 何时"服务端回话"由测试决定 —— 要的就是能把第一条按住、看第二条会不会抢跑
      rec.resolve = function (ok, err, status, extra) {
        res({ status: status || (ok ? 200 : 500), ok: ok,
              json: () => Promise.resolve(Object.assign(ok ? { success: true } : { success: false, error: err }, extra || {})) });
      };
    });
  };
  const box = {};
  const apiGet = function () {
    return Promise.resolve({ config: cfgOf([{ id: 'fresh', name: '最新' }]), config_rev: 'fresh_rev' });
  };
  const apiCall = function (url, init) {
    h.configPuts.push({ url, body: JSON.parse(init.body) });
    return Promise.resolve({ success: true, config_rev: 'config_put_rev_' + h.configPuts.length });
  };
  new Function('h', 's', 'document', 'fetch', 'alert', 'clearTimeout', 'renderWinEditorFull', '_renderWinSaveState', 'apiGet', 'apiCall', '_winClearHistory',
    code + '\nObject.assign(h,{s:s,saveWindows:saveWindows,_saveWindows:_saveWindows,flushAutoSync:flushAutoSync,'
      + 'putOverlays:_putWindowOverlays,putLogoGrid:_putLogoGrid,'
      + 'setTimer:function(v){_autoSyncTimer=v;},setGap:function(v){_winSaveGapMs=v;},tail:function(){return _winSaveTail;}});'
  )(h, s, { getElementById: () => null }, fetch, msg => h.alerts.push(String(msg)), () => { h.cleared++; }, () => {}, () => {}, apiGet, apiCall, () => { h.historyCleared = (h.historyCleared || 0) + 1; });
  h.configPuts = [];
  h.cfgOf = cfgOf;
  h.cfgStr = cfgStr;
  return h;
}

(async function main() {
  console.log('FIFO 与入队定格:');
  {
    const E = mkEnv(), s = E.s;
    const a = E.saveWindows(false);
    s._winCache[0].name = '改后';                 // 入队之后又动了同一个数组
    const b = E.saveWindows(false);
    await tick();                              // 排到队首、真正发出
    eq('连开两写：第二条要等第一条落地才发（交叠=后落的抹掉先落的）', E.sent.length, 1);
    E.sent[0].resolve(true);
    await tick();
    eq('第一条落地的仍是入队那一刻的画面', E.sent[0].body.windows[0].name, '一');
    eq('第二条才带上后续改动', E.sent[1].body.windows[0].name, '改后');
    eq('两条都打在同一个房间', [E.sent[0].url, E.sent[1].url], ['/api/rooms/room_1/windows', '/api/rooms/room_1/windows']);
    E.sent[1].resolve(true);
    await Promise.all([a, b]);
  }

  console.log('排队保存递进版本号:');
  {
    const E = mkEnv(), s = E.s;
    const a = E.saveWindows(false);
    s._winCache[0].name = '第二次';
    const b = E.saveWindows(false);
    await tick();
    E.sent[0].resolve(true, null, 200, { config_rev: 'room_1_rev_2' });
    await a;
    await tick();
    eq('第二条请求使用第一条回包的新版本号', E.sent[1].body.baseRev, 'room_1_rev_2');
    eq('内存基线同步到新版本号', s._winBaseRev, 'room_1_rev_2');
    E.sent[1].resolve(true, null, 200, { config_rev: 'room_1_rev_3' });
    await b;
    eq('第二条回包继续递进版本号', s._winBaseRev, 'room_1_rev_3');
  }

  console.log('保存最小间隔:');
  {
    const E = mkEnv();
    E.setGap(40);
    const a = E.saveWindows(true);
    const b = E.saveWindows(true);
    await tick();
    E.sent[0].resolve(true);
    await a;
    await new Promise(r => setTimeout(r, 50));
    eq('第二条不会紧贴第一条发出', E.sent[1].at - E.sent[0].at >= 35, true);
    E.sent[1].resolve(true);
    await b;
  }

  console.log('失败不卡队列:');
  {
    const E = mkEnv();
    E.saveWindows(false);
    const p2 = E.saveWindows(false);
    await tick();
    E.sent[0].resolve(false, '服务端炸了');
    await tick();
    eq('前一条失败之后后一条照发（尾巴只负责排到我）', E.sent.length, 2);
    eq('失败只报一次警，不静默', E.alerts.length, 1);
    E.sent[1].resolve(true);
    await p2;
  }

  console.log('排队期间切房间:');
  {
    const E = mkEnv(), s = E.s;
    const p = E.saveWindows(false);
    s.rf = 'room_2'; s._winCache = null; s._winKey = null;   // 编辑器已切走（_resetWinEditorState 之后的状态）
    await tick();
    eq('请求照旧发给被编辑的那间（改动是它的，不能改投新房间）', E.sent[0].url, '/api/rooms/room_1/windows');
    E.sent[0].resolve(true);
    await p;
    eq('载荷按发起时那一间定格，不是切走后的新房间', E.sent[0].body.windows[0].id, 'w1');
    eq('被切走的这次不回写内存（room_2 的 config 仍是列表缓存原样）', JSON.stringify(s.rooms[1].config).includes('w9'), true);
    eq('也不把 room_1 的窗口塞进当前缓存', s._winCache, null);
  }

  console.log('跨房间保存回包隔离:');
  {
    const E = mkEnv(), s = E.s;
    const p = E.saveWindows(true);
    s.rf = 'room_2'; s._winBaseRev = 'room_2_rev'; s._winKey = null; s._winCache = null;
    await tick(); E.sent[0].resolve(true, null, 200, { config_rev: 'room_1_new_rev' }); await p;
    eq('旧房间保存成功不覆盖新房间基线版本', s._winBaseRev, 'room_2_rev');
    eq('旧房间自己的版本仍会更新', s.rooms[0].config_rev, 'room_1_new_rev');
  }
  {
    const E = mkEnv(), s = E.s;
    const p = E.saveWindows(false);
    s.rf = 'room_2'; s._winBaseRev = 'room_2_rev'; s._winKey = 'room_2|A';
    s._winCache = [{ id: 'w9', name: '别间的' }];
    await tick(); E.sent[0].resolve(false, '版本冲突', 409); await p;
    eq('旧房间冲突不清掉新房间缓存', s._winCache.map(w => w.id), ['w9']);
    eq('旧房间冲突不清掉新房间撤销历史', E.historyCleared || 0, 0);
    eq('旧房间冲突不覆盖新房间基线版本', s._winBaseRev, 'room_2_rev');
  }
  {
    const E = mkEnv(), s = E.s;
    const p = E.saveWindows(false);
    await tick(); E.sent[0].resolve(false, '版本冲突', 409); await p;
    eq('当前房间冲突时清缓存并加载最新版', s._winCache, null);
    eq('当前房间冲突时清撤销历史', E.historyCleared, 1);
    eq('当前房间冲突时更新基线版本', s._winBaseRev, 'fresh_rev');
  }

  console.log('flushAutoSync:');
  {
    const E = mkEnv();
    eq('没编辑也没在飞 → 尾巴已 resolve，await 立刻通过', await E.tail().then(() => 'done'), 'done');
    const p = E.flushAutoSync();
    eq('队列空时 flush 不多发一刀', E.sent.length, 0);
    await p;
    E.setTimer(12345);                       // 模拟防抖里还压着一次编辑
    const p2 = E.flushAutoSync();
    eq('顺手拆掉定时器（免得定时器到点后再发第二刀）', E.cleared, 1);
    await tick();
    eq('防抖中：立即落一条 live 轻推，不等定时器', E.sent.length, 1);
    eq('live 载荷带 live:true', E.sent[0].body.live, true);
    E.sent[0].resolve(true);
    await p2;
    eq('定时器已清 → 不会再自己冒出来', E.sent.length, 1);
  }

  console.log('浮层与 LOGO 网格回写版本号:');
  {
    const E = mkEnv(), s = E.s;
    await E.putOverlays('room_1', true);
    eq('浮层 PUT 后更新房间版本号', s.rooms[0].config_rev, 'config_put_rev_1');
    eq('浮层 PUT 后更新当前编辑基线', s._winBaseRev, 'config_put_rev_1');
    const p = E.saveWindows(false);
    await tick();
    eq('随后窗口保存使用浮层 PUT 的新版本号', E.sent[0].body.baseRev, 'config_put_rev_1');
    E.sent[0].resolve(true);
    await p;
    await E.putLogoGrid('room_1', true);
    eq('LOGO 网格 PUT 同样更新当前编辑基线', s._winBaseRev, 'config_put_rev_2');
    eq('两类辅助配置都经过同一个写入队列', E.configPuts.map(x => x.url), ['/api/rooms/room_1', '/api/rooms/room_1']);
  }

  console.log('素材窗始终跟随墙板:');
  {
    const E = mkEnv(), s = E.s;
    s._winKey = 'room_1|A';
    s._winCache = [
      { id: 'a', name: '旧关闭', content: { type: 'SCENE_A', follow: false, folderId: '01' } },
      { id: 'b', name: '旧缺省', content: { type: 'SCENE_B' } },
      { id: 'h', name: '点歌', content: { type: 'HDMI', follow: false } }
    ];
    const p = E.saveWindows(false);
    await tick();
    eq('保存时纠正旧素材窗，点歌窗不添加跟随标记',
      E.sent[0].body.windows.map(w => [w.id, w.content.follow]),
      [['a', true], ['b', true], ['h', false]]);
    eq('内部默认文件夹保留但不由界面编辑', E.sent[0].body.windows[0].content.folderId, '01');
    E.sent[0].resolve(true);
    await p;
  }

  console.log('没选房间:');
  {
    const E = mkEnv();
    E.s.rf = '';
    await E.saveWindows(false);
    eq('无房间 → 一个请求都不发', E.sent.length, 0);
    await E.flushAutoSync();
    eq('无房间时 flush 也不炸', E.sent.length, 0);
  }

  console.log('新增/删除失败回滚:');
  {
    const E = mkEnv(), s = E.s;
    const before = s._winCache = [{ id: 'w1', name: '一' }];
    const after = before.concat([{ id: 'w2', name: '二' }]);
    s._winKey = 'room_1|A';
    s._winCache = after;
    s.rooms[0].config = E.cfgOf(after);    const p = E.saveWindows(false, { before, after, label: '添加窗口' });
    await tick();
    E.sent[0].resolve(false, '断网');
    eq('失败返回 false，调用方知道没存上', await p, false);
    eq('新增失败撤销幽灵窗口', s._winCache.map(w => w.id), ['w1']);
    eq('失败状态保留，供界面提示重试', s._winSaveState, 'error');
  }
  {
    const E = mkEnv(), s = E.s;
    const before = s._winCache = [{ id: 'w1', name: '一' }, { id: 'w2', name: '二' }];
    const after = [{ id: 'w1', name: '一' }];
    s._winKey = 'room_1|A'; s._winCache = after;
    s.rooms[0].config = E.cfgOf(after);    const p = E.saveWindows(false, { before, after, label: '删除窗口' });
    await tick();
    E.sent[0].resolve(false, '断网');
    await p;
    eq('删除失败恢复被删窗口', s._winCache.map(w => w.id), ['w1', 'w2']);
  }

  console.log('保存成功不覆盖排队期间的新编辑:');
  {
    const E = mkEnv(), s = E.s;
    const p1 = E.saveWindows(true);
    s._winCache[0].name = '更新';
    const p2 = E.saveWindows(true);
    await tick(); E.sent[0].resolve(true); await p1;
    eq('第一条回写不把第二条的缓存覆盖回旧值', s._winCache[0].name, '更新');
    await tick(); E.sent[1].resolve(true); await p2;
  }

  console.log('失败回滚按入队快照且不误伤后续编辑:');
  {
    const E = mkEnv(), s = E.s;
    const before = [{ id: 'w1', name: '一' }];
    const after = [{ id: 'w1', name: '二' }];
    s._winKey = 'room_1|A'; s._winCache = after;
    s.rooms[0].config = E.cfgOf(after);
    const p = E.saveWindows(false, { before, after, label: '编辑窗口' });
    after[0].name = '三'; before[0].name = '零';   // 调用方后来复用了这两份数组
    s.rooms[0].config = E.cfgOf([{ id: 'w1', name: '二' }]);
    await tick(); E.sent[0].resolve(false, '断网'); await p;
    eq('回滚用入队时的 before，不受之后可变引用影响', s._winCache[0].name, '一');
    eq('回滚结果同步回房间配置', s.rooms[0].config.scenes.A.windows[0].name, '一');
  }
  {
    const E = mkEnv(), s = E.s;
    const before = [{ id: 'w1', name: '一' }];
    const after = [{ id: 'w1', name: '二' }];
    s._winKey = 'room_1|A'; s._winCache = after;
    s.rooms[0].config = E.cfgOf(after);
    const p = E.saveWindows(false, { before, after, label: '编辑窗口' });
    s._winCache[0].name = '三';
    await tick(); E.sent[0].resolve(false, '断网'); await p;
    eq('后续编辑直接复用缓存时，回滚不误删新内容', s._winCache[0].name, '三');
    eq('后续编辑仍在房间配置里', s.rooms[0].config.scenes.A.windows[0].name, '三');
  }
  {
    const E = mkEnv(), s = E.s;
    const before = [{ id: 'w1', name: '一' }];
    const after = [{ id: 'w1', name: '二' }];
    s._winKey = 'room_1|A'; s._winCache = after;
    s.rooms[0].config = E.cfgOf(after);    const p = E.saveWindows(false, { before, after, label: '编辑窗口' });
    const newer = [{ id: 'w1', name: '排队期间的新编辑' }];
    s._winCache = newer; s.rooms[0].config = E.cfgOf(newer);
    await tick(); E.sent[0].resolve(false, '断网'); await p;
    eq('服务端仍不是 after 时不回滚，保护排队期间的新编辑', s._winCache[0].name, '排队期间的新编辑');
    eq('房间配置也保留新编辑', s.rooms[0].config.scenes.A.windows[0].name, '排队期间的新编辑');
  }
  {
    const E = mkEnv(), s = E.s;
    const before = [{ id: 'w1', name: '一' }];
    const after = [{ id: 'w1', name: '二' }];
    s._winKey = 'room_1|A'; s._winCache = after;
    s.rooms[0].config = E.cfgOf(after);    const p = E.saveWindows(false, { before, after, label: '编辑窗口' });
    s.rf = 'room_2'; s._winKey = 'room_2|A';
    s._winCache = [{ id: 'w9', name: '别间的' }];
    s.rooms[1].config = E.cfgOf(s._winCache);
    await tick(); E.sent[0].resolve(false, '断网'); await p;
    eq('失败发生在旧房间，不污染当前房间缓存', s._winCache.map(w => w.id), ['w9']);
    eq('旧房间自己的配置正常回滚', s.rooms[0].config.scenes.A.windows[0].name, '一');
  }

  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
