// 一次性自检：派对曲库（31~35）放行音频扩展名。
// 口径钉三条：① 音频只进曲库两夹，1~30 照旧拒（盒子播放链不认，传了就是死重）；
// ② type=audio 只走轻后处理（不 faststart、不抢首帧），md5 照算 —— 设备同步按 md5 跳过；
// ③ 清单/预览消费方本来就认 audio（_pvKind、room-materials-v2 type 透传），不再加第四处表。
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
function ok(label, cond) {
  if (cond) { pass++; console.log('  ok  ' + label); }
  else { fail++; console.log('  XX  ' + label); }
}
function slice(src, start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('未找到测试区块: ' + start);
  return src.slice(a, b);
}

console.log('表与编号归一');
const tblSrc = /const AUDIO_EXT = \[[^\]]*\];/.exec(serverSrc)[0];
const fnSrc = slice(serverSrc, 'function songFolderNum(', 'const UPLOAD_MAX_SIZE');
eq('AUDIO_EXT 与盒子 MainActivity.AUDIO_EXTS 同源七种',
  new Function(tblSrc + fnSrc + ';return AUDIO_EXT;')(),
  ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus']);
const songFolderNum = new Function(tblSrc + fnSrc + ';return songFolderNum;')();
eq('31~35 收（两位编号）',
  [songFolderNum('31'), songFolderNum('32'), songFolderNum('33'), songFolderNum('34'), songFolderNum('35')],
  ['31', '32', '33', '34', '35']);
eq('裸数字/补零/A 前缀同口径', [songFolderNum('3'), songFolderNum('031'), songFolderNum('A31')], [null, '31', '31']);
eq('30/36/脏值一律不是曲库', [songFolderNum('30'), songFolderNum('36'), songFolderNum('default'), songFolderNum(null)], [null, null, null, null]);

console.log('上传闸门');
const uploadGate = slice(serverSrc, 'let type = null;', 'const url = "/uploads/"');
ok('音频行只在曲库夹放行（UPLOAD_AUDIO_EXT && songFolderNum 双条件）',
  /UPLOAD_AUDIO_EXT\.includes\(ext\) && songFolderNum\(folder\)/.test(uploadGate));
ok('拒音频时话术指路曲库夹，不再是笼统 unsupported', /音频素材只允许传到派对曲库夹（31~35）/.test(uploadGate));
ok('非曲库夹的音频走到 !type 拒绝分支（先 unlink 再 400）', /safeUnlink\(req\.file\.path\)/.test(uploadGate));
const post = slice(serverSrc, 'if (type === "video") {', '/**\n * 【S-02c】');
ok('audio 不进视频后处理（不 faststart、不抢首帧）', /if \(type === "video"\)/.test(post));
ok('非视频路径仍算 md5（设备同步按 md5 跳重传）', /md5FileStream\(req\.file\.path\)/.test(post));
ok('曲库素材入库时算时长（ffprobe → duration_ms）', /songFolderNum\(folder\)\) durationMs = await probeDurationMs/.test(post));
ok('时长列进 INSERT 与回包', /duration_ms\) VALUES/.test(serverSrc) && /duration_ms: durationMs/.test(serverSrc));
ok('清单把 duration_ms 带给设备/PAD', /duration_ms: Number\(row\.duration_ms\) \|\| 0/.test(serverSrc));

console.log('消费侧不另立表');
ok('room-materials-v2 整行透传，audio 天然进清单', /type: row\.type \|\| 'video'/.test(serverSrc));
ok('预设目录仍是 01~30（曲库不进预设，音频也就无处可去）', /const PRESET_FOLDER_RE = \/\^\(0\[1-9\]\|\[12\]\\d\|30\)\$\/;/.test(serverSrc));
ok('预览判定早就认 audio（_pvKind 一处表，不新增）', uiSrc.indexOf("type === 'audio'") > 0);
ok('素材管理卡给 audio 音符占位', /x\.type === 'audio'[\s\S]{0,160}card-thumb">♪/.test(uiSrc));
ok('房间网格里 audio 行不再裂图（♪ 分支在 img 兜底前）', /type === 'audio' \? '<div class="card-thumb">♪<\/div>'/.test(uiSrc));
ok('试播闸门只认视频，音频不会被误送去设备（闸门仍由 VIDEO_EXT 派生）',
  serverSrc.indexOf("const PREVIEW_VIDEO_RE = new RegExp('\\\\.(' + VIDEO_EXT.join('|')") > 0);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
