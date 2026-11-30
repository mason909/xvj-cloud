const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + g + '\n      want ' + w); }
}
function slice(start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error('missing block ' + start);
  return src.slice(a, b);
}
function response() {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { res.resolve({ status: this.statusCode, body }); return res; }
  };
  res.promise = new Promise(resolve => { res.resolve = resolve; });
  return res;
}
function loadManifest(opts) {
  opts = opts || {};
  const state = { queries: [] };
  let handler;
  const room = { config: JSON.stringify({ scenes: {
    A: { folder_mappings: { '01': opts.ids || ['m1'] } },
    B: { folder_mappings: {} }
  } }) };
  const db = { query(sql, args, cb) {
    state.queries.push({ sql, args });
    if (sql === 'SELECT config FROM rooms WHERE id = ?') return cb(opts.roomErr || null, opts.roomErr ? [] : [room]);
    if (sql.includes('FROM materials WHERE id IN')) return cb(opts.materialErr || null, opts.materials || []);
    if (sql.includes('FROM preset_materials WHERE id IN')) return cb(opts.presetErr || null, opts.presets || []);
    throw new Error('unexpected SQL ' + sql);
  } };
  const deps = {
    app: { get(p, fn) { handler = fn; } },
    db,
    parseRoomConfig: value => JSON.parse(value),
    normalizeFolderMappings: value => value || {},
    manifestFilename: row => row.filename,
    resolveUploadPath: value => typeof value === 'string' && value.startsWith('/uploads/') && !value.includes('/../') ? path.resolve('/safe/root', value) : null,
    uploadSizeBytes: () => 123,
    prefixedFolderKey: (scene, folder) => scene + String(folder).padStart(2, '0'),
    console: { log() {}, error() {}, warn() {} }
  };
  new Function(...Object.keys(deps), slice("app.get('/api/room-materials-v2/:roomId'", '// ==================== 设备日志 API'))(...Object.values(deps));
  state.call = () => {
    const res = response();
    handler({ params: { roomId: 'r1' } }, res);
    return res.promise;
  };
  return state;
}

(async function () {
  console.log('房间素材清单契约');
  const material = { id: 'm1', filename: 'clip.mp4', url: '/uploads/01/clip.mp4', thumbnail: '/uploads/01/clip.jpg', md5: 'abc', folder: '01', type: 'video' };
  const normal = loadManifest({ materials: [material] });
  const normalRes = await normal.call();
  eq('正常映射返回可执行清单', normalRes.status, 200);
  eq('正常清单保留素材文件名', normalRes.body.A01[0].filename, 'clip.mp4');
  eq('素材库缩略图随清单下发', normalRes.body.A01[0].thumbnail, '/uploads/01/clip.jpg');

  const unsafeThumb = loadManifest({ materials: [{ ...material, thumbnail: 'https://example.com/poster.jpg' }] });
  eq('外链缩略图不下发', (await unsafeThumb.call()).body.A01[0].thumbnail, '');

  const partial = loadManifest({ ids: ['m1', 'm2'], materials: [material] });
  const partialRes = await partial.call();
  eq('部分悬空引用返回 409', partialRes.status, 409);
  eq('部分悬空引用列出 missing_ids', partialRes.body.missing_ids, ['m2']);
  eq('悬空引用不下发可执行清单', partialRes.body.A01, undefined);

  const allMissing = loadManifest({ ids: ['m2'] });
  const allMissingRes = await allMissing.call();
  eq('全部悬空引用返回 409', allMissingRes.status, 409);
  eq('全部悬空引用不会变成空目录指令', allMissingRes.body.A01, undefined);

  const presetOnly = loadManifest({ ids: ['pm_1'], presets: [{ id: 'pm_1', filename: 'preset.mp4', url: '/uploads/30/preset.mp4', thumbnail: '/uploads/30/preset.jpg', folder_id: '30', type: 'video' }] });
  const presetRes = await presetOnly.call();
  eq('预设素材正常参与清单', [presetRes.status, presetRes.body.A01[0].filename], [200, 'preset.mp4']);
  eq('预设素材缩略图随清单下发', presetRes.body.A01[0].thumbnail, '/uploads/30/preset.jpg');

  const dbFail = loadManifest({ materialErr: new Error('db down') });
  eq('素材查询失败仍返回 500', (await dbFail.call()).status, 500);

  console.log('管理设备列表边界');
  eq('设备列表路由显式要求鉴权', /app\.get\('\/api\/devices', requireAuth,/.test(src), true);

  console.log('删除房间授权收敛');
  const delBlock = slice("app.delete('/api/rooms/:id'", '// 【S-16a】');
  const events = [];
  let delHandler;
  const conn = { async query(sql, args) {
    events.push({ sql, args });
    if (sql.includes('SELECT name, store_name FROM rooms')) return [{ name: 'R1', store_name: 'S1' }];
    if (sql.includes('SELECT id, fingerprint FROM devices')) return [{ id: 'd1', fingerprint: 'fp1' }];
    return { affectedRows: 1 };
  } };
  const deps = {
    app: { delete(p, fn) { delHandler = fn; } },
    withTransaction: async (work, done) => {
      try { done(null, await work(conn)); } catch (err) { done(err); }
    },
    queryConnection: (c, sql, args) => c.query(sql, args),
    padPairCodes: new Map(),
    publishToDeviceCommand: (device, command) => events.push({ publish: device.id, command }),
    publishAuthRevoked: (id, reason) => events.push({ revoked: id, reason }),
    logAction: () => {}
  };
  new Function(...Object.keys(deps), delBlock)(...Object.values(deps));
  const delRes = response();
  delHandler({ params: { id: 'r1' } }, delRes);
  const deleted = await delRes.promise;
  eq('删房成功返回解绑设备数', [deleted.status, deleted.body.devices_unbound], [200, 1]);
  eq('删房同时持久撤销设备授权', events.some(e => e.sql && e.sql.startsWith('UPDATE devices') && /authorized\s*=\s*0/.test(e.sql)), true);
  eq('删房仍下发停止命令', events.some(e => e.publish === 'd1' && e.command.action === 'stop'), true);
  eq('删房广播授权撤销', events.some(e => e.revoked === 'd1'), true);

  console.log('结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exitCode = fail ? 1 : 0;
})().catch(err => { console.error(err); process.exitCode = 1; });
