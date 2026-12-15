/**
 * 指标口径（方案要求：没有口径的数字不进报告）
 *
 * 为什么需要这个文件：之前几轮讨论里出现过互相矛盾的数字（48MP 首帧 183 / 319 / 398ms），
 * 原因都是「量的东西不一样」——只量解码、量到上传、量到可见，是三件事。
 * 所以从 P0 起，任何性能数字必须是 Metric 结构，且带 n / env / scenario。
 */

/** 采样统计：单次测量一律不可信（S4 实测同配置极差 160ms） */
export interface Sample {
  /** 采样次数 */
  n: number;
  /** 中位数 */
  p50: number;
  /** 95 分位 */
  p95: number;
  min: number;
  max: number;
}

export type MetricUnit = 'ms' | 'MB' | 'px' | 'fps' | 'count' | 'KB';

/**
 * 判定用哪个统计量。
 *
 * 存在的理由：P0 复测发现 `budget` 一直是拿 p50 判的，而报告表格里 p50 与 p95 并排写，
 * 读者会把「48MP 340ms」理解成 p95 也达标（实测那一轮 p95 345.6 已经超了）。
 * 现在把这个选择写成 Metric 的显式字段，并在输出里打出来，谁都不必猜。
 */
export type BudgetBasis = 'p50' | 'p95';

/** 测量环境：缺任何一项，数字都不可比 */
export interface MetricEnv {
  electron: string;
  chrome: string;
  node: string;
  /** 平台 + 架构，例如 win32-x64 */
  platform: string;
  /** GPU 渲染器串，例如 "ANGLE (NVIDIA GeForce RTX 2060 Direct3D11)" */
  gpu: string;
  /** MAX_TEXTURE_SIZE，决定是否必须瓦片 */
  maxTexture: number;
  cpu: string;
  cores: number;
  /** 是否打包态（asar 内），开发态与打包态不能混比 */
  packaged: boolean;
}

export interface Metric {
  /** 稳定 id，例如 'open.firstFrame.48mp'；跨版本必须同名才能比 */
  id: string;
  unit: MetricUnit;
  /** 场景描述：一句话说清「量的是哪一段」 */
  scenario: string;
  /** 采样统计 */
  sample: Sample;
  env: MetricEnv;
  /** ISO 时间 */
  at: string;
  /** 关联的样本文件与尺寸 */
  asset?: { name: string; w: number; h: number; bytes: number };
  /** 门禁阈值，无门禁则省略 */
  budget?: number;
  /** budget 判的是哪个统计量，缺省 p50。报告表头必须写清，否则会被读成 p95 也达标 */
  budgetOn?: BudgetBasis;
  /**
   * p95 的独立上限。用于「中位达标但抖动离谱」的情况：
   * 只靠 p50 会把偶发的长尾完全放过，只靠 p95 又会让开发机上的噪声变成假红。
   */
  p95Max?: number;
  /** 判定：pass / fail / info（info = 仅观测，不设门禁） */
  verdict: 'pass' | 'fail' | 'info';
}

/** 从一组原始采样构造带统计的 Metric */
export function metric(
  id: string,
  unit: MetricUnit,
  scenario: string,
  values: number[],
  env: MetricEnv,
  extra: Partial<Pick<Metric, 'asset' | 'budget' | 'budgetOn' | 'p95Max'>> = {}
): Metric {
  if (!values.length) throw new Error(`metric ${id}: 无采样`);
  const s = [...values].sort((a, b) => a - b);
  const pick = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  const budget = extra.budget;
  const p50 = round(pick(0.5));
  const p95 = round(pick(0.95));
  const basis: BudgetBasis = extra.budgetOn || 'p50';

  let verdict: Metric['verdict'] = 'info';
  if (budget != null || extra.p95Max != null) {
    const judged = basis === 'p95' ? p95 : p50;
    const overBudget = budget != null && judged > budget;
    const overJitter = extra.p95Max != null && p95 > extra.p95Max;
    verdict = overBudget || overJitter ? 'fail' : 'pass';
  }

  return {
    id,
    unit,
    scenario,
    sample: {
      n: s.length,
      p50,
      p95,
      min: round(s[0]),
      max: round(s[s.length - 1])
    },
    env,
    at: new Date().toISOString(),
    asset: extra.asset,
    budget,
    budgetOn: budget != null ? basis : undefined,
    p95Max: extra.p95Max,
    verdict
  };
}

function round(v: number): number {
  return Math.round(v * 10) / 10;
}

/** 门禁报告：一组 Metric 的汇总判定 */
export interface GateReport {
  ok: boolean;
  /** 落盘路径（由调用方填） */
  at: string;
  metrics: Metric[];
  failed: string[];
}

export function gateReport(metrics: Metric[]): GateReport {
  const failed = metrics.filter((m) => m.verdict === 'fail').map((m) => m.id);
  return { ok: failed.length === 0, at: new Date().toISOString(), metrics, failed };
}

/** 终端友好的一行摘要 */
export function formatMetric(m: Metric): string {
  const s = m.sample;
  // 门限写明判定对象：`≤340(p50)` 与 `p95≤391` 是两条不同的线，不能混着看
  const b = m.budget == null ? '' : ` ≤${m.budget}(${m.budgetOn || 'p50'})`;
  const j = m.p95Max == null ? '' : ` p95≤${m.p95Max}`;
  return `${m.verdict === 'fail' ? 'FAIL' : m.verdict === 'pass' ? 'PASS' : 'INFO'}  ${m.id.padEnd(28)} p50=${s.p50}${m.unit} p95=${s.p95} (n=${s.n}, ${s.min}~${s.max})${b}${j}`;
}
