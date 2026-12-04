// 一次性自检：店级文件夹名字（folder_names）。
// 三条口径必须钉住：① 名字只用于显示，寻址仍按 01~30 编号；② 按门店存一份，改一次全店同步、
// 新建房间自动继承（所以绝不往 rooms.config 里复制）；③ A/B 幕共用（主键只有 store_name + 裸编号）。
const fs = require('fs');
const path = require('path');
const serverSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
const uiSrc = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + g + '\n      want ' + w); }
}
function slice(src, start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('未找到测试区块: ' + start);
  return src.slice(a, b);
}
function fakeRes() {
  const out = { statusCode: 200 };
  out.status = c => { out.statusCode = c; return out; };
  out.json = b => { out.body = b; return out; };
  return out;
}
// 按 SQL 前缀分派回包，其余调用一律回空
function fakeDb(handlers) {
  const calls = [];
  return {
    calls,
    query(sql, args, cb) {
      if (typeof args === 'function') { cb = args; args = []; }
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), args });
      const hit = Object.keys(handlers).find(k => sql.indexOf(k) >= 0);
      const rows = hit ? handlers[hit] : [];
      const err = hit && handlers.__err ? handlers.__err : null;
      if (cb) cb(err, rows);
    }
  };
}

(async function () {
  console.log('建表：店级、主键不含幕');
  const ddl = slice(serverSrc, 'CREATE TABLE IF NOT EXISTS folder_names', 'operation_logs');
  eq('建表列齐全', [/store_name VARCHAR\(100\) NOT NULL/, /folder VARCHAR\(10\) NOT NULL/, /name VARCHAR\(64\) NOT NULL/].filter(re => re.test(ddl)).length, 3);
  eq('主键 = (store_name, folder)，A/B 幕天然共用一个名字', /PRIMARY KEY \(store_name, folder\)/.test(ddl), true);
  eq('主键里没有 scene/幕 列', /scene/i.test(ddl), false);

  console.log('入参归一');
  const norm = slice(serverSrc, 'const FOLDER_NUM_RE', "app.get('/api/folder-names'");
  const api = new Function(norm + '\nreturn {normalizeFolderNum, normalizeFolderName, normalizeFolderStore};')();
  eq('01~35 原样收下', ['01', '09', '10', '30', '31', '35'].map(api.normalizeFolderNum), ['01', '09', '10', '30', '31', '35']);
  eq('裸数字补零（PAD 传 30 也是同一格）', ['1', '9', '30', '31', '35'].map(api.normalizeFolderNum), ['01', '09', '30', '31', '35']);
  eq('00/36/99/字母/空一律拒', ['00', '36', '99', 'A1', ''].map(api.normalizeFolderNum), [null, null, null, null, null]);
  eq('名字去首尾空白', api.normalizeFolderName('  K歌  '), { name: 'K歌' });
  eq('空名字 = 清除（回到裸编号）', api.normalizeFolderName('   '), { name: '' });
  eq('换行/控制符折成空格', api.normalizeFolderName('a\nb\tc'), { name: 'a b c' });
  eq('超长单独回话术，不当成空', api.normalizeFolderName('一'.repeat(25)), { error: '名字最长 24 字' });
  eq('非字符串回话术', api.normalizeFolderName(123), { error: 'name 必须是字符串' });
  eq('门店名空必须拒（否则会存进一个没人查的空桶）', api.normalizeFolderStore(''), { error: 'need store_name' });
  eq('门店名长度对齐 stores.name', api.normalizeFolderStore('店'.repeat(101)), { error: 'store_name 最长 100 字' });

  console.log('管理台读写路由');
  const adminBlock = slice(serverSrc, "app.get('/api/folder-names'", '// ==================== 素材同步 v2');
  // 每个用例一份独立 db / 独立 handler（闭包绑的 db 必须跟着用例走）
  function loadAdmin(db) {
    let get, put;
    const app = {
      get: (p, fn) => { if (p === '/api/folder-names') get = fn; },
      put: (p, fn) => { if (p === '/api/folder-names') put = fn; }
    };
    new Function('app', 'db', 'logAction', norm + adminBlock)(app, db, () => {});
    return { get, put };
  }
  {
    const db = fakeDb({ 'SELECT folder, name FROM folder_names': [{ folder: '01', name: 'K歌' }, { folder: '02', name: '抒情' }] });
    const res = fakeRes();
    loadAdmin(db).get({ query: { store_name: '鲸落' } }, res);
    eq('GET 回 {store_name, names}，只含已命名的格子', res.body, { store_name: '鲸落', names: { '01': 'K歌', '02': '抒情' } });
    eq('GET 按门店查', db.calls[0].sql, 'SELECT folder, name FROM folder_names WHERE store_name = ?');
    eq('GET 参数化，不拼 SQL', db.calls[0].args, ['鲸落']);
    const bad = fakeRes();
    loadAdmin(db).get({ query: {} }, bad);
    eq('GET 缺门店回 400', [bad.statusCode, bad.body.error], [400, 'need store_name']);
  }
  {
    const db = fakeDb({});
    const res = fakeRes();
    loadAdmin(db).put({ body: { store_name: '鲸落', folder: '3', name: '热场' } }, res);
    eq('PUT 补零后 UPSERT 一行', db.calls[0].sql, 'INSERT INTO folder_names (store_name, folder, name) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE name = ?');
    eq('PUT 参数 = 门店 + 编号 + 名字', db.calls[0].args, ['鲸落', '03', '热场', '热场']);
    eq('PUT 回写入结果', [res.statusCode, res.body], [200, { success: true, store_name: '鲸落', folder: '03', name: '热场' }]);
  }
  {
    const db = fakeDb({});
    const res = fakeRes();
    loadAdmin(db).put({ body: { store_name: '鲸落', folder: '03', name: '' } }, res);
    eq('空名字走 DELETE（清除，不是留一行空串）', db.calls[0].sql, 'DELETE FROM folder_names WHERE store_name = ? AND folder = ?');
    eq('DELETE 参数', db.calls[0].args, ['鲸落', '03']);
    eq('清除后回空名字', res.body.name, '');
  }
  {
    const db = fakeDb({});
    const res = fakeRes();
    loadAdmin(db).put({ body: { store_name: '鲸落', folder: '36', name: '越界' } }, res);
    eq('编号越界回 400 且不落库', [res.statusCode, res.body.error, db.calls.length], [400, 'folder 只能是 01~35', 0]);
  }
  {
    const db = fakeDb({});
    const res = fakeRes();
    loadAdmin(db).put({ body: { store_name: '鲸落', folder: '31', name: 'MV' } }, res);
    eq('派对曲库 31=MTV 可存名（放行进 01~35）', [res.statusCode, db.calls.length], [200, 1]);
  }

  console.log('PAD 读取路由');
  const padBlock = slice(serverSrc, "app.get('/api/pad/folders'", "app.get('/api/pad/song'");
  // 每个用例一份独立 db：handler 闭包绑的 db 必须跟着用例走，否则后一个用例会读到前一个的假数据
  function loadPadRoute(db) {
    let h;
    const app = { get: (p, fn) => { if (p === '/api/pad/folders') h = fn; } };
    new Function('app', 'db', 'padTokenOf', 'padTokenHash', padBlock)(app, db, req => req.__token, t => 'h_' + t);
    return h;
  }
  {
    const db = fakeDb({
      'FROM room_pads p JOIN rooms r': [{ store_name: '鲸落' }],
      'SELECT folder, name FROM folder_names': [{ folder: '01', name: 'K歌' }, { folder: '07', name: '求婚' }]
    });
    const padRoute = loadPadRoute(db);
    const noToken = fakeRes();
    padRoute({ __token: '' }, noToken);
    eq('无 token 回 401', [noToken.statusCode, noToken.body.code], [401, 'PAD_UNAUTHORIZED']);
    const ok = fakeRes();
    padRoute({ __token: 't1' }, ok);
    eq('按 PAD token → 房间门店 → 名字', ok.body, { store_name: '鲸落', names: { '01': 'K歌', '07': '求婚' } });
    eq('token 走哈希比对，不查明文', db.calls[0].sql.indexOf('p.token_hash = ?') > 0, true);
    eq('只读名字，不带素材/寻址信息', db.calls.length, 2);
  }
  {
    const db = fakeDb({ 'FROM room_pads p JOIN rooms r': [], 'SELECT folder, name FROM folder_names': [] });
    const res = fakeRes();
    loadPadRoute(db)({ __token: 'gone' }, res);
    eq('PAD 被解绑回 401 PAD_REVOKED', [res.statusCode, res.body.code], [401, 'PAD_REVOKED']);
  }
  {
    const db = fakeDb({ 'FROM room_pads p JOIN rooms r': [{ store_name: '' }], 'SELECT folder, name FROM folder_names': [{ folder: '01', name: '脏数据' }] });
    const res = fakeRes();
    loadPadRoute(db)({ __token: 't2' }, res);
    eq('房间没有门店 → 空名字，不去查全局桶', [res.body, db.calls.length], [{ store_name: '', names: {} }, 1]);
  }
  {
    const v2 = serverSrc.indexOf("app.get('/api/room-materials-v2");
    const v2End = serverSrc.indexOf('\napp.', v2 + 10);
    eq('PAD 名字不进 room-materials-v2（消费方按目录键遍历，多一个非数组键会打挂）',
      serverSrc.slice(v2, v2End).indexOf('folder_names') < 0, true);
  }

  console.log('前端：标签条与改名');
  const uiBlock = slice(uiSrc, '/**\n * 工作台 01~35 标签条', 'function rmDevice()');
  function uiEnv(opts) {
    opts = opts || {};
    const state = { f: '01', rf: 'room_1', _folderNamesStore: '', folderNames: {}, _wbSceneFM: opts.sceneFM || {}, rooms: opts.rooms || [{ id: 'room_1', store_name: '鲸落' }] };
    const tabsEl = { id: 'wbTabs', innerHTML: '' };
    const puts = [];
    const env = {
      s: state, puts, tabsEl, alerts: [],
      esc: v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      escJsA: v => String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/'/g, "\\'"),
      _materialIds: v => Array.isArray(v) ? v : (v ? [v] : []),
      apiGet: url => { env.apiCalls.push(url); const impl = env._api || (opts.api ? () => opts.api(url) : () => ({ store_name: '鲸落', names: {} })); return Promise.resolve(impl(url)); },
      fetch: (url, init) => { puts.push({ url, init }); return Promise.resolve(opts.fetch ? opts.fetch() : { ok: true, status: 200, json: () => Promise.resolve(JSON.parse(init.body)) }); },
      inputModal: (title, ph, dflt, cb) => { env.modal = { title, ph, dflt }; cb(opts.input === undefined ? 'K歌' : opts.input); },
      alert: m => env.alerts.push(m),
      document: {
        getElementById: id => (id === 'wbTabs' ? tabsEl : null),
        addEventListener: (t, fn) => { if (t === 'mousedown') env.dblH = fn; }
      },
      encodeURIComponent, Promise, JSON
    };
    env.apiCalls = [];
    const api2 = new Function('s', 'esc', 'escJsA', '_materialIds', 'apiGet', 'fetch', 'inputModal', 'alert', 'document', 'encodeURIComponent', 'asObj',
      uiBlock + '\nreturn {_wbFolderTabsInner, _refreshWbTabs, loadFolderNames, rfn};')(
      env.s, env.esc, env.escJsA, env._materialIds, env.apiGet, env.fetch, env.inputModal, env.alert, env.document, encodeURIComponent,
      v => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {});
    return Object.assign(env, api2);
  }
  {
    const e = uiEnv({ sceneFM: { '01': ['m1', 'm2'], '02': [] } });
    e.s.folderNames = { '01': 'K歌', '02': '抒情' };
    const html = e._wbFolderTabsInner();
    eq('01 渲染成 编号 + 名字 + 映射数', /<span class="tab-n">01<\/span><span class="tab-f"[^>]*>K歌<\/span><span class="tab-d">2<\/span>/.test(html), true);
    eq('没名字的格子在名字行留空位（+ 只留给映射数，别出现两个 +）', /<span class="tab-n">03<\/span><span class="tab-f"[^>]*>[\s\u00a0]*<\/span>/.test(html) && html.indexOf('<span class="tab-f"[^>]*>+</span>') < 0, true);
    eq('35 个标签一个不少（01~30 通用 + 31~35 曲库五夹，副屏窗按格子名跳过会连坐漏建）', (html.match(/class="tab /g) || []).length, 35);
    eq('派对曲库 31~35 无店级名时兜底显示五大板块名',
      [['31', 'MTV'], ['32', '前场'], ['33', '中场'], ['34', '后场'], ['35', '定制']].every(function (pair) {
        return new RegExp('<span class="tab-n">' + pair[0] + '<\\/span><span class="tab-f"[^>]*>' + pair[1] + '<\\/span>').test(html);
      }), true);
    eq('名字仍然过 esc（备注当年就是漏了 esc 留了个存储型 XSS）', /esc\(nm \|\| '/.test(uiBlock), true);
    eq('整块标签带 data-folder（双击委托靠它拿编号）', /class="tab '[^>]*data-folder="' \+ f \+ '"/.test(uiBlock), true);
    eq('标签内不再单独绑双击（整块统一入口）', /<span class="tab[^>]*ondblclick|class="tab '[^>]*ondblclick/.test(uiBlock), false);
    eq('整块标签带改名字提示', /class="tab '[^>]*title="双击整块改名/.test(uiBlock), true);
    eq('双击监听挂在 document 的 mousedown 上（第一下点击会重绘，dblclick 会被浏览器吞掉）', /document\.addEventListener\('mousedown'/.test(uiBlock), true);
    e.s.folderNames = { '01': '<img src=x onerror=1>' };
    eq('尖括号被转义', e._wbFolderTabsInner().indexOf('&lt;img') > 0, true);
  }
  {
    const e = uiEnv({ input: '热场' });
    eq('双击监听已注册到 document', typeof e.dblH, 'function');
    let prevented = false;
    e.dblH({ detail: 2, target: { closest: () => ({ getAttribute: () => '03' }) }, stopPropagation: () => {}, preventDefault: () => { prevented = true; } });
    eq('第二下按下（detail=2）→ 打开 03 改名弹窗（门店取房间）', [e.modal && e.modal.title, prevented], ['文件夹 03 名字 · 鲸落', true]);
    e.modal = null;
    e.dblH({ detail: 2, target: { closest: () => null } });
    eq('双击标签条外不弹窗', e.modal, null);
    e.dblH({ detail: 1, target: { closest: () => ({ getAttribute: () => '03' }) } });
    eq('单击（detail=1）只选夹、不弹改名窗', e.modal, null);
  }
  {
    const e = uiEnv({ input: '热场' });
    e.rfn({ stopPropagation: () => {} }, '03');
    eq('改名走 PUT /api/folder-names', e.puts[0].url, '/api/folder-names');
    eq('PUT 方法', e.puts[0].init.method, 'PUT');
    const body = JSON.parse(e.puts[0].init.body);
    eq('写的是房间所属门店 + 裸编号（不带幕）', [body.store_name, body.folder], ['鲸落', '03']);
    eq('双引号 Content-Type', e.puts[0].init.headers['Content-Type'], 'application/json');
    await new Promise(r => setTimeout(r, 0));
    eq('成功后本地缓存更新并重画标签条', [e.s.folderNames['03'], e.tabsEl.innerHTML.indexOf('热场') > 0], ['热场', true]);
  }
  {
    const e = uiEnv({ input: '' });
    e.s.folderNames = { '03': '热场' };
    e.rfn({ stopPropagation: () => {} }, '03');
    await new Promise(r => setTimeout(r, 0));
    eq('留空 = 清除本地缓存（标签回到裸编号）', e.s.folderNames['03'], undefined);
    eq('清除后标签条显示 +', e.tabsEl.innerHTML.indexOf('<span class="tab-f"') >= 0 && e.tabsEl.innerHTML.indexOf('热场') < 0, true);
  }
  {
    const e = uiEnv({ input: '热场', fetch: () => ({ ok: false, status: 401, json: () => Promise.resolve({ error: '未授权' }) }) });
    e.rfn({ stopPropagation: () => {} }, '03');
    await new Promise(r => setTimeout(r, 0));
    eq('401 也带 JSON 体：必须显式判 ok，把服务器话术回给用户', e.alerts, ['改名未保存：未授权']);
    eq('失败不写缓存', e.s.folderNames['03'], undefined);
  }
  {
    const e = uiEnv({ input: '热场', rooms: [{ id: 'room_1', store_name: '' }] });
    e.rfn({ stopPropagation: () => {} }, '03');
    eq('房间没有门店 → 直接说明原因，不往空桶里写', e.alerts.length + e.puts.length, 1);
  }
  {
    const e = uiEnv({ api: () => ({ store_name: '鲸落', names: { '01': 'K歌' } }) });
    await e.loadFolderNames('鲸落');
    eq('按门店拉名字并缓存', [e.s.folderNames, e.s._folderNamesStore], [{ '01': 'K歌' }, '鲸落']);
    await e.loadFolderNames('鲸落');
    eq('同店切房不重复请求', e.apiCalls.length, 1);
    await e.loadFolderNames('新店');
    eq('换门店重新请求', e.apiCalls.length, 2);
    await e.loadFolderNames('');
    eq('没有门店 → 清空缓存且不发请求', [e.s.folderNames, e.apiCalls.length], [{}, 2]);
  }
  {
    // 迟到回包：请求 A 店期间切到 B 店，A 的回包不能盖掉 B 的缓存（跨店串名字）
    let resolveA;
    const e = uiEnv({});
    e._api = () => new Promise(r => { resolveA = r; });
    const p = e.loadFolderNames('A店');
    e.s._folderNamesStore = 'B店';
    e.s.folderNames = { '01': 'B店的名字' };
    resolveA({ store_name: 'A店', names: { '01': 'A店的名字' } });
    await p;
    eq('迟到回包按门店比对丢弃', e.s.folderNames, { '01': 'B店的名字' });
  }
  {
    const e = uiEnv({ api: () => Promise.reject(new Error('network down')) });
    await e.loadFolderNames('鲸落');
    eq('拉取失败要放行重试（不把门店钉在缓存里）', e.s._folderNamesStore, '');
  }

  console.log('入口：工作台标签条');
  const rmBlock = slice(uiSrc, 'function rmDevice()', '// 【F-06e】');
  eq('标签条带 id，改名后只重画这一条', rmBlock.indexOf("id=\"wbTabs\"") > 0, true);
  eq('进工作台按房间门店拉一次名字', rmBlock.indexOf('loadFolderNames(r.store_name)') > 0, true);
  eq('幕草稿留存在 s._wbSceneFM（重画时不用重新解析 config）', rmBlock.indexOf('s._wbSceneFM = sceneFM') > 0, true);
  eq('CSS 里给名字行留了截断（窄屏不撑破标签）', /tab-f\{[^}]*text-overflow:ellipsis/.test(uiSrc), true);
  eq('选中态名字行跟着翻色（和 tab-d 同一条坑）', /\.tab\.active \.tab-f\{color:#ffd7de\}/.test(uiSrc), true);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  if (fail) process.exit(1);
}());
