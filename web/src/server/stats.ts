/**
 * Small, dependency-free statistics for experiments. Pure functions only.
 * Significance is p < 0.05 (two-sided) and both variants must reach the minimum sample size;
 * "almost significant" is never rounded up.
 */

export const SIGNIFICANCE = 0.05;

export const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** Sample variance (n - 1 denominator). 0 for fewer than two values. */
export function variance(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1);
}

/** Natural log of the gamma function (Lanczos approximation, g = 7). */
export function lnGamma(x: number): number {
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  const xx = x - 1;
  let a = c[0]!;
  const t = xx + 7.5;
  for (let i = 1; i < 9; i++) a += c[i]! / (xx + i);
  return 0.5 * Math.log(2 * Math.PI) + (xx + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Continued fraction for the incomplete beta function (modified Lentz). */
function betaCf(x: number, a: number, b: number): number {
  const TINY = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  return h;
}

/** Regularized incomplete beta function I_x(a, b). */
export function regIncBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betaCf(x, a, b)) / a : 1 - (bt * betaCf(1 - x, b, a)) / b;
}

/** Two-sided p-value of a t statistic with `df` degrees of freedom. */
export function tTwoSidedP(t: number, df: number): number {
  if (!Number.isFinite(t) || !(df > 0)) return 1;
  return Math.min(1, Math.max(0, regIncBeta(df / (df + t * t), df / 2, 0.5)));
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf, error < 1.5e-7). */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

export type TestResult = { statistic: number; pValue: number; df?: number };

/** Welch's unequal-variance t-test (two-sided). Needs at least two values per group. */
export function welchTTest(a: number[], b: number[]): TestResult | null {
  if (a.length < 2 || b.length < 2) return null;
  const va = variance(a) / a.length;
  const vb = variance(b) / b.length;
  const se2 = va + vb;
  const diff = mean(a) - mean(b);
  if (se2 === 0) return { statistic: diff === 0 ? 0 : Math.sign(diff) * Infinity, pValue: diff === 0 ? 1 : 0, df: a.length + b.length - 2 };
  const t = diff / Math.sqrt(se2);
  const df = se2 ** 2 / ((va ** 2) / (a.length - 1) + (vb ** 2) / (b.length - 1));
  return { statistic: t, pValue: tTwoSidedP(t, df), df };
}

/** Two-proportion z-test (pooled, two-sided): successes out of trials per group. */
export function twoProportionZTest(successA: number, nA: number, successB: number, nB: number): TestResult | null {
  if (nA <= 0 || nB <= 0 || successA < 0 || successB < 0 || successA > nA || successB > nB) return null;
  const pooled = (successA + successB) / (nA + nB);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / nA + 1 / nB));
  if (se === 0) return { statistic: 0, pValue: 1 };
  const z = (successA / nA - successB / nB) / se;
  return { statistic: z, pValue: Math.min(1, 2 * (1 - normalCdf(Math.abs(z)))) };
}

export type VariantComparison = {
  status: "insufficient_data" | "no_significant_difference" | "significant";
  pValue?: number;
  meanA: number;
  meanB: number;
  liftPct?: number;
  nA: number;
  nB: number;
  explanation: string;
};

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(2));

/** Compares two samples. Both must reach `minSample`; significance needs p < 0.05. */
export function compareVariants(input: { a: number[]; b: number[]; minSample: number }): VariantComparison {
  const a = input.a.filter(Number.isFinite);
  const b = input.b.filter(Number.isFinite);
  const min = Math.max(2, Math.floor(input.minSample));
  const meanA = mean(a);
  const meanB = mean(b);
  const base = { meanA, meanB, nA: a.length, nB: b.length };
  if (a.length < min || b.length < min) {
    return {
      ...base,
      status: "insufficient_data",
      explanation: `Insufficient data: variant A has ${a.length} and variant B has ${b.length} measured posts; each needs at least ${min}. No conclusion can be drawn yet.`,
    };
  }
  const test = welchTTest(a, b);
  if (!test) return { ...base, status: "insufficient_data", explanation: "Insufficient data to run a significance test." };
  const lift = meanB === 0 ? undefined : ((meanA - meanB) / Math.abs(meanB)) * 100;
  const p = test.pValue;
  const sig = p < SIGNIFICANCE;
  const liftText = lift === undefined ? "" : ` Variant A is ${fmt(Math.abs(lift))}% ${lift >= 0 ? "above" : "below"} B.`;
  return {
    ...base,
    status: sig ? "significant" : "no_significant_difference",
    pValue: p,
    liftPct: lift,
    explanation: sig
      ? `Variant A averaged ${fmt(meanA)} (n=${a.length}) and B ${fmt(meanB)} (n=${b.length}); Welch t-test p=${p.toFixed(4)} (< ${SIGNIFICANCE}).${liftText}`
      : `No significant difference: A averaged ${fmt(meanA)} (n=${a.length}) and B ${fmt(meanB)} (n=${b.length}); Welch t-test p=${p.toFixed(4)} (needs < ${SIGNIFICANCE}). The gap may be chance.`,
  };
}
