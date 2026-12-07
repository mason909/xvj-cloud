// 一次性自检：派对点歌协议（云端 /api/pad/command 的 song_play/song_control 分支 + folder_names 01~35）。
// 不启服务、不发请求，只把真实源码切片进沙箱跑判定。2026-12-03 落地，防以后误改域界。
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');

function slice(fromMark, toMark) {
  const a = src.indexOf(fromMark);
  if (a < 0) throw new Error('未找到起始区块: ' + fromMark);
  const b = src.indexOf(toMark, a);
  if (b < 0) throw new Error('未找到结束区块: ' + toMark);
  return src.slice(a, b);
}

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + g + '\n      want ' + w); }
};

// 常量与 padMaterialName：从源码里原样取，别在测试里另写一份口径
const constsSrc = slice('const PAD_ACTION_ALLOW =', 'function finishPadCmd');
// 校验区：从 action 解析起，到挂起 HTTP 前的 db.query 止（含 song_play/song_control 两段）
const validSrc = slice("  var action = String(body.action || '');", "  db.query('SELECT p.id, p.room_id, p.name FROM room_pads");

function runValidate(body) {
  const cap = {};
  const res = {
    status(code) { cap.code = code; return this; },
    json(obj) { cap.body = obj; return this; }
  };
  const sandbox = {};
  const fn = new Function('body', 'res', 'Date',
    constsSrc + '\nreturn function validate(){\n' + validSrc + '\nreturn {ok:true};\n}();')(body, res, Date);
  return cap;
}

console.log('动作 allowlist');
eq('song_play / song_control 已入闸',
  [runValidate({ action: 'song_play' }).body && runValidate({ action: 'song_play' }).code, 0],
  [400, 0]); // 单独跑会因缺 folder/material 回 400，绝不是 ACL(-不支持的动作)
{
  const bad = runValidate({ action: 'song_drop' });
  eq('未登记动作仍被 ACL 挡', bad.body.code, 'ACL');
}

console.log('song_play 校验');
eq('五大板块 31~35 全放行',
  [31, 32, 33, 34, 35].map(f => runValidate({ action: 'song_play', scene: 'A', folder: f, material: 'a.mp3' }).code),
  [undefined, undefined, undefined, undefined, undefined]);
eq('folder=10 非曲库夹 → 400', runValidate({ action: 'song_play', scene: 'A', folder: 10, material: 'a.mp4' }).code, 400);
eq('folder=36 越界 → 400', runValidate({ action: 'song_play', scene: 'A', folder: 36, material: 'a.mp4' }).code, 400);
eq('缺 material → 400', runValidate({ action: 'song_play', scene: 'A', folder: 31 }).code, 400);
eq('scene 非 A/B → 400', runValidate({ action: 'song_play', scene: 'C', folder: 31, material: 'a.mp4' }).code, 400);
{
  const p = runValidate({ action: 'song_play', scene: 'A', folder: 10, material: 'x' });
  eq('非曲库夹话术点名 31~35', /31~35/.test(p.body.error), true);
}

console.log('song_play 队列（置顶顺序整份下发）');
eq('合法 queue 数组 → 不拦',
  runValidate({ action: 'song_play', scene: 'A', folder: 32, material: 'b.mp3', queue: ['b.mp3', 'a.mp3'] }).code, undefined);
eq('queue 不是数组 → 400', runValidate({ action: 'song_play', scene: 'A', folder: 32, material: 'b.mp3', queue: 'b.mp3' }).code, 400);
eq('queue 里有路径穿越 → 400',
  runValidate({ action: 'song_play', scene: 'A', folder: 32, material: 'b.mp3', queue: ['../../etc/passwd'] }).code, 400);
eq('queue 超 500 项 → 400',
  runValidate({ action: 'song_play', scene: 'A', folder: 32, material: 'b.mp3', queue: new Array(501).fill('a.mp3') }).code, 400);
eq('不带 queue → 不拦（旧版 PAD 兼容）', runValidate({ action: 'song_play', scene: 'A', folder: 32, material: 'b.mp3' }).code, undefined);

