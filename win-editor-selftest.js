const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');
function grab(name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('未找到 ' + name);
  const start = src.slice(i - 6, i) === 'async ' ? i - 6 : i;
  const eol = src.indexOf('\n', start);
  if (src.slice(start, eol).trim().endsWith('}')) return src.slice(start, eol);
  const j = src.indexOf('\n}\n', i);
  return src.slice(start, j + 2);
}
const names = ['_winCacheKey', '_clampWinGeom', '_winClearHistory', '_winHistoryKey', '_winRemember', '_winRestoreHistory', 'undoWin', 'redoWin', 'copyWin', 'pasteWin', '_winLayer', '_winAlign', '_winDistribute', 'selWin', '_cropOf', '_testBgCanvasStyle', '_winCycleAt', 'winCanvasMouseMove', 'winCanvasMouseUp', 'scheduleCropLiveSync', 'flushCropLiveSync', 'cropBoardMouseMove', 'cropBoardMouseUp'];
const historyVars = src.match(/^var _winUndo = .*$/m)[0];
const code = 'var _designW=1920,_designH=1080,_viewX=0,_viewY=0,_viewW=1920,_viewH=1080;\n'
    + 'var _dragging=null,_cropDrag=null,_canvasScale=1,SNAP_SCREEN_PX=7,_snapGuides={v:[],h:[]},_cropLiveAt=0,_autoSyncTimer=null,_winSaveTail=Promise.resolve();\n'
    + 'function _paintSnapGuides(){} function _clearSnapGuides(){} function _clearCropSnapGuides(){} function _paintCropGuides(){} function _renderWinRects(){}\n'
    + 'function _setWinCrop(w,c){w.crop=c;if(s._selWin&&s._selWin.id===w.id)s._selWin.crop=Object.assign({},c);}\n'
    + 'function saveWindows(live){box.sync=(box.sync||0)+1;box.live=live;}\n'
    + 'function autoSyncWinConfig(){box.sync=(box.sync||0)+1;}\n'
    + historyVars + '\n' + names.map(grab).join('\n');
let pass = 0, fail = 0;
function eq(label, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label + '\n      got  ' + JSON.stringify(got) + '\n      want ' + JSON.stringify(want)); }
}
const cfg = { scenes: { A: { windows: [
  { id: 'a', name: '一', x: 0, y: 0, width: 320, height: 180, zIndex: 1 },
  { id: 'b', name: '二', x: 400, y: 100, width: 320, height: 180, zIndex: 2 },
  { id: 'c', name: '三', x: 800, y: 200, width: 320, height: 180, zIndex: 3 }
] }, B: { windows: [] } } };
const s = { rf: 'room_1', _curScene: 'A', _winKey: 'room_1|A', _winCache: JSON.parse(JSON.stringify(cfg.scenes.A.windows)), _selWin: null, rooms: [{ id: 'room_1', config: cfg }] };
s._selWin = Object.assign({}, s._winCache[0]);
let renders = 0;
const box = {};
new Function('s', 'window', 'document', '_loadRoomCfg', '_getWinCache', '_setWinCache', '_winKind', 'renderWinEditorFull', 'alert', 'box',
  code + '\nObject.assign(box,{clamp:_clampWinGeom,clear:_winClearHistory,undo:undoWin,redo:redoWin,copy:copyWin,paste:pasteWin,layer:_winLayer,align:_winAlign,distribute:_winDistribute,remember:_winRemember,select:selWin,testBg:_testBgCanvasStyle,cycle:_winCycleAt,move:winCanvasMouseMove,up:winCanvasMouseUp,cropMove:cropBoardMouseMove,cropUp:cropBoardMouseUp,setDrag:function(v){_dragging=v;},setCropDrag:function(v){_cropDrag=v;},undoLen:function(){return _winUndo.length;},resetClock:function(){_winUndoAt=0;},resetCropClock:function(){_cropLiveAt=0;},clearCropPending:function(){_autoSyncTimer=null;}});')
  (s, {}, { getElementById: id => id === 'cropBoard' ? { clientWidth: 100, clientHeight: 100 } : null }, () => cfg, () => s._winCache, w => { s._winCache = w; s._winKey = 'room_1|A'; }, () => 'material', () => { renders++; }, m => { throw Error(m); }, box);
