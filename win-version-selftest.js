const fs = require('fs');
const crypto = require('crypto');
const src = fs.readFileSync(require('path').join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
const start = src.indexOf("app.put('/api/rooms/:id/windows'");
const end = src.indexOf('\n// 【S-04j】', start);
if (start < 0 || end < 0) throw new Error('未找到窗口保存接口');
const route = src.slice(start, end);
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
let pass = 0, fail = 0;
function eq(label, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + JSON.stringify(got) + '\n      want ' + JSON.stringify(want)); }
}
function env(config) {
  const h = { config: typeof config === 'string' ? config : JSON.stringify(config), updates: 0 };
  const db = { query(sql, args, cb) {
    if (sql.startsWith('SELECT')) return cb(null, [{ config: h.config }]);
    h.updates++;
    const matched = h.config === args[2];
    const changed = matched && h.config !== args[0];
    if (matched) h.config = args[0];
    cb(null, { affectedRows: changed ? 1 : 0 });
  } };
  const app = { put(path, fn) { h.fn = fn; } };
  const notifyRoomConfigChanged = () => {};
  const publishToDeviceCommand = () => {};
  const windowCommandPayload = () => ({});
  const isSceneKey = x => x === 'A' || x === 'B';
  const isPlainObject = x => x && typeof x === 'object' && !Array.isArray(x);
  const wallpanelFollowWindows = windows => Array.isArray(windows) ? windows.map(w => {
    if (!isPlainObject(w) || !isPlainObject(w.content)) return w;
    const type = String(w.content.type || '').toUpperCase();
    return type === 'SCENE_A' || type === 'SCENE_B'
      ? Object.assign({}, w, { content: Object.assign({}, w.content, { follow: true }) }) : w;
  }) : [];
  const parseRoomConfig = c => typeof c === 'string' ? JSON.parse(c) : c;
  const mergeSceneConfig = () => ({ name: '', folder_mappings: {}, windows: [], master: { brightness: 1 } });
  const logAction = () => {};
  const validWindowGeometry = w => ['x', 'y', 'width', 'height'].every(k => Number.isInteger(w[k]) && w[k] >= (k === 'width' || k === 'height' ? 64 : 0) && w[k] <= 7680);
  new Function('app', 'db', 'sha256', 'roomConfigRev', 'parseRoomConfig', 'isSceneKey', 'isPlainObject', 'wallpanelFollowWindows', 'mergeSceneConfig', 'logAction', 'notifyRoomConfigChanged', 'publishToDeviceCommand', 'windowCommandPayload', 'validWindowGeometry', route)
    (app, db, sha256, row => sha256(row.config), parseRoomConfig, isSceneKey, isPlainObject, wallpanelFollowWindows, mergeSceneConfig, logAction, notifyRoomConfigChanged, publishToDeviceCommand, windowCommandPayload, validWindowGeometry);
  h.call = body => new Promise(resolve => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(v) { resolve({ status: this.statusCode, body: v }); } };
    h.fn({ params: { id: 'room_1' }, body }, res);
  });
  return h;
}
(async () => {
  const win = (id, name) => ({ id, name, x: 0, y: 0, width: 320, height: 180 });
  const E = env({ scenes: { A: { windows: [win('w1', '一')] }, B: { windows: [] } }, output: { w: 3840, h: 2160 } });
  const rev = sha256(E.config);
  const body = { windows: [win('w1', '改')], sceneId: 'A', baseRev: rev };
  const a = await E.call(body);
  eq('带正确基线版本保存成功', [a.status, a.body.success], [200, true]);
  eq('保存返回新版本', a.body.config_rev, sha256(E.config));
  const b = await E.call(body);
  eq('旧基线版本返回 409', b.status, 409);
  eq('冲突不写库', E.updates, 1);
  eq('另一幕保留', JSON.parse(E.config).scenes.B.windows.length, 0);
  eq('输出基准保留', JSON.parse(E.config).output.w, 3840);
  const follow = Object.assign(win('w2', '二'), { content: { type: 'SCENE_A', follow: false } });
  const F = env({ scenes: { A: { windows: [] }, B: { windows: [] } } });
  const savedFollow = await F.call({ windows: [follow], sceneId: 'A', baseRev: sha256(F.config) });
  eq('窗口接口返回已纠正的跟随状态', savedFollow.body.windows[0].content.follow, true);
  eq('窗口接口落库已纠正的跟随状态', JSON.parse(F.config).scenes.A.windows[0].content.follow, true);
  const bad = win('w1', '坏'); bad.x = -1;
  eq('负坐标返回 400', (await E.call({ windows: [bad], sceneId: 'A', baseRev: a.body.config_rev })).status, 400);
  const tiny = win('w1', '小'); tiny.width = 63;
  eq('宽度小于 64 返回 400', (await E.call({ windows: [tiny], sceneId: 'A', baseRev: a.body.config_rev })).status, 400);
  eq('非法几何不写库', E.updates, 1);
  const c = await E.call({ windows: [], sceneId: 'A', baseRev: a.body.config_rev });
  eq('拿新版本可继续保存', c.status, 200);
  eq('空数组可清空窗口', JSON.parse(E.config).scenes.A.windows.length, 0);
  const d = await E.call({ windows: [], sceneId: 'A', baseRev: c.body.config_rev });
  eq('同值保存不误报 409', d.status, 200);
  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
