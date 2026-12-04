const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
function eq(label, got, want) {
  try { assert.deepStrictEqual(got, want); pass++; console.log('  ok  ' + label); }
  catch (e) { fail++; console.log('  XX  ' + label + '\n      got  ' + JSON.stringify(got) + '\n      want ' + JSON.stringify(want)); }
}
function slice(start, end) {
  const a = src.indexOf(start), b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('missing block ' + start);
  return src.slice(a, b);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function response() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; res.responded = true; res.emit('finish'); res.emit('close'); return res; };
  return res;
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(predicate) {
  for (let i = 0; i < 30 && !predicate(); i++) await tick();
}

(async function () {
  console.log('OTA 自报身份授权');
  {
    const published = [], queries = [];
    const db = { query(sql, args, cb) { queries.push(args); cb(null, [{ config: '{}' }]); } };
    const send = new Function('db', 'pubMqtt', 'parseRoomConfig', 'roomSyncFields',
      slice('function sendAuthResponse(', '/**\n * 【审查修复') + '\nreturn sendAuthResponse;')(
      db, (topic, payload) => published.push(JSON.parse(payload)), JSON.parse, () => ({ rev: 7 }));
    const requestBlock = slice("      case 'request':", "      case 'log':");
    new Function('findDeviceByIdentity', 'sendAuthResponse', 'deviceId', 'switch (\'request\') {\n' + requestBlock + '\n}')(
      (id, fp, cb) => cb(null, { id: 'canonical', room_id: 'r1', authorized: 1, status: 'online' }),
      (...args) => send(...args), 'fingerprint');
    eq('房间授权查询使用规范设备 ID', queries[0], ['canonical', 'r1']);
    eq('MQTT payload 保留自报 ID 并带配置', [published[0].device_id, published[0].authorized, published[0].rev], ['fingerprint', true, 7]);
    eq('request 与 register 都传规范 ID', (src.match(/sendAuthResponse\(deviceId, [^\n]+, device\.id\);/g) || []).length, 2);
  }

  console.log('设备命令审计');
  {
    let handler;
    const logs = [], published = [];
    const actions = ['stop', 'reboot', 'screenshot', 'sync', 'sync_room_materials'];
    const auditCommandDetails = new Function(slice('const AUDIT_SECRET_RE', 'function logAction') + '\nreturn auditCommandDetails;')();
    const deps = {
      app: { post(p, fn) { handler = fn; } }, DEVICE_ACTIONS: actions,
      db: { query(sql, args, cb) { cb(null, [{ id: 'd1', fingerprint: 'fp' }]); } },
      APK_DOWNLOAD_BASE: 'https://example.test', issueShotToken: () => 'secret-token',
      publishToDeviceCommand: (device, cmd) => published.push(cmd),
      logAction: (...args) => logs.push(args), parseRoomConfig: JSON.parse, auditCommandDetails,
      syncCommandPayload: () => ({ action: 'sync_room_materials', room_id: 'r1' })
    };
    new Function(...Object.keys(deps), slice("app.post('/api/devices/:id/command'", '// 【S-15】截图的两条读口') + '\nreturn null;')(...Object.values(deps));
    for (const action of ['stop', 'reboot', 'screenshot']) {
      handler({ params: { id: 'd1' }, body: { command: { action } } }, response());
    }
    eq('stop/reboot/screenshot 审计使用真实 action', logs.map(x => x[0]), actions.slice(0, 3));
    eq('stop/reboot 审计不冒充 sync', logs.slice(0, 2).every(x => x[0] !== 'sync'), true);
    const shotLog = JSON.stringify(logs[2]);
    eq('screenshot 日志不含 token/upload_url 原值', /secret-token|example\.test/.test(shotLog), false);
    eq('screenshot 日志仍保留 action 与设备', logs[2][2].command.action === 'screenshot' && logs[2][2].device_id === 'd1', true);
    eq('screenshot MQTT 凭据不受脱敏影响', published[2].token, 'secret-token');
    eq('嵌套敏感字段也脱敏', auditCommandDetails({ a: { shot_token: 'x', upload_url: 'y' } }), { a: { shot_token: '[REDACTED]', upload_url: '[REDACTED]' } });
  }

  console.log('素材上传目录锁');
  {
    const lockBlock = slice('const _folderTails = new Map();', '// multer 实例全局单例');
    const acquire = new Function(lockBlock + '\nreturn acquireFolderLock;')();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xvj-upload-'));
    const file = path.join(root, 'clip.mp4');
    fs.writeFileSync(file, 'video');
    const remux = deferred(), hash = deferred();
    let handler, releases = 0, insertArgs = null;
    const state = { file: { path: file, filename: 'clip.mp4', originalname: 'clip.mp4' } };
    const db = { query(sql, args, cb) { insertArgs = args; state.inserted = true; inserted.resolve(cb); } };
    const deps = {
      app: { post(p, fn) { handler = fn; } }, db, acquireFolderLock: (name, cb) => acquire(name, done => cb(() => { releases++; done(); })),
      uploadFolderOf: () => '01', uploadMiddleware: (req, res, cb) => { req.file = state.file; cb(); },
      decodeUploadName: x => x, UPLOAD_VIDEO_EXT: ['.mp4'], UPLOAD_IMAGE_EXT: ['.jpg'],
      safeUnlink: p => { try { fs.unlinkSync(p); } catch (e) {} }, clampStr: (v, n) => String(v).slice(0, n),
      uuidv4: () => 'id1', uniqueMaterialFilename: (folder, name, cb) => cb(null, name, false),
      logAction() {}, remuxFaststart: () => remux.promise, md5FileStream: () => hash.promise,
      songFolderNum: () => null, probeDurationMs: () => Promise.resolve(null),
      execFileAsync: () => Promise.reject(new Error('no ffmpeg')), __dirname: root
    };
    new Function(...Object.keys(deps), slice('app.post("/api/upload"', '/**\n * 【S-02c】') + '\nreturn null;')(...Object.values(deps));
    const res = response();
    handler({ query: { folder: '01' } }, res);
    await tick();
    res.emit('close');
    eq('close 不提前释放目录锁', releases, 0);
    eq('close 不删除 ffmpeg 仍在使用的 tmp', fs.existsSync(file), true);
    let next = false;
    acquire('01', release => { next = true; release(); });
    await tick();
    eq('后处理未完成时删除操作仍排队', next, false);
    remux.resolve(); await tick(); hash.resolve('abc'); await tick();
    eq('落库前 close 不产生孤儿记录', state.inserted, undefined);
    await tick();
    eq('取消路径恰好释放一次', releases, 1);
    eq('取消后临时文件已清理', fs.existsSync(file), false);

    // 正常上传：INSERT 回调完成后才响应并解锁，响应体保持原字段。
    const file2 = path.join(root, 'ok.mp4'); fs.writeFileSync(file2, 'video');
    state.file = { path: file2, filename: 'ok.mp4', originalname: 'ok.mp4' };
    db.query = (sql, args, cb) => { insertArgs = args; state.insertCb = cb; };
    const okRes = response();
    handler({ query: { folder: '01' } }, okRes);
    await waitFor(() => !!state.insertCb);
    state.insertCb(null); await waitFor(() => okRes.responded);
    eq('正常上传响应字段不变', Object.keys(okRes.body), ['id', 'name', 'filename', 'url', 'type', 'folder', 'thumbnail', 'resolution', 'md5', 'duration_ms']);
    eq('正常上传落库并恰好释放一次', [!!insertArgs, releases], [true, 2]);

    const file3 = path.join(root, 'bad.mp4'); fs.writeFileSync(file3, 'video');
    state.file = { path: file3, filename: 'bad.mp4', originalname: 'bad.mp4' };
    db.query = (sql, args, cb) => cb(new Error('insert failed'));
    const badRes = response(); handler({ query: { folder: '01' } }, badRes); await waitFor(() => badRes.responded);
    eq('INSERT 失败返回原 500 结构', [badRes.statusCode, badRes.body.error], [500, 'insert failed']);
    eq('INSERT 失败清理并恰好释放一次', [fs.existsSync(file3), releases], [false, 3]);

    const file4 = path.join(root, 'pending.mp4'); fs.writeFileSync(file4, 'video');
    state.file = { path: file4, filename: 'pending.mp4', originalname: 'pending.mp4' };
    const pendingCb = deferred();
    db.query = (sql, args, cb) => { state.pendingCb = cb; pendingCb.resolve(); };
    const pendingRes = response(); handler({ query: { folder: '01' } }, pendingRes);
    await pendingCb.promise;
    pendingRes.emit('close');
    eq('INSERT 期间 close 不提前删可能落库的文件', fs.existsSync(file4), true);
    eq('INSERT 回调前仍不释放锁', releases, 3);
    state.pendingCb(null); await tick();
    eq('已发出 INSERT 的取消路径恰好释放一次', [releases, pendingRes.responded], [4, undefined]);
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log('LOGO 串行、未保存保留与保存后回收');
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xvj-logo-'));
    const roomId = 'r1', dir = path.join(root, 'public', 'uploads', 'logos', roomId);
    fs.mkdirSync(dir, { recursive: true });
    const oldFile = path.join(dir, 'logo-aaaaaaaaaaaa.mp4');
    fs.writeFileSync(oldFile, 'old');
    const old = new Date(Date.now() - 120000); fs.utimesSync(oldFile, old, old);
    const lockBlock = slice('const _folderTails = new Map();', '// multer 实例全局单例');
    const acquire = new Function(lockBlock + '\nreturn acquireFolderLock;')();
    let config = JSON.stringify({ logo: { url: '/uploads/logos/r1/logo-aaaaaaaaaaaa.mp4', thumbnail: '/uploads/logos/r1/logo-aaaaaaaaaaaa.jpg' } });
    let handler, middlewareCalls = 0, scheduled = 0, failHash = false;
    const gate = deferred();
    const deps = {
      app: { post(p, fn) { handler = fn; } }, db: { query(sql, args, cb) {
        if (sql.includes('SELECT id FROM rooms')) return cb(null, [{ id: roomId }]);
        cb(null, [{ config }]);
      } },
      acquireFolderLock: acquire, path, fs, __dirname: root,
      logoUploadMiddleware: (req, res, cb) => {
        middlewareCalls++;
        const n = middlewareCalls;
        const tmp = path.join(dir, 'tmp-' + n + '.mp4'); fs.writeFileSync(tmp, 'new' + n);
        req.file = { path: tmp, originalname: 'logo.mp4' };
        cb();
      },
      decodeUploadName: x => x, remuxFaststart: async () => {},
      md5FileStream: async p => { if (failHash) throw new Error('hash failed'); if (middlewareCalls === 1) await gate.promise; return require('crypto').createHash('md5').update(fs.readFileSync(p)).digest('hex'); },
      execFileAsync: async (cmd, args) => { if (cmd === 'ffprobe') return '1920,1080'; fs.writeFileSync(args[args.length - 1], 'thumb'); return ''; },
      safeUnlink: p => { try { fs.unlinkSync(p); } catch (e) {} }, logAction() {},
      LOGO_UPLOAD_MAX_SIZE: 100, UPLOAD_VIDEO_EXT: ['.mp4'], LOGO_GC_DELAY_MS: 60000,
      logoGcTimers: new Map(), scheduleLogoGc: () => { scheduled++; },
      LOGO_GC_FILE_RE: /^logo-[a-f0-9]{6,32}\.(?:mp4|webm|mov|avi|mkv|jpg)$/,
      collectLogoGarbage: null
    };
    const helper = slice('function scheduleLogoGc(', '/**\n * LOGO 专用上传');
    // 同时载入真实 GC 与路由；路由里的 schedule 用 mock，便于直接驱动到期回收。
    const gc = new Function('db', 'acquireFolderLock', 'path', 'fs', '__dirname', 'safeUnlink', 'LOGO_GC_DELAY_MS', 'LOGO_GC_FILE_RE', 'logoGcTimers',
      helper + '\nreturn {scheduleLogoGc, collectLogoGarbage};')(
      deps.db, acquire, path, fs, root, deps.safeUnlink, 60000, deps.LOGO_GC_FILE_RE, new Map());
    deps.collectLogoGarbage = gc.collectLogoGarbage;
    new Function(...Object.keys(deps), slice("app.post('/api/rooms/:id/logo'", '// 【S-10e】 保存文件夹备注') + '\nreturn null;')(...Object.values(deps));
    const first = response(), second = response();
    handler({ params: { id: roomId } }, first);
    handler({ params: { id: roomId } }, second);
    await tick();
    eq('同房间 LOGO 上传串行', middlewareCalls, 1);
    gate.resolve(); await tick(); await tick();
    eq('两次上传均成功', [first.statusCode, second.statusCode], [200, 200]);
    eq('上传完成不立即删除仍被引用的旧 LOGO', fs.existsSync(oldFile), true);
    eq('上传完成不启动回收，未保存文件始终保留', scheduled, 0);
    gc.collectLogoGarbage(roomId); await tick();
    eq('上传后未保存：到期重查配置仍保留旧 LOGO', fs.existsSync(oldFile), true);
    config = JSON.stringify({ logo: { url: first.body.url, thumbnail: first.body.thumbnail } });
    gc.collectLogoGarbage(roomId); await tick();
    eq('保存成功后回收未被引用的旧 LOGO', fs.existsSync(oldFile), false);
    eq('当前 LOGO 与缩略图保留', [fs.existsSync(path.join(root, 'public', first.body.url)), fs.existsSync(path.join(root, 'public', first.body.thumbnail))], [true, true]);
    config = '{bad'; fs.writeFileSync(oldFile, 'old');
    gc.collectLogoGarbage(roomId); await tick();
    eq('配置无法解析时宁可保留', fs.existsSync(oldFile), true);
    failHash = true;
    const failedLogo = response(); handler({ params: { id: roomId } }, failedLogo);
    await waitFor(() => failedLogo.responded);
    eq('LOGO 处理失败返回 500 并保留旧文件', [failedLogo.statusCode, fs.existsSync(oldFile)], [500, true]);
    eq('LOGO 失败只残留无 tmp（旧文件不动）', fs.readdirSync(dir).some(f => f.startsWith('tmp-')), false);
    eq('房间保存成功已接入延迟 GC', src.includes('scheduleLogoGc(id);'), true);
    eq('LOGO 保存与上传/GC 共用房间锁', (src.match(/acquireFolderLock\('logos\/'/g) || []).length, 3);
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log('LOGO 配置保存成功才触发回收');
  {
    let handler, updateCb, scheduled = 0, releases = 0, updateErr = null;
    const lockBlock = slice('const _folderTails = new Map();', '// multer 实例全局单例');
    const acquire = new Function(lockBlock + '\nreturn acquireFolderLock;')();
    const db = { query(sql, args, cb) {
      if (sql.startsWith('SELECT')) return cb(null, [{ name: 'room', config: '{}' }]);
      updateCb = cb;
    } };
    const deps = {
      app: { put(p, fn) { handler = fn; } }, db,
      acquireFolderLock: (name, cb) => acquire(name, done => cb(() => { releases++; done(); })),
      normalizeRoomName: () => ({ name: 'room' }), roomConfigRev: () => 1,
      parseRoomConfig: JSON.parse, prepareRoomConfig: cfg => ({ cfg }),
      validateNewPresetRefs: (cfg, old, cb) => cb(null), guardPresetWrite: (res, work) => work(),
      logAction() {}, notifyRoomConfigChanged() {}, scheduleLogoGc: () => { scheduled++; },
      withTransaction() {}, queryConnection() {}
    };
    new Function(...Object.keys(deps), slice("app.put('/api/rooms/:id'", '// 【S-04b】 更新房间窗口配置') + '\nreturn null;')(...Object.values(deps));
    const res = response();
    handler({ params: { id: 'r1' }, body: { config: { logo: { url: '/uploads/logos/r1/logo-aaaaaaaaaaaa.mp4' } } } }, res);
    await tick();
    eq('保存未拿到 UPDATE 结果前不触发 GC', [scheduled, releases, res.responded], [0, 0, undefined]);
    updateCb(null, { affectedRows: 1 });
    eq('保存成功触发一次 GC 并释放房间锁', [scheduled, releases, res.body.success], [1, 1, true]);
    updateErr = new Error('update failed'); scheduled = 0; releases = 0;
    const failed = response();
    handler({ params: { id: 'r1' }, body: { config: {} } }, failed);
    await tick(); updateCb(updateErr);
    eq('PUT 失败不触发 GC 且释放房间锁', [scheduled, releases, failed.statusCode], [0, 1, 500]);
  }

  console.log('结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exitCode = fail ? 1 : 0;
})().catch(err => { console.error(err); process.exitCode = 1; });