eq('越界几何被收回调内', box.clamp({ x: -50, y: 9999, width: 9999, height: 1 }), { x: 0, y: 1016, width: 1920, height: 64 });
s._winCache = null; s._winKey = ''; box.select('a');
eq('空缓存点击窗口从当前幕恢复', [s._winCache.length, s._selWin && s._selWin.id], [3, 'a']);
box.copy(); box.paste();
eq('复制粘贴生成新 ID 且偏移', [s._winCache.length, s._winCache[3].id !== 'a', s._winCache[3].name, s._winCache[3].x], [4, true, '一 副本', 32]);
box.undo();
eq('撤销粘贴', [s._winCache.length, (box.sync || 0) > 0], [3, true]);
box.redo();
eq('重做粘贴', s._winCache.length, 4);
var pastedId = s._winCache.find(w => w.name === '一 副本').id;
s._selWin = Object.assign({}, s._winCache.find(w => w.id === 'a')); box.layer('top');
eq('置顶排到最末', s._winCache.map(w => w.id), ['b', 'c', pastedId, 'a']);
s._selWin = Object.assign({}, s._winCache.find(w => w.id === 'a')); box.layer('bottom');
eq('置底排到最前', s._winCache[0].id, 'a');
s._selWin = Object.assign({}, s._winCache[0]); box.align('right');
eq('右齐不越界', s._winCache[0].x + s._winCache[0].width, 1920);
s._winCache = s._winCache.slice(0, 3); s._winCache[0].x = 0; s._winCache[1].x = 400; s._winCache[2].x = 800; s._selWin = Object.assign({}, s._winCache[0]); box.distribute();
eq('三窗水平等距', [s._winCache[0].x, s._winCache[1].x, s._winCache[2].x], [0, 400, 800]);
// 完全重叠：同一位置连点按真实 Z 序逐层下钻，点未选中的窗或空白不循环
var ov = [
  { id: 'top', x: 100, y: 100, width: 300, height: 200, zIndex: 5 },
  { id: 'under', x: 100, y: 100, width: 300, height: 200, zIndex: 4 },
  { id: 'other', x: 900, y: 700, width: 100, height: 100, zIndex: 9 }
];
eq('重叠时点击已选中的最上层下钻到下层', box.cycle(ov, 'top', 'top', 150, 150, 'material').id, 'under');
eq('再点下层绕回最上层', box.cycle(ov, 'under', 'under', 150, 150, 'material').id, 'top');
eq('点未选中的窗口不跳层', box.cycle(ov, 'under', 'top', 150, 150, 'material'), null);
eq('点空白处不循环', box.cycle(ov, 'top', 'top', 50, 50, 'material'), null);
eq('同 Z 序按后加入者在上', box.cycle([
  { id: 'x', x: 0, y: 0, width: 10, height: 10, zIndex: 1 },
  { id: 'y', x: 0, y: 0, width: 10, height: 10, zIndex: 1 }
], 'y', 'y', 5, 5, 'material').id, 'x');
eq('选中窗在画布上临时置顶', /\.win-rect\.selected\{[^}]*z-index:10000!important/.test(src), true);
box.copy(); box.paste(); box.undo();
var beforeClear = s._winCache.length;
box.clear(); box.undo(); box.redo();
eq('切换房间或幕后清空撤销重做', s._winCache.length, beforeClear);
s._winCache = [{ id: 'a', name: '一', x: 0, y: 0, width: 320, height: 180, zIndex: 1 }];
s._selWin = Object.assign({}, s._winCache[0]);
box.clear(); box.resetClock(); box.sync = 0;
box.setDrag({ winId: 'a', mode: 'move', startX: 0, startY: 0, startWin: Object.assign({}, s._winCache[0]), moved: false });
box.up();
eq('单击窗口不触发自动保存', box.sync, 0);
eq('单击窗口不产生撤销历史', box.undoLen(), 0);
box.setDrag({ winId: 'a', mode: 'move', startX: 0, startY: 0, startWin: Object.assign({}, s._winCache[0]), moved: false });
box.move({ clientX: 0, clientY: 0 });
eq('零位移拖动不产生撤销历史', box.undoLen(), 0);
box.up();
eq('零位移拖动不触发自动保存', box.sync, 0);
box.setDrag({ winId: 'a', mode: 'move', startX: 0, startY: 0, startWin: Object.assign({}, s._winCache[0]), moved: false });
box.move({ clientX: 10, clientY: 0 });
eq('真实拖动记录撤销历史', box.undoLen(), 1);
box.up();
eq('真实拖动触发一次自动保存', box.sync, 1);
s._selWin = { id: 'a', name: '一', crop: { x: 0, y: 0, w: 0.5, h: 0.5 } };
s._winCache = [s._selWin];
box.clear(); box.resetClock(); box.resetCropClock(); box.clearCropPending(); box.sync = 0;
box.setCropDrag({ mode: 'move', startX: 0, startY: 0, startCrop: { x: 0, y: 0, w: 0.5, h: 0.5 }, moved: false });
box.cropMove({ clientX: 0, clientY: 0 });
eq('零位移取景拖动不产生撤销历史', box.undoLen(), 0);
box.cropUp();
eq('单击取景框不触发设备同步', [box.sync, box.live], [0, undefined]);
box.clear(); box.resetClock(); box.resetCropClock(); box.clearCropPending(); box.sync = 0; box.live = 0;
box.setCropDrag({ mode: 'move', startX: 0, startY: 0, startCrop: { x: 0, y: 0, w: 0.5, h: 0.5 }, moved: false });
box.cropMove({ clientX: 10, clientY: 0 });
eq('真实取景拖动记录撤销历史', box.undoLen(), 1);
eq('取景拖动期间立即实时下发', [box.sync, box.live], [1, true]);
box.cropUp();
eq('取景拖动松手补发最终状态', [box.sync, box.live], [2, true]);
eq('测试背景全画面按窗口铺满', box.testBg({ crop: { x: 0, y: 0, w: 1, h: 1 } }),
  ';background:linear-gradient(rgba(0,0,0,0.45),rgba(0,0,0,0.45)),#000 url(testcard.jpg) 0.00% 0.00%/100.00% 100.00% no-repeat');
