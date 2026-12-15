/* health：后台服务（子进程 / worker 池）的健康检查与「说一句」。
 *
 * 为什么需要这一层：方案 §14.3 要治的是「静默失败」。这些服务挂掉时的表现不是崩溃弹窗，
 * 而是**某个功能悄悄失效**——
 *   - 像素进程（utilityProcess）挂了：编辑档还能开，但每次取瓦片都失败，画面不刷新；
 *   - 缩略图 worker 挂了：胶片条退回主进程解码，能出图但明显变慢；
 *   - 目录监视断了：别处改了文件，这里再也不刷新。
 * 三种情况用户都只会说「刚才还好好的」，而日志里如果也只有一行 warn，就没人能归因。
 *
 * 这一层只做三件事，不做第四件：
 *   1. 记账（每个服务：崩溃数、时间、最近原因、是否已降级）
 *   2. 决定「说不说、说什么」（文案在这里，不在 main.js 里散着写）
 *   3. 把结论推给渲染层（notice 回调由 main.js 注入，这一层不认识 BrowserWindow）
 *
 * **它不重启任何东西。** 重启属于各服务自己的生命周期（pixel-manager 知道自己该
 * fork 什么、要不要重新 open 文件）；在这一层做重启会把「谁负责恢复」变成两处。
 *
 * 降级判据：60 秒内 ≥3 次崩溃就判 degraded，不再提示「已重启」（因为那时候
 * 重启多半没成，说「已重启」是骗人），改说「反复异常 + 怎么办」。
 * 时间窗会自己过期：60 秒没新崩溃就回到正常记账，用户下次再遇到还能收到提示。
 */
'use strict';

/** 每个服务的一句话。**文案写在这里**，不要在 main.js 里再拼一遍。 */
const TEXT = Object.freeze({
  pixel: {
    label: '图片解码服务',
    recovered: '图片解码服务异常，已重启',
    failed: '图片解码服务异常，重启失败；大图编辑暂时不可用，保存后重开程序可恢复',
    degraded: (n) => `图片解码服务反复异常（60 秒内 ${n} 次），大图编辑可能不可用；保存后重开程序即可恢复`
  },
  thumb: {
    label: '缩略图加速服务',
    /* 这条不说「已重启」：thumb-pool 的设计就是崩了不重建（反复崩说明环境有问题，
       重建只会一直崩），一律退回主进程解码。说「已重启」是假的。 */
    recovered: '缩略图加速服务异常，已退回兼容模式（生成会稍慢一些）',
    failed: '缩略图加速服务不可用，已退回兼容模式（生成会稍慢一些）',
    degraded: (n) => `缩略图加速服务反复异常（60 秒内 ${n} 次），已稳定退回兼容模式`
  },
  watch: {
    label: '目录监视',
    recovered: '目录监视中断，外部改动不会自动刷新',
    failed: '目录监视不可用，外部改动不会自动刷新',
    degraded: (n) => `目录监视反复中断（60 秒内 ${n} 次），外部改动不会自动刷新`
  }
});

const WINDOW_MS = 60000;
const DEGRADE_AT = 3;

function create(opts) {
  const o = opts || {};
  const notice = typeof o.notice === 'function' ? o.notice : () => {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  /** name → 记账 */
  const book = new Map();

  function slot(name) {
    if (!book.has(name)) {
      book.set(name, {
        name,
        label: (TEXT[name] && TEXT[name].label) || name,
        state: 'ok',          // ok | recovered | degraded
        crashes: 0,           // 窗口内崩溃次数
        total: 0,             // 累计（不清零，给排障看）
        lastAt: 0,
        lastReason: '',
        recoveredAt: 0,
        message: ''
      });
    }
    return book.get(name);
  }

  /** 窗口过期：60 秒没新崩溃就回到 ok，让下一次真的还能提示 */
  function expire(s, now) {
    if (s.state !== 'ok' && s.lastAt && now - s.lastAt > WINDOW_MS) {
      s.state = 'ok';
      s.crashes = 0;
      s.message = '';
    }
  }

  /**
   * 报一次失败。
   * @param {string} name   pixel | thumb | watch
   * @param {object} info   { reason, recovered, code }
   *        recovered=true  → 调用方已经重启成了（文案说「已重启」）
   *        recovered=false → 重启失败或本来就不重建（文案说「不可用/已退回」）
   */
  function report(name, info) {
    const i = info || {};
    const t = TEXT[name] || { label: name, recovered: `${name} 异常`, failed: `${name} 不可用`, degraded: (n) => `${name} 反复异常（${n} 次）` };
    const s = slot(name);
    const now = Date.now();
    expire(s, now);

    s.crashes += 1;
    s.total += 1;
    s.lastAt = now;
    s.lastReason = String(i.reason || i.code || '');
    const wasDegraded = s.state === 'degraded';

    let message;
    if (s.crashes >= DEGRADE_AT) {
      s.state = 'degraded';
      message = t.degraded(s.crashes);
    } else if (i.recovered === false) {
      /* 明确说了「重启失败」：这时候绝不能说「已重启」，否则用户以为没事了 */
      s.state = 'recovered';
      message = t.failed;
    } else {
      /* recovered === true（重启成功），或 undefined（本来就不重建，如 thumb-pool 退回主进程） */
      s.state = 'recovered';
      if (i.recovered === true) s.recoveredAt = now;
      message = t.recovered;
    }
    s.message = message;

    log('warn', '后台服务异常', {
      service: name, state: s.state, crashes: s.crashes, total: s.total,
      reason: s.lastReason, recovered: i.recovered === true
    });
    /* 已经降级了就不再提示：降级那句只说一次，否则每崩一次弹一次，
       用户唯一的反应是学会无视提示条。**记账继续**（total 要给排障看）。 */
    if (!(wasDegraded && s.state === 'degraded')) {
      try { notice(snapshotOne(s)); } catch { /* 窗口正在关 */ }
    }
    return snapshotOne(s);
  }

  /** 重启成功时补一条 ok（让状态从 recovered 回到 ok），默认不发提示 —— 已经说过了 */
  function ok(name) {
    const s = slot(name);
    if (s.state === 'recovered') { s.state = 'ok'; s.message = ''; }
    return snapshotOne(s);
  }

  function snapshotOne(s) {
    return {
      name: s.name, label: s.label, state: s.state,
      crashes: s.crashes, total: s.total,
      lastAt: s.lastAt, lastReason: s.lastReason, message: s.message
    };
  }

  function snapshot() {
    const out = {};
    for (const name of Object.keys(TEXT)) out[name] = snapshotOne(slot(name));
    return out;
  }

  /** 判据用：把记账清空。放在生产模块里是因为「窗口过期」与「清空」必须是同一份逻辑。 */
  function reset() {
    book.clear();
    return snapshot();
  }

  return { report, ok, snapshot, reset, WINDOW_MS, DEGRADE_AT, TEXT };
}

module.exports = { create, TEXT, WINDOW_MS, DEGRADE_AT };
