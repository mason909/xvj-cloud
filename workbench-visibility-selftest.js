const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');
const i = src.indexOf('function _wbEditorActive()');
if (i < 0) throw new Error('未找到工作台模式判断');
const j = src.indexOf('\n}\n', i);
const code = src.slice(i, j + 2);
const s = {};
const active = new Function('s', '_roomDebugOn', code + '\nreturn _wbEditorActive;')(s, () => true);
let pass = 0, fail = 0;
function eq(label, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + JSON.stringify(got) + '\n      want ' + JSON.stringify(want)); }
}
const modes = ['_windowEditorActive', '_cropMode', '_wpMode', '_psMode', '_logoMode', '_padMode'];
eq('全部开关关闭时显示设备卡', active(), false);
modes.forEach(mode => {
  s[mode] = true;
  eq(mode + ' 开启时隐藏设备卡', active(), true);
  s[mode] = false;
  eq(mode + ' 关闭后恢复设备卡', active(), false);
});
eq('仅调试模式开启时仍显示设备卡', active(), false);
s._windowEditorActive = true;
eq('调试与配置模式同时开启仍隐藏设备卡', active(), true);
eq('设备列表渲染受模式判断控制', /var hideDevices = _wbEditorActive\(\);[\s\S]*?if \(!hideDevices && roomDevices\.length > 0\)/.test(src), true);
eq('设备空状态也受模式判断控制', /else if \(!hideDevices\)[\s\S]*?这间房还没有已授权设备/.test(src), true);
console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
