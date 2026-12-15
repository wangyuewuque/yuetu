/* sharp 的目录定位（主进程与 preview 共用）
 *
 * 为什么不在用到它的地方自己猜：三种运行形态的「上两级」各不相同 ——
 *   1. 真 exe                  <dir>/resources/node_modules/sharp
 *   2. dev electron 加载 asar   <dist>/程序/resources/node_modules/sharp
 *   3. dev 跑源码               <项目根>/node_modules/sharp
 * 只有主进程知道 app.getAppPath()，所以统一在这里算，再通过 PV_SHARP_DIR 传给子进程。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function resolveSharpDir() {
  const { app } = require('electron');
  const cands = [
    path.join(process.resourcesPath || '', 'node_modules', 'sharp'),
    // dev electron 加载 asar：getAppPath() 是 .../程序/resources/app.asar
    path.join(path.dirname(app.getAppPath() || ''), 'node_modules', 'sharp'),
    path.join(app.getAppPath() || '', 'node_modules', 'sharp'),
    path.join(__dirname, '..', '..', 'node_modules', 'sharp')
  ];
  for (const c of cands) {
    try { if (fs.existsSync(path.join(c, 'package.json'))) return c; } catch { /* 忽略 */ }
  }
  return '';
}

let loaded = null;
function loadSharp() {
  if (loaded) return loaded;
  const dir = resolveSharpDir();
  if (!dir) return null;
  try {
    loaded = { sharp: require(dir), dir };
    return loaded;
  } catch {
    return null;
  }
}

module.exports = { resolveSharpDir, loadSharp };
