/* 便携模式转换的「计划」部分 —— 纯函数，node 里可判
 *
 * 为什么把计划抽出来：真正搬文件的那段（mkdir / cp / rename）只能在打包态跑，
 * 而且一旦跑起来就把用户的数据目录结构改了。判断「该不该搬、搬到哪、搬什么」
 * 是纯逻辑，抽出来就能在 CI 里判 —— 与 assoc.cjs 同一个思路。
 *
 * 三条拒绝理由，每一条都对应一种真实误会：
 *   1. 开发态：exe 是 node_modules 里的 electron.exe，在它旁边建 data 毫无意义，
 *      而且会往依赖目录里写东西（正是 dataDir() 里那段注释说的）。
 *   2. 旁边已经有 data：可能是上次转换的产物，也可能是用户自己放的备份 ——
 *      不覆盖，让用户自己确认。
 *   3. 已经在便携模式：from 与 target 是同一个地方，搬了等于自己盖自己。
 */
'use strict';

const path = require('node:path');

/**
 * 要搬的东西（白名单）。
 *
 * 为什么白名单而不是「整个 userData 复制」：userData 里有 Chromium 的 Cache /
 * GPUCache / Code Cache，几十到几百 MB，搬过去既慢又没用（换台机器就失效）。
 * 真正跟着用户走的只有四样：设置、缩略图缓存、未保存的编辑快照、日志。
 */
const KEEP = ['settings.json', 'thumbs', '.pvrecover', 'recover', 'logs'];

const key = (p) => path.resolve(String(p || '')).toLowerCase().replace(/[\\/]+$/, '');

/**
 * @param {{packaged:boolean, exeDir:string, from:string, exists?:(p:string)=>boolean}} opts
 * @returns {{ok:true, target:string, tmpPrefix:string, items:string[]} | {ok:false, error:string}}
 */
function planConvert(opts) {
  const o = opts || {};
  if (!o.packaged) {
    return {
      ok: false,
      error: '开发态没有便携模式：exe 是 node_modules 里的 electron.exe，在它旁边建 data 没有意义'
    };
  }
  const exeDir = String(o.exeDir || '');
  const from = String(o.from || '');
  if (!exeDir) return { ok: false, error: '拿不到 exe 所在目录' };
  if (!from) return { ok: false, error: '拿不到当前数据目录' };
  const exists = typeof o.exists === 'function' ? o.exists : () => false;
  const target = path.join(exeDir, 'data');
  if (key(from) === key(target)) {
    return { ok: false, error: '当前已经是便携模式（数据就在 data\\ 里）' };
  }
  if (exists(target)) {
    return {
      ok: false,
      error: `${target} 已经存在：里面可能已有另一份数据。确认那份是不是你要的；`
        + '不想要就改名或删掉再试（本程序不覆盖已有目录）'
    };
  }
  const items = KEEP.filter((n) => exists(path.join(from, n)));
  return { ok: true, target, tmpPrefix: '.data-tmp-', items };
}

module.exports = { planConvert, KEEP };
