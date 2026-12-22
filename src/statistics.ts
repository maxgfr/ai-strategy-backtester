import { round } from './utils'

/**
 * One-sample, one-tailed t-test: is the mean of `values` greater than 0?
 * A losing strategy is never significant, however consistent its losses are.
 */
export function tTest(values: number[]): {
  tStatistic: number
  pValue: number
  isSignificant: boolean
} {
  if (values.length < 2) {
    return { tStatistic: 0, pValue: 1, isSignificant: false }
  }

  const n = values.length
  const mean = values.reduce((s, v) => s + v, 0) / n
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1)
  const stdErr = Math.sqrt(variance / n)

  if (stdErr === 0) {
    return {
      tStatistic: mean > 0 ? 9999 : mean < 0 ? -9999 : 0,
      pValue: mean > 0 ? 0 : 1,
      isSignificant: mean > 0,
    }
  }

  const t = mean / stdErr
  const pValue = studentUpperTail(t, n - 1)

  return {
    tStatistic: round(t, 4),
    pValue: round(pValue, 4),
    isSignificant: pValue < 0.05,
  }
}

/** P(T > t) for Student's t-distribution, exact for any whole number of degrees of freedom. */
function studentUpperTail(t: number, df: number): number {
  // Closed-form series of Abramowitz & Stegun 26.7.3 (odd df) and 26.7.4 (even df):
  // `central` is P(|T| < |t|)
  const theta = Math.atan(Math.abs(t) / Math.sqrt(df))
  const cos2 = Math.cos(theta) ** 2
  const isOdd = df % 2 === 1
  let term = isOdd ? Math.cos(theta) : 1
  let sum = df === 1 ? 0 : term
  for (let k = isOdd ? 3 : 2; k <= df - 2; k += 2) {
    term *= ((k - 1) / k) * cos2
    sum += term
  }
  const central = isOdd
    ? (2 / Math.PI) * (theta + Math.sin(theta) * sum)
    : Math.sin(theta) * sum
  const tail = Math.max(0, 1 - central) / 2
  return t > 0 ? tail : 1 - tail
}

/**
 * Monte Carlo simulation: draw as many trades as the backtest made, with
 * replacement, and compound them. Reordering the same trades would always end on
 * the same capital. Seeded, so a run gives the same figures every time.
 */
export function monteCarloSimulation(
  tradeProfits: number[],
  initialCapital: number,
  iterations = 1000,
): {
  median: number
  p5: number
  p95: number
  ruinProbability: number
} {
  if (tradeProfits.length === 0) {
    return { median: 0, p5: 0, p95: 0, ruinProbability: 0 }
  }

  // Convert absolute profits to percentage returns (relative to equity at time of trade)
  const tradeReturns: number[] = []
  let equity = initialCapital
  for (const profit of tradeProfits) {
    if (equity > 0) {
      tradeReturns.push(Math.max(profit / equity, -1))
    } else {
      tradeReturns.push(0)
    }
    equity = Math.max(equity + profit, 0)
  }

  const random = seededRandom(1)
  const finalCapitals: number[] = []
  let ruinCount = 0

  for (let i = 0; i < iterations; i++) {
    let capital = initialCapital
    let ruined = false

    for (let draw = 0; draw < tradeReturns.length; draw++) {
      capital *= 1 + tradeReturns[Math.floor(random() * tradeReturns.length)]
      if (capital <= 0) {
        ruined = true
        capital = 0
        break
      }
    }

    finalCapitals.push(capital)
    if (ruined) ruinCount++
  }

  finalCapitals.sort((a, b) => a - b)

  const p5Index = Math.floor(iterations * 0.05)
  const p50Index = Math.floor(iterations * 0.5)
  const p95Index = Math.floor(iterations * 0.95)

  return {
    median: round(finalCapitals[p50Index]),
    p5: round(finalCapitals[p5Index]),
    p95: round(finalCapitals[p95Index]),
    ruinProbability: round(ruinCount / iterations, 4),
  }
}

/** Mulberry32: small deterministic generator of numbers in [0, 1). */
function seededRandom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