eq('测试背景按取景框裁取右半', box.testBg({ crop: { x: 0.5, y: 0, w: 0.5, h: 1 } }),
  ';background:linear-gradient(rgba(0,0,0,0.45),rgba(0,0,0,0.45)),#000 url(testcard.jpg) 100.00% 0.00%/200.00% 100.00% no-repeat');
eq('非视频切片提示测试背景随取景裁切', /设备端测试背景图卡会随取景框实时裁切/.test(src), true);
eq('画布下方操作工具栏使用横向分组', /\.win-actions-horizontal\{[^}]*display:flex/.test(src), true);
eq('操作工具栏位于画布主列内', /class="win-editor-main"/.test(src) && /h \+= actionsHtml \+ '<\/div>' \+ sidebarHtml/.test(src), true);
eq('操作按钮统一禁用态', /\.win-action-btn:disabled\{opacity:\.46;cursor:not-allowed\}/.test(src), true);
eq('保存状态使用语义化状态属性', /id="winSaveState" class="win-save-state" aria-live="polite" data-state="/.test(src), true);
eq('操作面板提供无障碍名称', /class="win-actions win-actions-horizontal" aria-label="窗口编辑操作"/.test(src), true);
eq('窗口列表保持独立可视高度', /\.win-list\{[^}]*flex:0 0 clamp\(150px,22vh,190px\)/.test(src), true);
eq('属性面板在侧栏内独立滚动', /\.win-prop-panel\{[^}]*overflow-y:auto/.test(src), true);
eq('几何属性使用双列紧凑布局', /\.win-geom-grid\{[^}]*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/.test(src), true);
eq('窗口属性不再显示文件夹设置', /<label>文件夹<\/label>/.test(src), false);
eq('窗口属性不再显示跟随墙板开关', /<label>跟随墙板<\/label>/.test(src), false);
console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