console.log('song_control 校验');
eq('pause 无 value → 不拦', runValidate({ action: 'song_control', op: 'pause' }).code, undefined);
eq('next/prev/stop → 不拦', ['next', 'prev', 'stop'].map(op => runValidate({ action: 'song_control', op }).code), [undefined, undefined, undefined]);
eq('op 不在枚举 → 400', runValidate({ action: 'song_control', op: 'explode' }).code, 400);
eq('volume 越界(>100) → 400', runValidate({ action: 'song_control', op: 'volume', value: 130 }).code, 400);
eq('volume 负 → 400', runValidate({ action: 'song_control', op: 'volume', value: -1 }).code, 400);
eq('volume 合法区间 → 不拦', runValidate({ action: 'song_control', op: 'volume', value: 60 }).code, undefined);
eq('seek 负 → 400', runValidate({ action: 'song_control', op: 'seek', value: -5 }).code, 400);
eq('seek 非数字 → 400', runValidate({ action: 'song_control', op: 'seek', value: 'x' }).code, 400);
eq('loop 0/1 → 不拦', [0, 1].map(v => runValidate({ action: 'song_control', op: 'loop', value: v }).code), [undefined, undefined]);
eq('loop 越界(2) → 400', runValidate({ action: 'song_control', op: 'loop', value: 2 }).code, 400);
eq('loop 缺 value → 400', runValidate({ action: 'song_control', op: 'loop' }).code, 400);

console.log('曲库域界与 DMX 不交叠');
eq('song_play 只认 31~35，不收 1~30（墙板/DMX 专用）',
  runValidate({ action: 'song_play', scene: 'A', folder: 30, material: 'a' }).code, 400);
eq('apply_material 仍可 1~99（含 31~35 走无声素材链，域界各管各）',
  runValidate({ action: 'apply_material', scene: 'A', folder: 31, material: 'a.mp4', window: 'all' }).code, undefined);

console.log('folder_names 放行 01~35（派对曲库可存名）');
const normSrc = slice('const FOLDER_NUM_RE', 'function normalizeFolderName');
const { normalizeFolderNum } = new Function(normSrc + '\nreturn {normalizeFolderNum};')();
eq('31~35 收，00/36/99 拒', ['31', '32', '33', '34', '35', '00', '36', '99'].map(normalizeFolderNum),
  ['31', '32', '33', '34', '35', null, null, null]);
eq('裸 31/35 补零成同格', ['1', '31', '35'].map(normalizeFolderNum), ['01', '31', '35']);
eq('PRESET_FOLDER_RE 不受影响（预设仍 01~30，31 拒）',
  /30\)\$/.test(slice('const PRESET_FOLDER_RE', '\n').trim()) && !/3\[0-2\]/.test(slice('const PRESET_FOLDER_RE', '\n')), true);

console.log('点歌状态读端点存在且走 PAD token');
const songRoute = slice("app.get('/api/pad/song'", '// 写操作统一要求凭据');
eq('缺 token 回 401', /PAD_UNAUTHORIZED/.test(songRoute), true);
eq('读 status_data 的 song 字段', /status_data/.test(songRoute) && /\.song/.test(songRoute), true);
eq('解析失败退回 null 不炸', /catch \(e\)/.test(songRoute), true);
eq('回包带置顶清单 pins', /pins: pins/.test(songRoute) && /FROM song_pins/.test(songRoute), true);
eq('回包带素材点播在场标记（结束派对红键据此可收素材）',
  /material_on_demand: materialOnDemand/.test(songRoute) && /windows\.some\(function \(w\) \{ return w && w\.on_demand; \}\)/.test(songRoute), true);
eq('设备不在线时素材点播标记也明确回 false', /song: null, pins: pins, material_on_demand: false/.test(songRoute), true);

console.log('置顶端点');
const pinRoute = slice("app.post('/api/pad/song/pin'", '// 写操作统一要求凭据');
eq('走 PAD token、缺 token 回 401', /PAD_UNAUTHORIZED/.test(pinRoute), true);
eq('folder 域界与点歌同口径', /PAD_SONG_FOLDERS\.indexOf\(folder\) === -1/.test(pinRoute), true);
eq('文件名过 padMaterialName', /padMaterialName\(body\.filename\)/.test(pinRoute), true);
eq('置顶=写入并刷新时间、取消=删除', /ON DUPLICATE KEY UPDATE pinned_at = NOW\(\)/.test(pinRoute) && /DELETE FROM song_pins/.test(pinRoute), true);
eq('置顶端点注册在写接口闸门之前', src.indexOf("app.post('/api/pad/song/pin'") < src.indexOf("app.use('/api'"), true);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
