const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + g + '\n      want ' + w); }
}
function between(src, start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error('missing block ' + start);
  return src.slice(a, b);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function settle() { for (let i = 0; i < 30; i++) await tick(); }
function funcs(deps, block, result) {
  return new Function(...Object.keys(deps), block + '\nreturn ' + result + ';')(...Object.values(deps));
}
function response() {
  return { statusCode: 200, body: null, done: false, status(v) { this.statusCode = v; return this; }, json(v) { this.body = v; this.done = true; return this; } };
}
function loadRoute(method, start, end, responder, extra) {
  const calls = [], logs = [], events = [];
  const conn = { query(sql, params) {
    calls.push({ sql, params });
    try { return Promise.resolve(responder(sql, params, calls)); }
    catch (err) { return Promise.reject(err); }
  } };
  let handler;
  const register = (p, ...fns) => { handler = (req, res) => {
    let i = 0;
    const next = () => { const fn = fns[i++]; return fn ? fn(req, res, next) : undefined; };
    return next();
  }; };
  const deps = Object.assign({
    app: { [method]: register, get: register, post: register, delete: register },
    withVersionTransaction(work, done) {
      events.push('lock-start');
      conn.query('SELECT id FROM apk_version_state WHERE id = 1 FOR UPDATE', []).then(() => work(conn)).then(result => {
        events.push('commit');
        done(extra && extra.commitUncertain ? Object.assign(new Error('connection lost during COMMIT'), { commitUncertain: true }) : null, result);
      }, err => { events.push('rollback'); done(err); });
    },
    queryConnection: (c, sql, params) => c.query(sql, params),
    logAction: (...args) => logs.push(args),
    safeUnlink() {}, console: { log() {}, error() {} }
  }, extra || {});
  new Function(...Object.keys(deps), between(server, start, end) + '\nreturn null;')(...Object.values(deps));
  return { handler, calls, logs, events, conn };
}
async function invoke(route, req) {
  const res = response();
  route.handler(req, res);
  for (let i = 0; i < 40 && !res.done; i++) await tick();
  return res;
}

(async function () {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xvj-versions-'));
  function crc32(buffer) {
    let crc = 0xffffffff;
    for (const byte of buffer) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
    return (crc ^ 0xffffffff) >>> 0;
  }
  function makeApk(content, method) {
    method = method === undefined ? 8 : method;
    const name = Buffer.from('AndroidManifest.xml');
    const data = method === 8 ? zlib.deflateRawSync(content) : content;
    const crc = crc32(content), local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(content.length, 24); central.writeUInt16LE(name.length, 28);
    const directoryOffset = local.length + name.length + data.length, end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
    end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(directoryOffset, 16);
    return Buffer.concat([local, name, data, central, name, end]);
  }
  function makeAxml(packageName, versionName, versionCode, utf8 = true) {
    const strings = ['manifest', 'package', packageName, 'versionCode', 'versionName', versionName];
    const encoded = strings.map(s => {
      if (!utf8) return { length: s.length, data: Buffer.from(s, 'utf16le') };
      const bytes = Buffer.from(s, 'utf8');
      return { data: Buffer.concat([Buffer.from([bytes.length, bytes.length]), bytes, Buffer.from([0])]) };
    });
    const offsets = [];
    let cursor = 28 + strings.length * 4;
    for (const item of encoded) { offsets.push(cursor); cursor += utf8 ? item.data.length : 2 + item.data.length; }
    while (cursor % 4) { cursor++; }
    const pool = Buffer.alloc(cursor);
    pool.writeUInt16LE(1, 0); pool.writeUInt16LE(28, 2); pool.writeUInt32LE(cursor, 4);
    pool.writeUInt32LE(strings.length, 8); pool.writeUInt32LE(utf8 ? 0x100 : 0, 16); pool.writeUInt32LE(28 + strings.length * 4, 20);
    offsets.forEach((offset, i) => pool.writeUInt32LE(offset - (28 + strings.length * 4), 28 + i * 4));
    let dataAt = 28 + strings.length * 4;
    for (const item of encoded) {
      if (utf8) item.data.copy(pool, dataAt);
      else { pool.writeUInt16LE(item.length, dataAt); item.data.copy(pool, dataAt + 2); }
      dataAt += utf8 ? item.data.length : 2 + item.data.length;
    }
    const attrs = [
      [1, 0x03, 2], [3, 0x10, versionCode], [4, 0x03, 5]
    ];
    const startSize = 36 + attrs.length * 20, endSize = 24;
    const chunk = Buffer.alloc(startSize + endSize);
    chunk.writeUInt16LE(0x0102, 0); chunk.writeUInt16LE(16, 2); chunk.writeUInt32LE(startSize, 4);
    chunk.writeUInt32LE(0xffffffff, 16); chunk.writeUInt32LE(0, 20);
    chunk.writeUInt16LE(20, 24); chunk.writeUInt16LE(20, 26); chunk.writeUInt16LE(attrs.length, 28);
    attrs.forEach(([name, type, value], i) => {
      const o = 36 + i * 20;
      chunk.writeUInt32LE(0xffffffff, o); chunk.writeUInt32LE(name, o + 4); chunk.writeUInt32LE(0xffffffff, o + 8);
      chunk.writeUInt16LE(8, o + 12); chunk[o + 15] = type; chunk.writeUInt32LE(value, o + 16);
    });
    chunk.writeUInt16LE(0x0103, startSize); chunk.writeUInt16LE(16, startSize + 2); chunk.writeUInt32LE(endSize, startSize + 4);
    chunk.writeUInt32LE(0xffffffff, startSize + 16); chunk.writeUInt32LE(0, startSize + 20);
    const header = Buffer.alloc(8); header.writeUInt16LE(3, 0); header.writeUInt16LE(8, 2); header.writeUInt32LE(8 + pool.length + chunk.length, 4);
    return Buffer.concat([header, pool, chunk]);
  }
  const zip = makeApk(Buffer.from('<manifest package="xvj.test"/>'));
  const emptyZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(18), Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);
  const validPath = path.join(tmp, 'valid.apk');
  fs.writeFileSync(validPath, zip);
  const emptyPath = path.join(tmp, 'empty.apk'); fs.writeFileSync(emptyPath, '');
  const emptyZipPath = path.join(tmp, 'empty.zip.apk'); fs.writeFileSync(emptyZipPath, emptyZip);
  const textPath = path.join(tmp, 'text.apk'); fs.writeFileSync(textPath, 'not an apk');
  const truncatedPath = path.join(tmp, 'truncated.apk'); fs.writeFileSync(truncatedPath, zip.slice(0, -2));
  const badCommentPath = path.join(tmp, 'comment.apk');
  const badComment = Buffer.from(zip); badComment[badComment.length - 2] = 1; fs.writeFileSync(badCommentPath, badComment);
  const badCrcPath = path.join(tmp, 'crc.apk'); const badCrc = Buffer.from(zip); badCrc[badCrc.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16] ^= 1; fs.writeFileSync(badCrcPath, badCrc);
  const storedPath = path.join(tmp, 'stored.apk'); fs.writeFileSync(storedPath, makeApk(Buffer.from('<manifest package="xvj.stored"/>'), 0));
  const padMetaPath = path.join(tmp, 'pad-meta.apk'); fs.writeFileSync(padMetaPath, makeApk(makeAxml('com.xvj.pad', '0.1.18', 18)));
  const padMetaUtf16Path = path.join(tmp, 'pad-meta-utf16.apk'); fs.writeFileSync(padMetaUtf16Path, makeApk(makeAxml('com.xvj.pad', '0.1.18', 18, false)));

  console.log('安装包与上传配置');
  {
    const api = funcs({ fs, path, __dirname: tmp, zlib }, between(server, 'function apkLocalPath(', '// 上传APK'), '{apkLocalPath: apkLocalPath, validateApkFile: validateApkFile}');
    eq('含 AndroidManifest 的 APK 通过校验', await api.validateApkFile(validPath), true);
    eq('空文件拒绝', await api.validateApkFile(emptyPath), false);
    eq('空 ZIP 拒绝', await api.validateApkFile(emptyZipPath), false);
    eq('非 ZIP 文件拒绝', await api.validateApkFile(textPath), false);
    eq('截断 EOCD 拒绝', await api.validateApkFile(truncatedPath), false);
    eq('错误注释长度拒绝', await api.validateApkFile(badCommentPath), false);
    eq('Manifest CRC 损坏拒绝', await api.validateApkFile(badCrcPath), false);
    eq('未压缩 Manifest 合法 APK 通过', await api.validateApkFile(storedPath), true);
    eq('PAD APK 读出真实包名与版本', await api.validateApkFile(padMetaPath, true), {
      packageName: 'com.xvj.pad', versionName: '0.1.18', versionCode: 18
    });
    eq('UTF-16 字符串池同样读出 PAD 版本', await api.validateApkFile(padMetaUtf16Path, true), {
      packageName: 'com.xvj.pad', versionName: '0.1.18', versionCode: 18
    });
    eq('非 AXML Manifest 不冒充版本元数据', await api.validateApkFile(validPath, true), null);
    eq('路径穿越拒绝', api.apkLocalPath('/apk/../../server.js'), null);
    eq('非 APK 扩展名拒绝', api.apkLocalPath('/apk/x.txt'), null);
    let names = [], filterError;
    const config = funcs({ multer: Object.assign(o => o, { diskStorage: o => o }), uploadDir: tmp, crypto, Date: { now: () => 1 } }, between(server, 'const storage = multer.diskStorage', 'const uploadApk ='), '{storage: storage, upload: upload}');
    for (let i = 0; i < 20; i++) config.storage.filename({}, {}, (e, name) => names.push(name));
    config.upload.fileFilter({}, { originalname: 'x.apk' }, (e, ok) => filterError = e || ok);
    eq('同毫秒随机文件名不碰撞', new Set(names).size, 20);
    eq('APK 扩展名放行', filterError, true);
    config.upload.fileFilter({}, { originalname: 'x.exe' }, e => filterError = e);
    eq('非 APK 扩展名拒绝', filterError.message, '只能上传 APK 文件');
    eq('上传大小上限 200MB', config.upload.limits.fileSize, 200 * 1024 * 1024);
  }

  console.log('版本上传边界');
  const uploadStart = "app.post('/api/versions/upload'", uploadEnd = '// 【S-12d】';
  function uploadRoute(opts) {
    opts = opts || {};
    const removed = [];
    const extras = Object.assign({
      uploadApk: (req, res, next) => next(),
      validateApkFile: async () => opts.valid !== false,
      fileMd5: async () => { if (opts.md5Error) throw opts.md5Error; return 'abc123'; },
      safeUnlink: p => removed.push(p)
    }, opts.extra);
    if (opts.commitUncertain) extras.commitUncertain = true;
    const route = loadRoute('post', uploadStart, uploadEnd, (sql, params) => {
      if (sql.includes('SELECT id, version FROM apk_versions')) return opts.duplicate ? [{ id: 8, version: '338' }] : [];
      if (sql.includes('SELECT version_code FROM apk_versions')) return [{ version_code: opts.currentCode === undefined ? 339 : opts.currentCode }];
      if (sql.includes('INSERT INTO apk_versions')) {
        if (opts.insertError) throw opts.insertError;
        return { insertId: 9 };
      }
      return {};
    }, extras);
    route.removed = removed;
    return route;
  }
  const file = () => ({ path: '/tmp/upload.apk', filename: 'random.apk', size: 123 });
  {
    for (const value of ['0', '-1', '1abc', '1.5', '2147483648']) {
      const route = uploadRoute();
      const res = await invoke(route, { file: file(), body: { version: '340', version_code: value } });
      eq('非法版本码拒绝 ' + value, [res.statusCode, route.removed.length], [400, 1]);
    }
    const route = uploadRoute();
    const res = await invoke(route, { file: file(), body: { version: 'x'.repeat(51), version_code: '340' } });
    eq('超长版本名拒绝并清理文件', [res.statusCode, route.removed.length], [400, 1]);
    const badLog = uploadRoute();
    const logRes = await invoke(badLog, { file: file(), body: { version: '340', version_code: '340', changelog: '中'.repeat(21846) } });
    eq('超长更新日志按 UTF-8 字节拒绝', [logRes.statusCode, badLog.removed.length], [400, 1]);
  }
  {
    const route = uploadRoute({ valid: false });
    const res = await invoke(route, { file: file(), body: { version: '340', version_code: '340' } });
    eq('损坏 APK 不入库并清理', [res.statusCode, route.calls.length, route.removed.length], [400, 0, 1]);
    const md5Route = uploadRoute({ md5Error: new Error('read failed') });
    const md5Res = await invoke(md5Route, { file: file(), body: { version: '340', version_code: '340' } });
    eq('MD5 失败不入库并清理', [md5Res.statusCode, md5Route.calls.length, md5Route.removed.length], [500, 0, 1]);
  }
  {
    const route = uploadRoute({ duplicate: true });
    const res = await invoke(route, { file: file(), body: { version: ' 340 ', version_code: '340' } });
    eq('重复版本码返回 409', [res.statusCode, route.removed.length, route.logs.length], [409, 1, 0]);
    eq('上传先获取版本写锁', route.calls[0].sql, 'SELECT id FROM apk_version_state WHERE id = 1 FOR UPDATE');
    const unique = uploadRoute({ insertError: Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' }) });
    const uniqueRes = await invoke(unique, { file: file(), body: { version: '340', version_code: '340' } });
    eq('唯一键竞争返回 409 且回滚', [uniqueRes.statusCode, unique.events.includes('rollback'), unique.removed.length], [409, true, 1]);
  }
  {
    const high = uploadRoute();
    const res = await invoke(high, { file: file(), body: { version: ' 340 ', version_code: '340', changelog: 'ok' } });
    eq('高版本上传成功并规范版本名', [res.statusCode, res.body.is_latest], [200, true]);
    eq('高版本事务内先清旧最新版', high.calls.some(x => x.sql === 'UPDATE apk_versions SET is_latest = 0'), true);
    eq('高版本事务内提升新版', high.calls.some(x => x.sql.includes('SET is_latest = 1 WHERE id')), true);
    eq('成功后记上传审计', [high.logs.length, high.events.includes('commit')], [1, true]);
    const low = uploadRoute({ currentCode: 341 });
    const lowRes = await invoke(low, { file: file(), body: { version: '340', version_code: '340' } });
    eq('低版本上传不改变最新版', [lowRes.body.is_latest, low.calls.some(x => x.sql.includes('SET is_latest'))], [false, false]);
  }
  {
    const reconciled = uploadRoute({ commitUncertain: true, extra: {
      db: { query(sql, args, cb) { cb(null, [{ id: 9, version: '340', version_code: 340, filepath: '/apk/random.apk', md5: 'abc123', is_latest: 1 }]); } }
    } });
    const res = await invoke(reconciled, { file: file(), body: { version: '340', version_code: '340' } });
    eq('COMMIT 状态不明但对账成功时按成功返回', [res.statusCode, res.body.id, reconciled.removed.length, reconciled.logs.length], [200, 9, 0, 1]);
    const unknown = uploadRoute({ commitUncertain: true, extra: {
      db: { query(sql, args, cb) { cb(null, []); } }
    } });
    const unknownRes = await invoke(unknown, { file: file(), body: { version: '340', version_code: '340' } });
    eq('COMMIT 状态不明且查不到时保留文件', [unknownRes.statusCode, unknown.removed.length], [500, 0]);
  }

  console.log('删除、文件就绪与延迟回收');
  {
    const scheduled = [];
    const route = loadRoute('delete', "app.delete('/api/versions/:id'", '// 【S-12e】', sql => {
      if (sql.includes('SELECT filepath, is_latest')) return [{ filepath: '/apk/old.apk', is_latest: 1 }];
      return {};
    }, { scheduleApkFileCleanup: p => scheduled.push(p) });
    const res = await invoke(route, { params: { id: '22' } });
    eq('最新版禁止删除', [res.statusCode, scheduled.length, route.logs.length], [409, 0, 0]);
    const missing = loadRoute('delete', "app.delete('/api/versions/:id'", '// 【S-12e】', () => [], { scheduleApkFileCleanup() {} });
    eq('不存在版本返回 404', (await invoke(missing, { params: { id: '404' } })).statusCode, 404);
    const removed = loadRoute('delete', "app.delete('/api/versions/:id'", '// 【S-12e】', (sql, params, calls) => {
      if (sql.includes('SELECT filepath')) return [{ filepath: '/apk/old.apk', is_latest: 0 }];
      if (sql.startsWith('DELETE')) { if (calls.filter(x => x.sql.startsWith('DELETE')).length === 1) throw new Error('delete failed'); }
      return {};
    }, { scheduleApkFileCleanup() { throw new Error('must not schedule'); } });
    const failed = await invoke(removed, { params: { id: '22' } });
    eq('删除失败不排延迟清理不记审计', [failed.statusCode, removed.logs.length, removed.events.includes('rollback')], [500, 0, true]);
    const ok = loadRoute('delete', "app.delete('/api/versions/:id'", '// 【S-12e】', sql => sql.includes('SELECT filepath') ? [{ filepath: '/apk/old.apk', is_latest: 0 }] : {}, { scheduleApkFileCleanup: p => scheduled.push(p) });
    eq('旧版本删除成功', (await invoke(ok, { params: { id: '22' } })).statusCode, 200);
    eq('删除成功后延迟回收对应文件', scheduled, ['/apk/old.apk']);
  }
  {
    let timerFn, dbRows = [{ n: 0 }], dbError, removed = [];
    const api = funcs({ apkLocalPath: p => p === '/apk/old.apk' ? validPath : null, setTimeout: fn => { timerFn = fn; return { unref() {} }; },
      db: { query(sql, args, cb) { cb(dbError, dbRows); } }, safeUnlink: p => removed.push(p), console: { error() {} } },
      between(server, 'function scheduleApkFileCleanup(', '// 上传APK'), '{scheduleApkFileCleanup: scheduleApkFileCleanup}');
    api.scheduleApkFileCleanup('../x');
    eq('非法路径不注册清理且不碰文件', [timerFn, removed], [undefined, []]);
    api.scheduleApkFileCleanup('/apk/old.apk'); dbRows = [{ n: 1 }]; timerFn();
    eq('仍有数据库引用时不删文件', removed, []);
    dbRows = [{ n: 0 }]; dbError = new Error('db down'); timerFn();
    eq('清理前查引用失败时不删文件', removed, []);
    dbError = null; timerFn();
    eq('无引用时只删映射文件', removed, [validPath]);
    let readyError;
    const ensure = funcs({ apkLocalPath: () => validPath, validateApkFile: async () => true, fileMd5: async () => 'newmd5',
      db: { query(sql, args, cb) { cb(null); } }, console: { error() {} } }, between(server, 'async function ensureApkReady(', 'function withVersionTransaction('), '{ensureApkReady: ensureApkReady}');
    const row = { id: 22, filepath: '/apk/old.apk', filename: 'old.apk', md5: '' };
    eq('旧记录懒计算 MD5 后放行', (await ensure.ensureApkReady(row)).md5, 'newmd5');
    try { await funcs({ apkLocalPath: () => null }, between(server, 'async function ensureApkReady(', 'function withVersionTransaction('), '{ensureApkReady: ensureApkReady}').ensureApkReady({ filepath: '../x' }); }
    catch (e) { readyError = e; }
    eq('非法安装包路径返回 503', readyError.status, 503);
  }
  {
    const route = loadRoute('get', "app.get('/api/version/latest'", 'function apkLocalPath(', () => [{ id: 23, filepath: '/apk/new.apk' }], {
      db: { query(sql, cb) { cb(null, [{ id: 23, filepath: '/apk/new.apk' }]); } },
      ensureApkReady: async () => { throw Object.assign(new Error('missing'), { status: 503 }); }
    });
    const res = response();
    route.handler({}, res); await settle();
    eq('最新版安装包缺失返回 503', [res.statusCode, res.body.error], [503, 'missing']);
  }

  console.log('数据库初始化门禁');
  {
    let txnCalls = 0, gateError;
    const api = funcs({ dbReady: false, dbInitError: 'DDL failed', withTransaction() { txnCalls++; }, queryConnection: () => [] },
      between(server, 'function withVersionTransaction(', 'function pubMqttAck('), '{withVersionTransaction: withVersionTransaction}');
    api.withVersionTransaction(async () => ({}), err => { gateError = err; });
    eq('数据库未就绪时不进入事务并返回 503', [txnCalls, gateError.status, gateError.message], [0, 503, 'DDL failed']);
    const deleteRoute = loadRoute('delete', "app.delete('/api/versions/:id'", '// 【S-12e】', () => [], {
      withVersionTransaction(work, done) { done(Object.assign(new Error('not ready'), { status: 503 })); }
    });
    const res = await invoke(deleteRoute, { params: { id: '22' } });
    eq('删除接口透传数据库 503', res.statusCode, 503);
  }

  console.log('MQTT 推送与版本上报');
  {
    const pubs = [];
    const api = funcs({ APK_DOWNLOAD_BASE: 'https://example.test', mqttClient: { connected: true, publish(topic, payload, opts, cb) { pubs.push({ topic, payload: JSON.parse(payload), opts }); cb(null); } } },
      between(server, 'function pubMqttAck(', 'function scheduleApkFileCleanup('), '{publishApkUpdate: publishApkUpdate}');
    await api.publishApkUpdate({ id: 'dev1', fingerprint: 'fp1' }, { version: '339', version_code: 339, md5: 'abc', filepath: '/apk/a.apk' });
    eq('按规范 ID 与指纹双发', pubs.map(x => x.topic), ['xvj/device/dev1/command', 'xvj/device/fp1/command']);
    eq('OTA 使用 QoS1', pubs.map(x => x.opts), [{ qos: 1 }, { qos: 1 }]);
    pubs.length = 0;
    await api.publishApkUpdate({ id: 'dev1', fingerprint: 'dev1' }, { version: '339', version_code: 339, md5: 'abc', filepath: '/apk/a.apk' });
    eq('相同 MQTT 标识去重', pubs.length, 1);
    const failed = funcs({ APK_DOWNLOAD_BASE: 'https://example.test', mqttClient: { connected: true, publish(t, p, o, cb) { cb(new Error('broker down')); } } },
      between(server, 'function pubMqttAck(', 'function scheduleApkFileCleanup('), '{publishApkUpdate: publishApkUpdate}');
    try { await failed.publishApkUpdate({ id: 'dev1' }, { version: '339', version_code: 339, md5: 'abc', filepath: '/apk/a.apk' }); }
    catch (e) { eq('MQTT 失败向上传递', e.message, 'broker down'); }
    let queued = 0, offlineError;
    const offline = funcs({ APK_DOWNLOAD_BASE: 'https://example.test', mqttClient: { connected: false, publish() { queued++; } } },
      between(server, 'function pubMqttAck(', 'function scheduleApkFileCleanup('), '{publishApkUpdate: publishApkUpdate}');
    try { await offline.publishApkUpdate({ id: 'dev1' }, { version: '339', version_code: 339, md5: 'abc', filepath: '/apk/a.apk' }); }
    catch (e) { offlineError = e; }
    eq('MQTT 明确断线时不入队', [queued, offlineError.message], [0, 'MQTT 未连接，未放入发送队列']);
  }
  {
    const route = loadRoute('post', "app.post('/api/devices/:id/push-update'", "app.post('/api/versions/:id/push-to-all'", sql => {
      if (sql.includes('FROM apk_versions')) return [{ id: 23, version: '339', version_code: 339, md5: 'abc', filepath: '/apk/a.apk' }];
      if (sql.includes('FROM devices')) return [];
      return {};
    }, { ensureApkReady: async x => x, publishApkUpdate: async () => {} });
    const res = await invoke(route, { params: { id: 'unauthorized' } });
    eq('未授权设备不能推送', [res.statusCode, route.logs.length], [404, 0]);
    const mqttRoute = loadRoute('post', "app.post('/api/devices/:id/push-update'", "app.post('/api/versions/:id/push-to-all'", sql => {
      if (sql.includes('FROM apk_versions')) return [{ id: 23, version: '339', version_code: 339, md5: 'abc', filepath: '/apk/a.apk' }];
      if (sql.includes('FROM devices')) return [{ id: 'dev1', fingerprint: 'fp1' }];
      return {};
    }, { ensureApkReady: async x => x, publishApkUpdate: async () => { throw new Error('offline'); } });
    const mqttRes = await invoke(mqttRoute, { params: { id: 'dev1' } });
    eq('单推 MQTT 失败返回 502 且不记成功审计', [mqttRes.statusCode, mqttRoute.logs.length], [502, 0]);
  }
  {
    function allRoute(devices, failIds) {
      return loadRoute('post', "app.post('/api/versions/:id/push-to-all'", '// 操作日志接口', sql => {
        if (sql.includes('FROM apk_versions')) return [{ id: 23, version: '339', version_code: 339, md5: 'abc', filepath: '/apk/a.apk' }];
        if (sql.includes('FROM devices')) return devices;
        return {};
      }, { ensureApkReady: async x => x, publishApkUpdate: async d => { if ((failIds || []).includes(d.id)) throw new Error('offline'); } });
    }
    const partial = allRoute([{ id: 'a' }, { id: 'b' }], ['b']);
    const partialRes = await invoke(partial, { params: { id: '23' } });
    eq('群推部分失败如实计数', [partialRes.statusCode, partialRes.body.pushed, partialRes.body.failed], [200, 1, 1]);
    const all = allRoute([{ id: 'a' }], ['a']);
    const allRes = await invoke(all, { params: { id: '23' } });
    eq('群推全部失败返回 502', [allRes.statusCode, allRes.body.pushed, allRes.body.failed], [502, 0, 1]);
    const none = allRoute([]);
    eq('无授权设备群推返回零台', (await invoke(none, { params: { id: '23' } })).body.pushed, 0);
  }
  {
    let normalized = '', sql = '', sqlArgs;
    const api = funcs({ resolveDeviceId: (id, cb) => { normalized = id; cb('canonical'); }, db: { query(s, args, cb) { sql = s; sqlArgs = args; cb(null); } } },
      between(server, 'function upsertDeviceVersion(', 'function reportDeviceVersion('), '{upsertDeviceVersion: upsertDeviceVersion}');
    await new Promise(resolve => api.upsertDeviceVersion('fingerprint', '339', 339, resolve));
    eq('HTTP/MQTT 版本上报先归一设备 ID', normalized, 'fingerprint');
    eq('版本 SQL 使用规范 ID 且禁止降级', [sql.includes('GREATEST'), sqlArgs[0]], [true, 'canonical']);
    const route = loadRoute('post', "app.post('/api/device/version'", "app.get('/api/device/versions'", () => [], {
      isSafeDeviceId: () => true, upsertDeviceVersion: (id, name, code, cb) => { normalized = [id, name, code]; cb(null); }, clampStr: (v, n) => String(v).slice(0, n)
    });
    const res = await invoke(route, { body: { device_id: 'dev1', version: '339', version_code: '339' } });
    eq('HTTP 版本上报使用统一入口', [res.statusCode, normalized], [200, ['dev1', '339', 339]]);
  }

  console.log('版本页前端竞态与忙态');
  {
    const pending = new Map(), nodes = { vl: { innerHTML: '' }, dev: { innerHTML: '' } };
    const s = { p: 'versions' };
    const env = { s, _lvSeq: 0, _lvdSeq: 0, document: { getElementById: id => nodes[id] }, apiGet: url => { const d = deferred(); if (!pending.has(url)) pending.set(url, []); pending.get(url).push(d); return d.promise; },
      asList: x => x, esc: String, escA: String, escJsA: String, fmtBytes: () => '1 MB', console };
    const api = funcs(env, between(html, 'async function lv()', 'async function uv()'), '{lv: lv, lvd: lvd}');
    const oldList = api.lv(); const newList = api.lv();
    pending.get('/api/versions').shift().resolve([{ id: 1, version: 'old' }]); await oldList;
    pending.get('/api/versions').shift().resolve([{ id: 2, version: 'new', is_latest: 1 }]); await newList;
    eq('旧版本列表响应不覆盖新列表', nodes.vl.innerHTML.includes('vold'), false);
    eq('最新版删除按钮禁用', /data-vdelete="2"[^>]* disabled/.test(nodes.vl.innerHTML), true);
    s._versionDeleting = 1;
    const deletingList = api.lv();
    pending.get('/api/versions').shift().resolve([{ id: 1, version: 'old' }, { id: 2, version: 'new', is_latest: 1 }]);
    await deletingList;
    eq('旧版删除中显示正确提示', /data-vdelete="1"[^>]* disabled title="删除中…"/.test(nodes.vl.innerHTML), true);
    s._versionDeleting = null;
    const oldDevices = api.lvd(); s.p = 'materials';
    pending.get('/api/device/versions').shift().resolve([{ id: 'late' }]); await oldDevices;
    eq('离开版本页后设备响应不回写', nodes.dev.innerHTML, '');
  }
  {
    const nodes = { uvBtn: { textContent: '上传APK' }, vcode: { value: '340' }, vcode2: { value: '340' }, vchangelog: { value: '' }, vfile: { files: [{ name: 'a.apk' }], value: 'a.apk' } };
    const gate = deferred(); let uploads = 0, alerts = [];
    const env = { s: {}, document: { getElementById: id => nodes[id] }, FormData: class { append() {} }, alert: x => alerts.push(x),
      apiCall: () => { uploads++; return gate.promise; }, lv: async () => {} };
    const api = funcs(env, between(html, 'async function uv()', 'async function dv(id)'), '{uv: uv}');
    const a = api.uv(), b = api.uv();
    eq('上传中禁用按钮', nodes.uvBtn.disabled, true);
    gate.resolve({ md5: 'abc' }); await Promise.all([a, b]);
    eq('连续点击只上传一次', uploads, 1);
    eq('上传完成恢复按钮并清文件', [nodes.uvBtn.disabled, nodes.vfile.value], [false, '']);
  }
  {
    const gate = deferred(); let calls = 0;
    const btn = { style: {} }, s = {};
    const env = { s, document: { querySelector: () => btn }, escA: String, confirm: () => true, alert() {}, apiCall: () => { calls++; return gate.promise; }, lv: async () => {} };
    const api = funcs(env, between(html, 'async function dv(id)', '// 【F-04c】'), '{dv: dv}');
    const a = api.dv(22), b = api.dv(22);
    gate.resolve({}); await Promise.all([a, b]);
    eq('连续点击只删除一次', [calls, s._versionDeleting], [1, null]);
  }
  {
    const gate = deferred(); let calls = 0, confirms = [];
    const env = { s: {}, document: { querySelector: () => ({ style: {} }) }, escA: String, confirm: x => { confirms.push(x); return true; }, alert() {}, apiCall: () => { calls++; return gate.promise; }, lvd: async () => {}, lv: async () => {} };
    const push = funcs(env, between(html, 'async function pushUpdate(deviceId)', 'async function pushVersionToAll(versionId)'), '{pushUpdate: pushUpdate}');
    const a = push.pushUpdate('dev1'), b = push.pushUpdate('dev1'); gate.resolve({}); await Promise.all([a, b]);
    eq('连续点击只推送一台设备一次', [calls, env.s._devicePushing], [1, null]);
    const group = funcs(env, between(html, 'async function pushVersionToAll(versionId)', '// 【F-10】'), '{pushVersionToAll: pushVersionToAll}');    const c = group.pushVersionToAll(23), d = group.pushVersionToAll(23); gate.resolve({ version: '339', pushed: 2, failed: 1 }); await Promise.all([c, d]);
    eq('群推确认文案匹配已授权范围', confirms[0].includes('所有已授权设备'), true);
    eq('连续点击只群推一次', [calls, env.s._versionPushing], [2, null]);
  }
  eq('版本页设备版本每 30 秒轮询', html.includes("s.versionPollInterval = setInterval(lvd, 30000)"), true);
  eq('切页清理版本轮询', html.includes("clearInterval(s.versionPollInterval); s.versionPollInterval = null"), true);
  eq('版本请求序号在首次 sp 前初始化', html.indexOf('var _lvSeq = 0, _lvdSeq = 0;') < html.indexOf('sp(s.p, true);'), true);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
