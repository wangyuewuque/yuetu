'use strict';
/**
 * next 壳专用 preload。
 *
 * 为什么不在 legacy 的 preload.js 上做减法：legacy 是 2.1.0 的渲染层，一行不能改，
 * 它要的是「全部能力」。next 是新写的，能力面应该按需给——
 * P0 报告实测过 next 页面里 `api.readFile('C:/Windows/win.ini')` 能返回内容，
 * 那说明暴露面完全没设边界。
 *
 * 实际暴露的 104 个方法（改这里必须同步改这段注释，P0 复测 P2-2 就是注释与能力面不符；
 * 这条一致性现在由门禁 `src/preload-surface` 判：声明的数字、下面列的名字、代码里的键
 * 三者必须互相对得上，漏写一个条目就红 —— 数字写错了没人发现的年代结束了）：
 *   readFile   仅图片扩展名 + 主进程二次校验 + 512MB 上限
 *   preview    主进程用 sharp 解出预览 JPEG（<=2000px）；不可用时返回 off，调用方回退 readFile
 *   imgSize    读文件头拿尺寸（网格悬停用）
 *   animInfo   动图元信息：帧数 / 逐帧延时 / 循环次数（只读文件头，不解码像素）
 *   animLoad   动图整包解码成 JPEG 帧数组（带帧数/字节上限与等间隔抽帧，见 src/main/anim.cjs）
 *   statPath   取文件基本信息
 *   openImages 系统选图对话框
 *   openFolder 系统选目录对话框
 *   openFolders 系统选目录对话框（多选）：工作台一次加多个根
 *   dirTree    递归目录树（深度与节点数在主进程夹取；opts.keepEmpty=true 时连空子目录一起给，
 *              工作台用这一档 —— 父文件夹下没有图片的子文件夹也要能点、能改名、能从工作台移除）
 *   mkdir      新建文件夹（名字校验与改名同一份）
 *   getLibFolders 读工作台根目录（settings.folders，与 2.1.0 共用）
 *   setLibFolders 写工作台根目录（走 settings.migrate，越界项会被剥掉）
 *   getLibState 读工作台界面状态（选中的节点 / 展开的节点 / 从工作台移除但没删盘的目录），关掉再开还是那棵树
 *   setLibState 写工作台界面状态（同上；hidden 是「不在工作台显示」，不是删除）
 *   scanDir    扫同目录图片列表（胶片条与翻页用；只读目录，不读像素）
 *   firstFrame 首帧已上屏（主进程据此把缩略图预热排到首帧之后）
 *   thumbGet   取 260px 缩略图 dataURL（走主进程磁盘缓存，命中 <1ms）
 *   info       版本 / 平台 / 最近目录
 *   shellInfo  当前壳与加载模式（诊断与门禁用）
 *   nativeSelfTest  sharp/libvips 打包态自检（不读用户文件）
 *   pixelOpen  在像素进程里解码全分辨率（编辑档用，不返回整图）
 *   pixelTile  从像素进程取一块瓦片（RGBA）
 *   pixelClose 释放像素进程里的全分辨率缓冲（进程保留）
 *   pixelShutdown 销毁像素进程（关文档时，内存归还靠它）
 *   pixelStat  像素进程状态与耗时（诊断）
 *   pending           命令行、双击文件进来的待打开路径
 *   onOpenPath        第二实例/关联打开推送路径
 *   onDirChanged      外部增删改（F2 ⑥）：主进程对当前目录 fs.watch 的差集，300ms 防抖后推一次
 *   onRequestClose    主进程关窗前问一句
 *   closeNow          回答「可以关」
 *   cancelClose       回答「先不关」（2026-12-06 A1：关窗提示弹出后用户点了取消，
 *                     渲染层必须回这一句，否则主进程的 closeAsking 永远挂着，
 *                     之后再点 × 一律被丢弃 —— 表现就是「第二次关不掉」）
 *   pathForFile       拖拽文件取真实路径
 *   toggleFullscreen  切换全屏（P0：全屏切换）
 *   onFullscreen      全屏状态变化（含 Esc / 系统触发，不只自己点的）
 *   onService         后台服务（像素进程/缩略图/目录监视）异常或降级时推一条 {name,state,message}
 *   services          后台服务健康快照（判据与排障用；onService 是推送，这个是随时读）
 *   reveal            在资源管理器里定位文件（右键菜单）
 *   openDirPath       打开一个目录（缓存/数据位置那种「目录可能还没建」的场景）：
 *                     先 mkdir -p 再 shell.openPath —— 与 reveal 的区别是它不要求文件已存在
 *   openPdf           用同一个应用的独立子窗口打开 PDF（Chromium 原生阅读器；不交给外部程序）
 *   renameDir         文件夹改名（名称校验与 file:rename 同一套；只改大小写时主进程分两跳）
 *   copyText          复制文本到剪贴板（右键菜单「复制路径」）
 *   getSettings       读设置（目前只有 theme）
 *   setTheme          写主题并同步窗口底色/标题栏
 *   setOverlayDim     模态弹窗开合时把系统标题栏一起压暗（页面遮罩压得到页面、压不到系统标题栏）
 *   setPreviewEdge     预览解码长边上限（只收数字，夹取规则在主进程 settings 里）
 *   setExifOrient      EXIF 摆正开关（P1-12），只收布尔；主进程顺手清缩略图缓存
 *   setZoom            界面缩放四档（P1-59），主进程夹取并应用到窗口
 *   setShortcut        改一个快捷键（id + 组合），键位分派只有主进程一份
 *   resetShortcuts     快捷键恢复默认
 *   getTonePresets     读调色预设列表（P1-26 A4，含色阶与曲线）
 *   setTonePresets     写调色预设列表，主进程会再过一遍洗法
 *   getCropShapes      读保存过的裁剪形状（最多 3 个，存归一化顶点，换图也能套）
 *   setCropShapes      写保存过的裁剪形状（主进程夹取：3 条、每条 64 个顶点、名字 12 字）
 *   outDims            按源尺寸（含 EXIF 转正）算导出后的 {w}{h}，命名模板用
 *   cacheStat          缩略图缓存统计 { dir, files, bytes }
 *   cacheClear         清空缩略图磁盘缓存
 *   recoverSave        存编辑内容快照（源路径 + op 链 + 工具参数），认不出的 op 整份拒绝
 *   recoverPeek        看有没有可恢复的快照
 *   recoverDrop        丢弃快照
 *   exportImage       按源文件重放几何链（旋转/裁剪/扫描/调色）写盘（F10 最小版；不接受任意字节数据）
 *   pdfMulti          一批源文件 → 一个多页 PDF（F10；不带编辑链，逐张编 JPEG 后套页）
 *   pdfCleanup        失败/取消时清掉多页 PDF 的临时 JPEG（只删 .pvpdf- 前缀，不碰用户文件）
 *   portableConvert   把设置与缩略图搬到程序旁的 data\（P1-38；只复制，不删原目录）
 *   setDataDir        改数据/缓存目录（2026-12-05：缓存不固定在 C 盘）。搬 settings.json 与 thumbs，
 *                     并把新路径记进注册表，卸载时好删干净；传空串 = 回到默认位置
 *   rotateMany        一批文件**原地**旋转（P1-12）；整批原子：一个失败就一个都不动
 *   saveDialog        另存为对话框，只返回路径，不写盘
 *   exportCancel      取消一次正在进行的导出（F8：24MP 扫描要几百毫秒）
 *   onExportProgress  导出进度（F8），只回百分比，不回内容
 *   saveText          存文本（OCR 结果 / 3D LUT / 工程文件）：主进程侧白名单扩展名 + 8MB 上限；
 *                     opts.bom=false 关掉 BOM（.cube 前面多三个字节就整份读不进去）
 *   readText          读文本（工程文件）：白名单 .json/.txt/.md + 8MB 上限，去 BOM
 *   openTextFile      系统选文本对话框（工程文件用），只返回路径
 *   ocrProbe          探一次 OCR 引擎（有没有 PowerShell、装了哪些语言包）
 *   ocrRun            识别一段 PNG 字节，返回文字与逐行框
 *   ocrModelStatus    本地离线 OCR 组件四验（model/wasm 是否齐、sha256 对不对）
 *   ocrModelDownload  下载缺失的 OCR 组件到 userData/models（.part → 四验 → 改名）
 *   ocrModelCancel    取消正在进行的 OCR 组件下载（已下文件保留，半截 .part 立即删）
 *   ocrModelClear     只清 OCR 的两个模型 tar，不碰可能与 AI 抠图共用的 ORT 运行时
 *   onOcrModelProgress OCR 组件下载进度（文件级 + 字节级），回调返回取消订阅函数
 *   openOcrLangSettings 打开「语言和区域」设置（OCR 语言包在那里加，只认这一个 URI）
 *   aiStatus          AI 组件的四验结果（存在/字节数/sha256/清单版本）；不读内容
 *   aiDownload        下载缺失组件到 userData/models（.part → 校验 → 改名），失败分因
 *   aiCancel          取消正在进行的下载（已下的文件保留，半截 .part 立即删）
 *   aiFolder          打开组件目录（下载失败时的手动兜底路径）
 *   aiClear           清除四个组件文件（只删清单里的名字）
 *   aiInfer：把 512×512 RGBA 交给独立 AI 进程，返回 512×512 alpha
 *   aiRelease：结束 AI 推理进程（空闲释放 / 报错后重试前）
 *   onAiProgress      下载进度（文件级 + 字节级），**回调返回一个取消订阅的函数**
 *   updateCheck       问 GitHub Releases 有没有比当前更新的版本（只读 API；下载地址由主进程自己取）
 *   updateDownload    让主进程把新版安装包下到 userData/updates（.part → 校验 → 改名）
 *   updateInstall     起已下载的安装包并退出当前进程（路径由主进程核过，页面传不进任意命令）
 *   updateOpen        在系统浏览器里打开更新页 / 下载页
 *   onUpdateAvailable 发现新版时推一条（版本 / 说明 / 安装包信息），回调返回取消订阅函数
 *   onUpdateProgress  更新下载进度（文件级 + 字节级），回调返回取消订阅函数
 *   upscaleStatus：Real-ESRGAN 组件四验（exe/dll/param/bin）；不读内容
 *   upscaleFolder     打开 Real-ESRGAN 组件目录（手动放/检查文件用）
 *   upscaleDownload   下载并解压 Real-ESRGAN Windows 包（zip → PowerShell 解压 → 四验）
 *   upscaleCancel     取消正在进行的 Real-ESRGAN 组件下载
 *   onUpscaleProgress Real-ESRGAN 下载进度（字节/解压/校验），回调返回取消订阅函数
 *   rename            改名（走 shared/names.ts 的 validateName，20 条边界判的就是这条真实写入路径）
 *   renameMany        批量改名（两段式，a→b、b→a 互换不会互相踩）
 *   trash             删除到系统回收站（不是永久删除）
 *   copyFiles         复制到目录，重名自动给 (2)(3)，不覆盖
 *   moveFiles         剪切到目录（同盘 rename，跨盘退化成复制 + 删除）
 *
 * 另有 bootTheme（属性，不是方法）：页面脚本执行前通过一次同步 IPC 取到当前主题，
 * 用来避免「浅色主题先闪一帧深灰」。
 *
 * 不给：saveFile（任意 bytes + 任意路径）/ 通用 setSettings。
 * 导出单独开成 exportImage 而不是把 legacy 的 saveFile 放进来：那条接口等于
 * 「页面想让主进程写什么文件就写什么文件」，而这里只接受「源图片 + op 链」。
 * 主题特意只开了 setTheme 而不是 setSettings：通用写接口等于把整个 settings 交给页面。
 *
 * 关于 OCR（F8 起）：P0 时代这里写着「不给 ocr」，理由是「识别能力面太大」。
 * 现在要给，但给的是一条**窄接口**：只收 PNG 字节（主进程自己写临时文件、自己删），
 * 只回文字与行的坐标，不暴露脚本路径、不暴露语言包目录，也没有「传路径让它读任意文件」的口子。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

/* 主题必须在页面脚本之前就位：在一次同步 IPC 里问主进程，不走异步。
   用 app:info 是异步的，浅色主题会先按深色画一帧再跳回来（启动闪一下）。
   不用 additionalArguments：那个值在建窗口时定死，页面刷新后还是旧的。 */
