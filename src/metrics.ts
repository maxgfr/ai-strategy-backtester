import { round } from './utils'

const MINUTES_PER_YEAR = 365 * 24 * 60

/** Shown instead of Infinity, which JSON cannot store. */
export const UNBOUNDED = 9999

export type Drawdown = {
  /** Largest peak-to-trough loss, as a fraction of the peak */
  maxDrawdown: number
  /** Largest loss in quote currency: not always the same one */
  maxDrawdownAmount: number
  /** Longest, average and longest recovered time under a previous peak, in candles */
  longest: number
  average: number
  longestRecovered: number
}

/** `equity` holds the account value at each candle close, starting with the initial capital. */
export function computeDrawdown(equity: number[]): Drawdown {
  let maxDrawdown = 0
  let maxDrawdownAmount = 0
  let peak = equity[0] ?? 0
  let peakIndex = 0
  let underWater = false
  let longest = 0
  let longestRecovered = 0
  let total = 0
  let count = 0
  const record = (duration: number) => {
    longest = Math.max(longest, duration)
    total += duration
    count++
  }

  for (let i = 0; i < equity.length; i++) {
    if (equity[i] >= peak) {
      if (underWater) {
        record(i - peakIndex)
        longestRecovered = Math.max(longestRecovered, i - peakIndex)
      }
      underWater = false
      peak = equity[i]
      peakIndex = i
      continue
    }
    underWater = true
    const drawdown = (peak - equity[i]) / peak
    maxDrawdown = Math.max(maxDrawdown, drawdown)
    maxDrawdownAmount = Math.max(maxDrawdownAmount, peak - equity[i])
  }
  // Never recovered: the drawdown lasts until the end of the data
  if (underWater) record(equity.length - 1 - peakIndex)

  return {
    maxDrawdown,
    maxDrawdownAmount,
    longest,
    average: count === 0 ? 0 : total / count,
    longestRecovered,
  }
}

export type RiskRatios = {
  sharpe: number
  sortino: number
  calmar: number
  recoveryFactor: number
}

/**
 * Risk-adjusted ratios of a mark-to-market equity curve, risk-free rate 0.
 * - Sharpe: mean / sample standard deviation of the per-candle returns
 * - Sortino: mean / root mean square of the negative returns, over all candles
 *   (both annualized with the square root of the candles in a year)
 * - Calmar: compound annual growth rate / maximum drawdown
 * - Recovery factor: net profit / largest drawdown in quote currency
 */
export function computeRiskRatios(
  equity: number[],
  candleMinutes: number,
): RiskRatios {
  const returns: number[] = []
  for (let i = 1; i < equity.length; i++) {
    returns.push(equity[i - 1] > 0 ? equity[i] / equity[i - 1] - 1 : 0)
  }
  const n = returns.length
  if (n === 0) return { sharpe: 0, sortino: 0, calmar: 0, recoveryFactor: 0 }

  const mean = returns.reduce((s, r) => s + r, 0) / n
  const variance =
    n < 2 ? 0 : returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (n - 1)
  const deviation = Math.sqrt(variance)
  const downside = Math.sqrt(
    returns.reduce((s, r) => s + Math.min(r, 0) ** 2, 0) / n,
  )
  const annualization = Math.sqrt(MINUTES_PER_YEAR / candleMinutes)

  const { maxDrawdown, maxDrawdownAmount } = computeDrawdown(equity)
  const initial = equity[0]
  const final = equity[n]
  const years = (n * candleMinutes) / MINUTES_PER_YEAR
  const annualGrowth = (final / initial) ** (1 / years) - 1

  return {
    sharpe: deviation === 0 ? 0 : round((mean / deviation) * annualization),
    sortino:
      downside === 0
        ? mean > 0
          ? UNBOUNDED
          : 0
        : round((mean / downside) * annualization),
    calmar:
      maxDrawdown === 0
        ? 0
        : Math.min(UNBOUNDED, round(annualGrowth / maxDrawdown)),
    recoveryFactor:
      maxDrawdownAmount === 0
        ? 0
        : round((final - initial) / maxDrawdownAmount),
  }
}
