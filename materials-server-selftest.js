const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');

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
function response() {
  return new Promise(resolve => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); }
    };
    res.promise = new Promise(r => { res._resolve = r; });
    res.json = body => { res._resolve({ status: res.statusCode, body }); return res; };
    resolve(res);
  });
}

(async function () {
  console.log('文件名契约');
  const filenameBlock = slice('function presetFilename(', '/**\n * 设备播放链认的视频扩展名');
  const filenameApi = new Function('path', 'clampStr', filenameBlock + '\nreturn {presetFilename, manifestFilename};')(
    path, (v, max) => typeof v === 'string' ? v.slice(0, max) : ''
  );
  eq('无扩展名预设名按 URL 补齐', filenameApi.presetFilename('clip', '/uploads/01/a.mp4'), 'clip.mp4');
  eq('错误扩展名以真实 URL 为准', filenameApi.presetFilename('clip.mov', '/uploads/01/a.mp4'), 'clip.mp4');
  eq('图片同样补齐扩展名', filenameApi.presetFilename('poster', '/uploads/01/a.jpg'), 'poster.jpg');
  eq('清单下发修复存量无扩展名记录', filenameApi.manifestFilename({ filename: 'old', url: '/uploads/02/b.webm' }), 'old.webm');
  eq('正常带扩展名文件名不变', filenameApi.manifestFilename({ filename: 'ok.mkv', url: '/uploads/02/ok.mkv' }), 'ok.mkv');

  console.log('素材列表与预设写入');
  const listRoute = slice("app.get('/api/materials'", '// 【S-13d】');
  let listHandler;
  let listDb = { query(sql, args, cb) { cb(null, [{ id: 'm1', name: 'clip', filename: 'clip.mp4', folder: '01', type: 'video', resolution: '1920,1080' }]); } };
  new Function('app', 'db', listRoute)({ get(p, fn) { listHandler = fn; } }, listDb);
  const listRes = await response();
  listHandler({ query: {} }, listRes);
  const listBody = (await listRes.promise).body;
  eq('素材列表 filename 返回真实设备文件名', listBody[0].filename, 'clip.mp4');
  eq('素材列表保留显示名', listBody[0].name, 'clip');
  eq('素材列表返回分辨率', listBody[0].resolution, '1920,1080');
  eq('预设列表关联素材分辨率', /SELECT m\.resolution FROM materials m WHERE m\.url = p\.url/.test(src), true);
  eq('图片上传同样探测分辨率', /type === "video"[\s\S]*else \{[\s\S]*ffprobe[\s\S]*resolution = probe\.trim\(\)/.test(src), true);

  const presetRoute = slice("app.post('/api/preset/materials'", 'function repairPresetFilenames');
  function presetEnv(opts) {
    opts = opts || {};
    const state = { inserted: null, logs: [], updates: [] };
    let handler;
    const source = { name: '展示名', filename: 'server.mp4', url: '/uploads/01/a.mp4', type: 'video', thumbnail: '/uploads/01/a.jpg', md5: '0123456789abcdef0123456789abcdef' };
    const existing = { id: 'pm_old', folder_id: '01', filename: 'server.mp4', url: source.url, type: 'video', thumbnail: source.thumbnail, md5: null };
    const db = { query(sql, args, cb) {
      if (sql.startsWith('SELECT name, filename')) return cb(null, opts.missingSource ? [] : [source]);
      if (sql.startsWith('SELECT id, folder_id')) return cb(null, opts.existing || (opts.insertDup && state.inserted) ? [existing] : []);
      if (sql.startsWith('INSERT')) {
        state.inserted = args;
        if (opts.insertDup) return cb(Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' }));
        return cb(null);
      }
      if (sql.startsWith('UPDATE preset_materials SET md5')) { state.updates.push(args); return cb(null); }
      throw new Error('unexpected SQL ' + sql);
    } };
    const guard = (res, work) => work();
    new Function('app', 'db', 'crypto', 'PRESET_FOLDER_RE', 'resolveUploadPath', 'hasVideoExt', 'clampStr', 'presetFilename', 'uniquePresetFilename', 'logAction', 'guardPresetWrite', presetRoute)(
      { post(p, fn) { handler = fn; } }, db, crypto, /^(0[1-9]|[12]\d|30)$/,
      x => x && x.startsWith('/uploads/') ? '/tmp/upload' : null,
      name => /\.(mp4|webm|mov|avi|mkv)$/i.test(String(name)),
      (v, max) => String(v || '').slice(0, max), filenameApi.presetFilename,
      (folder, name, cb) => cb(null, name, false), (...args) => state.logs.push(args), guard
    );
    state.call = body => new Promise(resolve => {
      const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); } };
      handler({ body }, res);
    });
    return state;
  }
  const presetWrite = presetEnv();
  const presetRes = await presetWrite.call({ folder_id: '01', filename: 'fake.mov', url: '/uploads/01/a.mp4', type: 'image', thumbnail: '/uploads/fake.jpg', md5: 'fake' });
  eq('新增预设落库带服务端文件名', presetWrite.inserted[2], 'server.mp4');
  eq('新增预设元数据只取素材库来源', presetWrite.inserted.slice(4), ['video', '/uploads/01/a.jpg', '0123456789abcdef0123456789abcdef']);
  eq('新增预设不采信客户端伪造字段', [presetRes.body.filename, presetRes.body.type, presetRes.body.md5], ['server.mp4', 'video', '0123456789abcdef0123456789abcdef']);
  const missingSource = presetEnv({ missingSource: true });
  eq('无素材库来源返回 404', (await missingSource.call({ folder_id: '01', url: '/uploads/01/a.mp4' })).status, 404);
  eq('无素材库来源不落库', missingSource.inserted, null);
  const duplicate = presetEnv({ insertDup: true });
  const duplicateRes = await duplicate.call({ folder_id: '01', url: '/uploads/01/a.mp4' });
  eq('唯一键竞争回查后幂等返回已有预设', [duplicateRes.body.success, duplicateRes.body.existed, duplicateRes.body.id], [true, true, 'pm_old']);
  eq('重复预设只补空 MD5', duplicate.updates, [['0123456789abcdef0123456789abcdef', 'pm_old']]);

  const repairBlock = slice('function repairPresetFilenames(', '// 【S-03g】');
  const repairRows = [
    { id: 'pm_old', filename: 'old', url: '/uploads/01/old.mp4' },
    { id: 'pm_ok', filename: 'ok.mp4', url: '/uploads/01/ok.mp4' }
  ];
  const repairUpdates = [], repairNotices = [];
  const repairDb = { query(sql, args, cb) {
    if (typeof args === 'function') { cb = args; args = []; }
    if (sql.startsWith('SELECT')) return cb(null, repairRows);
    if (sql.startsWith('UPDATE')) { repairUpdates.push(args); return cb(null); }
    throw new Error('unexpected SQL ' + sql);
  } };
  const repair = new Function('db', 'presetFilename', 'findMaterialUsageInRooms', 'notifyRoomDevicesOfSync', repairBlock + '\nreturn repairPresetFilenames;')(
    repairDb, filenameApi.presetFilename,
    (ids, cb) => cb(null, [{ id: 'r1' }]), rid => repairNotices.push(rid)
  );
  await new Promise(resolve => repair(resolve));
  eq('启动修复只更新缺扩展名的存量记录', repairUpdates, [['old.mp4', 'pm_old']]);
  eq('启动修复后通知引用房间重新同步', repairNotices, ['r1']);
  eq('启动初始化已接入文件名修复', /repairPresetFilenames\(\);/.test(src), true);

  console.log('删除引用清理与用量查询');
  const txBlock = slice('function queryConnection(', '// ============================================================================\n// 📡');
  const usageBlock = slice('function removeMaterialIdsFromRooms(', '// ==================== 预设素材 API');
  function txEnv(opts) {
    opts = opts || {};
    const state = { queries: [], commits: 0, rollbacks: 0, releases: 0 };
    const conn = {
      beginTransaction(cb) { cb(opts.beginErr || null); },
      query(sql, args, cb) {
        state.queries.push({ sql, args });
        if (sql.startsWith('SELECT')) return cb(opts.selectErr || null, opts.rooms || []);
        if (sql.startsWith('UPDATE')) return cb(opts.updateErr || null);
        cb(null);
      },
      commit(cb) { state.commits++; cb(opts.commitErr || null); },
      rollback(cb) { state.rollbacks++; cb(); },
      release() { state.releases++; }
    };
    const db = { getConnection(cb) { cb(null, conn); }, query(sql, args, cb) { cb(opts.selectErr || null, opts.rooms || []); } };
    const api = new Function('db', txBlock + '\n' + usageBlock + '\nreturn {withTransaction, removeMaterialIdsFromRooms, findMaterialUsageInRooms, clean(ids) { return new Promise(resolve => withTransaction(conn => removeMaterialIdsFromRooms(conn, ids), (err, affected) => resolve({ err, affected }))); }};')(db);
    return { api, state };
  }
  const room = { id: 'r1', config: JSON.stringify({ scenes: { A: { folder_mappings: { '01': ['m1', 'keep'], '02': ['keep2'] } }, B: { folder_mappings: { '01': ['pm_1'] } } } }) };
  const clean = txEnv({ rooms: [room] });
  const cleanResult = await clean.api.clean(['m1', 'pm_1']);
  eq('引用清理成功提交', [cleanResult.err, cleanResult.affected, clean.state.commits], [null, ['r1'], 1]);
  const cleaned = JSON.parse(clean.state.queries.find(q => q.sql.startsWith('UPDATE')).args[0]);
  eq('只移除目标素材并保留其它映射', cleaned.scenes.A.folder_mappings['01'], ['keep']);
  eq('另一幕目标映射被清理', cleaned.scenes.B.folder_mappings['01'], []);
  eq('其它文件夹不受影响', cleaned.scenes.A.folder_mappings['02'], ['keep2']);

  const updateFail = txEnv({ rooms: [room], updateErr: new Error('update failed') });
  const updateResult = (await updateFail.api.clean(['m1'])).err;
  eq('房间更新失败向上传递', updateResult.message, 'update failed');
  eq('房间更新失败回滚', updateFail.state.rollbacks, 1);

  const usageFail = txEnv({ selectErr: new Error('select failed') });
  const usageResult = await new Promise(resolve => usageFail.api.findMaterialUsageInRooms(['m1'], (err, rooms) => resolve({ err, rooms })));
  eq('用量查询失败不伪装成空数组', [usageResult.err.message, usageResult.rooms], ['select failed', undefined]);
  const corrupt = txEnv({ rooms: [{ id: 'bad', config: '{bad' }] });
  const corruptResult = await new Promise(resolve => corrupt.api.findMaterialUsageInRooms(['m1'], (err, rooms) => resolve({ err, rooms })));
  eq('损坏房间配置不伪装成无人引用', corruptResult.err.message, '房间配置解析失败: bad');

  console.log('素材删除接口错误传播');
  const deleteRoute = slice('app.delete("/api/materials/:id"', 'const multer =');
  function deleteEnv(opts) {
    opts = opts || {};
    const state = { events: [], notified: [], unlinked: [] };
    let handler;
    const mat = { id: 'm1', url: '/uploads/01/a.mp4', thumbnail: '/uploads/01/a.jpg' };
    const db = { query(sql, args, cb) {
      if (sql.startsWith('SELECT * FROM materials')) return cb(null, [mat]);
      if (sql.startsWith('SELECT id FROM preset_materials')) return cb(opts.presetErr || null, [{ id: 'pm_1' }]);
      throw new Error('unexpected SQL ' + sql);
    } };
    const app = { delete(p, fn) { handler = fn; } };
    const removeMaterialIdsFromRooms = async () => {
      state.events.push('clean');
      if (opts.cleanupErr) throw opts.cleanupErr;
      return ['r1'];
    };
    const withTransaction = async (work, cb) => {
      state.events.push('tx');
      try { const affected = await work({}); state.events.push('tx-done'); cb(null, affected); } catch (e) { cb(e); }
    };
    const queryConnection = async (conn, sql) => {
      state.events.push(sql);
      if (opts.deleteErr && sql.startsWith('DELETE')) throw opts.deleteErr;
    };
    const fsMock = { unlinkSync(p) { state.events.push('unlink'); state.unlinked.push(p); } };
    new Function('app', 'db', 'require', 'resolveUploadPath', 'removeMaterialIdsFromRooms', 'withTransaction', 'queryConnection', 'logAction', 'notifyRoomDevicesOfSync', 'guardPresetWrite', deleteRoute)(
      app, db, () => fsMock, x => x, removeMaterialIdsFromRooms, withTransaction, queryConnection,
      () => {}, rid => state.notified.push(rid), (res, work) => work()
    );
    state.call = body => new Promise(resolve => {
      const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); } };
      handler({ params: { id: 'm1' } }, res);
    });
    return state;
  }
  const presetFail = deleteEnv({ presetErr: new Error('preset select failed') });
  eq('预设查询失败返回 500', (await presetFail.call()).status, 500);
  eq('预设查询失败不进入删除', presetFail.events, []);
  const cleanupFail = deleteEnv({ cleanupErr: new Error('cleanup failed') });
  eq('房间清理失败返回 500', (await cleanupFail.call()).status, 500);
  eq('房间清理失败不删记录', cleanupFail.events.some(x => x.startsWith('DELETE')), false);
  const dbFail = deleteEnv({ deleteErr: new Error('delete failed') });
  eq('删记录失败返回 500', (await dbFail.call()).status, 500);
  eq('删记录失败不碰物理文件', dbFail.unlinked, []);
  const deleted = deleteEnv();
  const deletedRes = await deleted.call();
  eq('全部数据库步骤成功才报成功', [deletedRes.status, deletedRes.body.success], [200, true]);
  eq('物理文件在事务提交后删除', deleted.events.indexOf('unlink') > deleted.events.indexOf('tx-done'), true);
  eq('删除后通知受影响房间', deleted.notified, ['r1']);

  console.log('预设与文件夹删除事务');
  const presetDeleteRoute = slice("app.delete('/api/preset/materials/:id'", '// 【S-10a】');
  function presetDeleteEnv(opts) {
    opts = opts || {};
    const state = { events: [], notified: [], logs: [] };
    let handler;
    const db = { query(sql, args, cb) { cb(null, [{ id: 'pm_1', url: '/uploads/01/a.mp4' }]); } };
    const removeMaterialIdsFromRooms = async () => {
      state.events.push('clean');
      if (opts.cleanupErr) throw opts.cleanupErr;
      return ['r1'];
    };
    const queryConnection = async (conn, sql) => {
      state.events.push(sql);
      if (sql.startsWith('SELECT')) return opts.missing ? [] : [{ id: 'pm_1' }];
      if (opts.zeroAffected) return { affectedRows: 0 };
      if (opts.deleteErr) throw opts.deleteErr;
      return { affectedRows: 1 };
    };
    const withTransaction = async (work, cb) => {
      try { const affected = await work({}); cb(null, affected); } catch (e) { cb(e); }
    };
    new Function('app', 'db', 'removeMaterialIdsFromRooms', 'queryConnection', 'withTransaction', 'logAction', 'notifyRoomDevicesOfSync', 'guardPresetWrite', presetDeleteRoute)(
      { delete(p, fn) { handler = fn; } }, db, removeMaterialIdsFromRooms, queryConnection, withTransaction,
      () => state.logs.push('log'), rid => state.notified.push(rid), (res, work) => work()
    );
    state.call = () => new Promise(resolve => {
      const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); } };
      handler({ params: { id: 'pm_1' } }, res);
    });
    return state;
  }
  const presetDeleted = presetDeleteEnv();
  eq('预设删除提交成功', (await presetDeleted.call()).body.success, true);
  eq('预设删除在同一事务内清引用再删行', presetDeleted.events, ['SELECT id FROM preset_materials WHERE id = ? FOR UPDATE', 'clean', 'DELETE FROM preset_materials WHERE id = ?']);
  const presetDeleteFail = presetDeleteEnv({ deleteErr: new Error('delete failed') });
  eq('预设删行失败返回 500', (await presetDeleteFail.call()).status, 500);
  eq('预设删行失败不记成功日志、不通知', [presetDeleteFail.logs.length, presetDeleteFail.notified.length], [0, 0]);
  const presetGone = presetDeleteEnv({ missing: true });
  eq('事务内预设已消失返回 404', (await presetGone.call()).status, 404);
  eq('预设已消失不记成功日志、不通知', [presetGone.logs.length, presetGone.notified.length], [0, 0]);
  const presetZero = presetDeleteEnv({ zeroAffected: true });
  eq('删行影响零条不伪装成功', (await presetZero.call()).status, 500);

  const folderDeleteRoute = slice('app.delete("/api/folders/:name"', '/**\n * 【S-02b】');
  function folderDeleteEnv(opts) {
    opts = opts || {};
    const state = { events: [], notified: [], removed: [] };
    let handler;
    const db = { query(sql, args, cb) {
      if (sql.startsWith('SELECT id, url FROM materials')) return cb(null, [{ id: 'm1', url: '/uploads/01/a.mp4' }]);
      if (sql.startsWith('SELECT id FROM preset_materials')) return cb(null, [{ id: 'pm_1' }]);
      throw new Error('unexpected SQL ' + sql);
    } };
    const removeMaterialIdsFromRooms = async () => {
      state.events.push('clean');
      if (opts.cleanupErr) throw opts.cleanupErr;
      return ['r1'];
    };
    const queryConnection = async (conn, sql) => {
      state.events.push(sql);
      if (opts.deleteErr && sql.startsWith('DELETE')) throw opts.deleteErr;
    };
    const withTransaction = async (work, cb) => {
      try { const affected = await work({}); state.events.push('tx-done'); cb(null, affected); } catch (e) { cb(e); }
    };
    const fsMock = { existsSync() { return true; }, rmSync(p) { state.events.push('rm'); state.removed.push(p); } };
    new Function('app', 'db', 'require', '__dirname', 'isSafeFolderName', 'removeMaterialIdsFromRooms', 'queryConnection', 'withTransaction', 'logAction', 'notifyRoomDevicesOfSync', 'acquireFolderLock', 'guardPresetWrite', folderDeleteRoute)(
      { delete(p, fn) { handler = fn; } }, db, () => fsMock, '/srv/xvj', () => true,
      removeMaterialIdsFromRooms, queryConnection, withTransaction, () => {}, rid => state.notified.push(rid),
      (name, cb) => cb(() => { state.events.push('release'); }), (res, work) => work()
    );
    state.call = () => new Promise(resolve => {
      const listeners = {};
      const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, once(ev, fn) { listeners[ev] = fn; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); if (listeners.finish) listeners.finish(); } };
      handler({ params: { name: '01' } }, res);
    });
    return state;
  }
  const folderDeleted = folderDeleteEnv();
  eq('文件夹删除提交成功', (await folderDeleted.call()).body.success, true);
  eq('文件夹物理目录在事务提交后删除', folderDeleted.events.indexOf('rm') > folderDeleted.events.indexOf('tx-done'), true);
  const folderDeleteFail = folderDeleteEnv({ deleteErr: new Error('delete failed') });
  eq('文件夹删行失败返回 500', (await folderDeleteFail.call()).status, 500);
  eq('文件夹删行失败不碰物理目录', folderDeleteFail.removed, []);
  const folderCleanupFail = folderDeleteEnv({ cleanupErr: new Error('cleanup failed') });
  eq('文件夹清引用失败不删行、不碰磁盘', [folderCleanupFail.events.some(x => x.startsWith('DELETE')), folderCleanupFail.removed.length], [false, 0]);

  console.log('预设写入锁与房间引用有效性');
  const lockBlock = slice('let _presetWriteTail = Promise.resolve();', '// 【S-03】 获取预设素材列表');
  const lockApi = new Function('console', lockBlock + '\nreturn {acquirePresetWriteLock, guardPresetWrite};')(console);
  const lockEvents = [];
  let releaseA;
  lockApi.acquirePresetWriteLock(release => { lockEvents.push('A-start'); releaseA = release; });
  lockApi.acquirePresetWriteLock(release => { lockEvents.push('B-start'); release(); });
  await new Promise(resolve => setTimeout(resolve, 0));
  eq('预设写入串行排队', lockEvents, ['A-start']);
  releaseA();
  await new Promise(resolve => setTimeout(resolve, 0));
  eq('前一个响应完成后才执行下一写', lockEvents, ['A-start', 'B-start']);
  const guardedEvents = [];
  const guarded = new Promise(resolve => {
    const res = { json(body) { guardedEvents.push('response'); resolve(body); } };
    lockApi.guardPresetWrite(res, () => setTimeout(() => res.json({ success: true }), 5));
  });
  lockApi.acquirePresetWriteLock(() => guardedEvents.push('next'));
  await guarded;
  await new Promise(resolve => setTimeout(resolve, 0));
  eq('锁在业务响应时释放且不提前', guardedEvents, ['response', 'next']);

  const refBlock = slice('function roomPresetIds(', '// 【S-04i】 更新房间');
  let refSql = '', refArgs = [];
  const refDb = { query(sql, args, cb) { refSql = sql; refArgs = args; cb(null, optsRefRows); } };
  let optsRefRows = [{ id: 'pm_new' }];
  const refApi = new Function('db', 'normalizeMaterialIds', refBlock + '\nreturn {roomPresetIds, validateNewPresetRefs};')(
    refDb, value => typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  );
  const validate = (next, existing) => new Promise(resolve => refApi.validateNewPresetRefs(next, existing, err => resolve(err)));
  const cfgNext = { scenes: { A: { folder_mappings: { '01': ['m1', 'pm_new'] } }, B: { folder_mappings: { '01': 'pm_old' } } } };
  const cfgOld = { scenes: { A: { folder_mappings: { '01': ['pm_old'] } } } };
  eq('只校验新增预设引用', await validate(cfgNext, cfgOld), null);
  eq('引用查询不重复检查已有预设', refArgs, ['pm_new']);
  eq('字符串历史映射也参与引用校验', [...refApi.roomPresetIds(cfgNext)].sort(), ['pm_new', 'pm_old']);
  optsRefRows = [];
  const missingRef = await validate(cfgNext, cfgOld);
  eq('已删除预设拒绝回写房间', [missingRef.status, missingRef.message], [409, '预设素材已不存在，请刷新后重试']);
  const invalidRef = await validate({ scenes: { A: { folder_mappings: { '01': ['pm_' + 'x'.repeat(40)] } } } }, {});
  eq('超长预设 ID 写前拦截', invalidRef.status, 400);
  eq('房间配置写入已接入预设锁', src.includes('guardPresetWrite(res, saveConfig)'), true);
  eq('房间配置写入执行新增预设校验', src.includes('validateNewPresetRefs(cfg, existingConfig'), true);

  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