const bootTheme = (() => {
  let v = '';
  try { v = ipcRenderer.sendSync('settings:theme-sync'); } catch { v = ''; }
  return ['dark', 'midnight', 'warm', 'light'].includes(v) ? v : 'dark';
})();

contextBridge.exposeInMainWorld('api', {
  /** 启动主题（同步，见上） */
  bootTheme,
  readFile: (p, opts) => ipcRenderer.invoke('file:read', p, opts || null),
  // 预览解码：主进程 sharp → 1600px JPEG。返回 off=true 表示这条路没启用/不适用
  preview: (p, opts) => ipcRenderer.invoke('file:preview', p, opts || null),
  imgSize: (p) => ipcRenderer.invoke('image:size', p),
  /* ---- 动图（P1-01）：两条分开是因为贵贱差三个数量级 ----
     animInfo 只读文件头（几毫秒），拿到帧数/逐帧延时/循环次数，够画「3/48」和播放按钮；
     animLoad 才真的解码（GIF 一帧一次，几十到几百毫秒）。
     打开一张 GIF 但用户没点播放时，只走 animInfo —— 不播就不付解码成本。 */
  animInfo: (p) => ipcRenderer.invoke('file:anim-info', p),
  animLoad: (p, opts) => ipcRenderer.invoke('file:anim-load', p, opts || null),
  statPath: (p) => ipcRenderer.invoke('file:stat', p),
  openImages: (opts) => ipcRenderer.invoke('dialog:open-images', opts),
  openFolder: (opts) => ipcRenderer.invoke('dialog:open-folder', opts),
  /** 多选目录：文件夹工作台一次加多个根。取消返回 []（不是 null：调用方统一按数组处理） */
  openFolders: (opts) => ipcRenderer.invoke('dialog:open-folders', opts),
  /** 递归目录树（只含有图片的子目录）。maxDepth 默认 3、节点预算 400，主进程夹取 */
  dirTree: (p, opt) => ipcRenderer.invoke('dir:tree', p, opt),
  /** 新建文件夹。名字校验在主进程（与改名同一把尺子），已存在会回 ok:false */
  mkdir: (parent, name) => ipcRenderer.invoke('dir:mkdir', { parent, name }),
  /** 工作台的根目录清单（settings.folders，与 2.1.0 共用同一个键）。
      走 app:info 而不是 settings:get：快照里没有 folders 这一项，
      而 app:info 从 2.1.0 起就带着它（诊断与旧壳都用那份）。 */
  getLibFolders: () => ipcRenderer.invoke('app:info').then((s) => (s && Array.isArray(s.folders) ? s.folders : [])),
  setLibFolders: (list) => ipcRenderer.invoke('settings:lib-folders', list),
  /** 同目录图片清单：{ dir, files: [{ path, name, size, mtime, ext }] }（已按名称自然序） */
  /* light：只要路径与顺序。胶片条不显示体积，2000 个 stat 会让首屏多 190ms */
  scanDir: (dir) => ipcRenderer.invoke('scan:dir', dir, { light: true }),
  /** 首帧已上屏（fire-and-forget）：主进程把缩略图预热排到这一帧之后 */
  firstFrame: () => ipcRenderer.send('app:first-frame'),
  /** 缩略图 dataURL；主进程有磁盘缓存，未命中才现算，失败返回 null */
  thumbGet: (p) => ipcRenderer.invoke('thumb:get', p),
  info: () => ipcRenderer.invoke('app:info'),
  shellInfo: () => ipcRenderer.invoke('shell:info'),
  /** 随包 native（sharp/libvips）自检：打包态能不能真的加载并编解码 */
  nativeSelfTest: () => ipcRenderer.invoke('native:sharp-selftest'),
  /* 编辑档像素进程：解码在 utility 里做，渲染层只拿瓦片。
     主进程一阻塞整个 UI 都卡，所以这里全部是 invoke（异步），没有同步方法。 */
  pixelOpen: (file) => ipcRenderer.invoke('pixel:open', file),
  pixelTile: (req) => ipcRenderer.invoke('pixel:tile', req),
  pixelClose: () => ipcRenderer.invoke('pixel:close'),
  pixelShutdown: () => ipcRenderer.invoke('pixel:shutdown'),
  pixelStat: () => ipcRenderer.invoke('pixel:stat'),
  pending: () => ipcRenderer.invoke('app:pending'),
  onOpenPath: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on('open-path', h);
    return () => ipcRenderer.removeListener('open-path', h);
  },
  /** 外部增删改（F2 ⑥）：主进程对当前目录的 fs.watch 差集，300ms 防抖后推一次 */
  onDirChanged: (cb) => {
    const h = (_e, e) => cb(e);
    ipcRenderer.on('dir:changed', h);
    return () => ipcRenderer.removeListener('dir:changed', h);
  },
  onRequestClose: (cb) => {
    const h = () => cb();
    ipcRenderer.on('app:request-close', h);
    return () => ipcRenderer.removeListener('app:request-close', h);
  },
  closeNow: () => ipcRenderer.send('app:close-now'),
  /* 回答「先不关」。主进程那边 closeAsking 一旦置 true 就会丢掉后续的关闭请求，
     只有这条回话或 12 秒兜底能放开 —— 少了它，用户在确认框点「取消」之后
     再点 × 会毫无反应（要等 12 秒或切窗口才恢复）。 */
  cancelClose: () => ipcRenderer.send('app:close-cancel'),
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },
  toggleFullscreen: () => ipcRenderer.invoke('win:fullscreen'),
  /* 主进程推的「真实全屏状态」：Esc、系统手势、窗口管理器都能改全屏，
     只信自己点的那次返回值，工具栏收起来就再也不会自己回来。 */
  onFullscreen: (cb) => {
    const h = (_e, on) => cb(!!on);
    ipcRenderer.on('win:fullscreen-changed', h);
    return () => ipcRenderer.removeListener('win:fullscreen-changed', h);
  },
  /** 后台服务健康（P1-45）：{ name, label, state, crashes, message }
   *  这些失败不会让程序崩，只会让某个功能悄悄变差 —— 界面上必须说一句，
   *  否则用户唯一的感受是「刚才还好好的」。 */
  onService: (cb) => {
    const h = (_e, info) => cb(info || {});
    ipcRenderer.on('app:service', h);
    return () => ipcRenderer.removeListener('app:service', h);
  },
  /** 服务健康快照（判据用；info 只在开局取一次，这里随时可读最新） */
  services: () => ipcRenderer.invoke('app:services'),
  /** 在资源管理器中定位（文件不存在时返回 ok:false，不弹空窗口） */
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  /** 打开一个目录（缓存目录可能还没生成：主进程先建再开） */
  openDirPath: (p) => ipcRenderer.invoke('shell:open-dir', p),
  /** 用应用内的 PDF 查看窗口打开（Electron 自带 Chromium PDF 阅读器） */
  openPdf: (p) => ipcRenderer.invoke('pdf:open', p),
  /** 文件夹改名（2026-12-05 R2 通用 13）。
   *  漏这一行时渲染层拿到的是 undefined，`renameFolder` 直接返回
   *  「当前壳没有文件夹改名通道」—— 用户看到的就是「文件夹改名失败，什么也没发生」。
   *  主进程名字只改大小写时分两跳（Windows 认为同名），这里不用管。 */
  renameDir: (p, name) => ipcRenderer.invoke('dir:rename', { path: p, name }),
  copyText: (t) => ipcRenderer.invoke('clip:text', t),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setTheme: (name) => ipcRenderer.invoke('theme:set', name),
  /** 模态弹窗开合：把系统标题栏一起压暗/还原（R2 通用 15） */
  setOverlayDim: (on) => ipcRenderer.invoke('theme:dim', on),
  /* 工作台视图状态（选中 / 展开 / 隐藏），2026-12-05 */
  getLibState: () => ipcRenderer.invoke('settings:get').then((s) => (s && s.libState) || null),
  setLibState: (st) => ipcRenderer.invoke('settings:lib-state', st),
  /* 数据与缓存位置：传空串 = 回到默认位置 */
  setDataDir: (dir) => ipcRenderer.invoke('settings:data-dir', dir),
  /* 保存的裁剪形状（最多 3 个） */
  getCropShapes: () => ipcRenderer.invoke('settings:get').then((s) => (s && s.cropShapes) || []),
  setCropShapes: (list) => ipcRenderer.invoke('settings:crop-shapes', list),
  /* ---- 设置（F11）：三条窄接口，不是通用的 setSettings ----
     通用写接口等于把整个 settings 的形状交给页面，而夹取规则在主进程的 shared/settings 里。
     这里每条只改一个键，主进程仍然过一遍 migrate —— 双保险：
     页面被改坏了也塞不进一个「previewEdge: 4000」让内存翻倍。 */
  setPreviewEdge: (edge) => ipcRenderer.invoke('settings:preview-edge', edge),
  /** EXIF 摆正开关（P1-12）。只收布尔；主进程会顺手清缩略图缓存（旧图方向已不对） */
  setExifOrient: (on) => ipcRenderer.invoke('settings:exif-orient', on),
  /* 界面缩放（P1-59）：只收四档之一，主进程再验一遍白名单 */
  setZoom: (v) => ipcRenderer.invoke('settings:zoom', v),
  setShortcut: (id, spec) => ipcRenderer.invoke('settings:shortcut-set', id, spec),
  resetShortcuts: () => ipcRenderer.invoke('settings:shortcut-reset'),
  /* 调色预设（P1-26 A4）：同上，只读写 tonePresets 一个键 */
  getTonePresets: () => ipcRenderer.invoke('settings:get').then((s) => (s && s.tonePresets) || []),
  setTonePresets: (list) => ipcRenderer.invoke('settings:tone-presets', list),
  /* 命名模板的 {w}{h}：源尺寸按 EXIF 转正 → resolveSize。规则只在主进程一份 */
  /* 第三参 opts.allowUpscale：命名模板的 {w}{h} 必须与真实导出同口径，
     否则开了放大时文件名写 128x128、内容却是 2480x2480（P1-57） */
  outDims: (p, size, opts) => ipcRenderer.invoke('image:out-dims',
    { path: p, size, allowUpscale: !!(opts && opts.allowUpscale) }),
  /** 缩略图缓存：{dir,files,bytes} */
  cacheStat: () => ipcRenderer.invoke('cache:stat'),
  cacheClear: () => ipcRenderer.invoke('cache:clear'),

  /* ---- 编辑内容恢复（F11 第三轮）----
     三条窄接口，与 settings 那边同一个原则：不给「通用写文件」的口子。
     save 收的是渲染层组装的快照（源路径 + op 链 + 工具参数），
     形状由主进程的 recover.cjs 校验 —— 认不出的 op 整份拒绝，不做「尽量恢复」。 */
  recoverSave: (snap) => ipcRenderer.invoke('recover:save', snap),
  recoverPeek: () => ipcRenderer.invoke('recover:peek'),
  recoverDrop: () => ipcRenderer.invoke('recover:drop'),

  /* ---- 导出（F10 最小版）：从源文件重放几何链 ----
     参数是「源 + op 链 + 期望尺寸」，不是一段现成的字节流：
     主进程据此用 sharp 从原图重算，任意角只重采样一次，直角无重采样。 */
  exportImage: (req) => ipcRenderer.invoke('image:export', req),
  /** 多页 PDF（F10）：给一批源文件，主进程逐张编 JPEG 再套多页 PDF。
   *  与 exportImage 分开的理由见 main.js 里 pdf:multi 的注释（多页没有 op 链）。 */
  pdfMulti: (req) => ipcRenderer.invoke('pdf:multi', req),
  /** 多页 PDF 的临时 JPEG 清理（只删 .pvpdf- 前缀，主进程再验一次） */
  pdfCleanup: (files) => ipcRenderer.invoke('pdf:cleanup', files),
  /** 批量旋转（P1-12）：原地改写，整批原子。
   *  不支持的格式在计划阶段就整批拒掉 —— 主进程侧是最后一道闸，界面也会先拦一次。 */
  rotateMany: (req) => ipcRenderer.invoke('image:rotate-many', req),
  /** 转为便携模式（P1-38）：只复制设置/缩略图/恢复快照，原目录不动 */
  portableConvert: () => ipcRenderer.invoke('portable:convert'),
  /** 另存为对话框：只给路径（用户取消了返回 null），写盘仍然走 exportImage */
  saveDialog: (opt) => ipcRenderer.invoke('dialog:save-as', opt),
  openTextFile: (opt) => ipcRenderer.invoke('dialog:open-text', opt),
  readText: (p) => ipcRenderer.invoke('file:read-text', p),
  /** 存文本（F8 的 OCR 结果 / A4 的 3D LUT）：主进程只许 .txt/.md/.csv/.cube，8MB 上限。
   *  opts.bom=false 关掉 BOM —— .cube 前面多三个字节就整份读不进去（见 main.js 那段注释） */
  saveText: (dest, text, opts) => ipcRenderer.invoke('file:write-text',
    { dest, text, bom: !(opts && opts.bom === false) }),
  /** 取消一次导出（F8）。token 由调用方生成，与 exportImage 的 req.token 一致 */
  exportCancel: (token) => ipcRenderer.invoke('image:export-cancel', token),
  /** 导出进度：{ token, frac, stage }。返回取消订阅函数 */
  onExportProgress: (cb) => {
    const h = (_e, e) => cb(e);
    ipcRenderer.on('export:progress', h);
    return () => ipcRenderer.removeListener('export:progress', h);
  },

  /* ---- OCR（F8）：只收 PNG 字节，只回文字与行框 ---- */
  ocrProbe: () => ipcRenderer.invoke('ocr:probe'),
  /** 打开「语言和区域」设置（OCR 语言包在这里加）。返回 {ok, uri} */
  openOcrLangSettings: () => ipcRenderer.invoke('ocr:lang-help'),
  ocrRun: (data, lang) => ipcRenderer.invoke('ocr:run', { data, lang: lang || 'auto' }),
  /* 本地离线 OCR 组件。模型/wasm 只走 pv-model + 四验，页面拿不到路径。 */
  ocrModelStatus: () => ipcRenderer.invoke('ocr:model-status'),
  ocrModelDownload: () => ipcRenderer.invoke('ocr:model-download'),
  ocrModelCancel: () => ipcRenderer.invoke('ocr:model-cancel'),
  ocrModelClear: () => ipcRenderer.invoke('ocr:model-clear'),
  onOcrModelProgress: (cb) => {
    const h = (_e, p) => { try { cb(p); } catch { /* 页面已卸载 */ } };
    ipcRenderer.on('ocr:model-progress', h);
    return () => ipcRenderer.removeListener('ocr:model-progress', h);
  },
  /* ---- AI 组件（P1-30②）：四验 + 下载 + 清理 ----
     只回状态与进度，不把文件内容或目录树交给页面；下载地址在清单里，页面改不了。 */
  aiStatus: () => ipcRenderer.invoke('ai:status'),
  aiDownload: () => ipcRenderer.invoke('ai:download'),
  aiCancel: () => ipcRenderer.invoke('ai:cancel'),
  aiFolder: () => ipcRenderer.invoke('ai:folder'),
  aiClear: () => ipcRenderer.invoke('ai:clear'),
  /* 独立推理进程。页面只能送 512×512 RGBA，拿不回模型路径或任意文件能力。 */
  aiInfer: (px) => ipcRenderer.invoke('ai:infer', { px }),
  aiRelease: () => ipcRenderer.invoke('ai:release'),
  onAiProgress: (cb) => {
    const h = (_e, p) => { try { cb(p); } catch { /* 页面已卸载 */ } };
    ipcRenderer.on('ai:progress', h);
    return () => ipcRenderer.removeListener('ai:progress', h);
  },
  /* ---- 自动更新（2026-12-16 用户第 5 条）----
     页面只能「问有没有新版 / 让壳去下 / 让壳起安装包」，拿不到任意 URL 的执行权：
     下载地址由主进程自己从 Releases 读，页面传不进来。 */
  updateCheck: () => ipcRenderer.invoke('update:check'),
  updateDownload: () => ipcRenderer.invoke('update:download'),
  updateInstall: (p) => ipcRenderer.invoke('update:install', p),
  updateOpen: (url) => ipcRenderer.invoke('update:open', url),
  onUpdateAvailable: (cb) => {
    const h = (_e, p) => { try { cb(p); } catch { /* 页面已卸载 */ } };
    ipcRenderer.on('update:available', h);
    return () => ipcRenderer.removeListener('update:available', h);
  },
  onUpdateProgress: (cb) => {
    const h = (_e, p) => { try { cb(p); } catch { /* 页面已卸载 */ } };
    ipcRenderer.on('update:progress', h);
    return () => ipcRenderer.removeListener('update:progress', h);
  },
  /* Real-ESRGAN（增强档）。与 AI 抠图分开：一个走 exe，一个走 ONNX 进程。 */
  upscaleStatus: () => ipcRenderer.invoke('upscale:status'),
  upscaleFolder: () => ipcRenderer.invoke('upscale:folder'),
  upscaleDownload: () => ipcRenderer.invoke('upscale:download'),
  upscaleCancel: () => ipcRenderer.invoke('upscale:cancel'),
  onUpscaleProgress: (cb) => {
    const h = (_e, p) => { try { cb(p); } catch { /* 页面已卸载 */ } };
    ipcRenderer.on('upscale:progress', h);
    return () => ipcRenderer.removeListener('upscale:progress', h);
  },

  /* ---- 文件操作（F2 ⑤）。主进程侧全部复用旧壳的 handler，
     唯一改动是改名：校验换成 shared/names.ts 的 validateName，
     于是 20 条改名边界判的就是这条真实写入路径。 ---- */
  /** 改名。返回 { ok, code, path } 或 { ok:false, code, error, suggestion } */
  rename: (from, name, opts) => ipcRenderer.invoke('file:rename', {
    from, name, actualExt: (opts && opts.actualExt) || ''
  }),
  /** 批量改名（两段式，a→b、b→a 互换不会互相踩） */
  renameMany: (list) => ipcRenderer.invoke('file:rename-many', list),
  /** 删除到系统回收站（不是永久删除；回收站满了/被策略禁用会返回 failed） */
  trash: (paths) => ipcRenderer.invoke('file:trash', paths),
  /** 复制到目录，重名自动给 (2)(3)…，不覆盖 */
  copyFiles: (src, destDir) => ipcRenderer.invoke('file:copy', { src, destDir }),
  /** 剪切到目录（同盘 rename，跨盘退化成复制+删除） */
  moveFiles: (src, destDir) => ipcRenderer.invoke('file:move', { src, destDir })
});
