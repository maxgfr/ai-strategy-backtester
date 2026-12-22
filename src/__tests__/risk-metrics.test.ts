import { describe, expect, it } from 'vitest'
import { computeDrawdown, computeRiskRatios } from '../metrics'

const YEAR = 365 * 24 * 60

// +10%, -10%, +10%
const EQUITY = [100, 110, 99, 108.9]

describe('risk metrics, checked by hand', () => {
  it('drawdown: 110 to 99 is 10%, never recovered', () => {
    const result = computeDrawdown(EQUITY)
    expect(result.maxDrawdown).toBeCloseTo(0.1, 12)
    expect(result.maxDrawdownAmount).toBeCloseTo(11, 12)
    expect(result.longest).toBe(2)
    expect(result.longestRecovered).toBe(0)
  })

  it('drawdown durations run from the peak to its recovery', () => {
    // Under 100 for 2 candles, then under 120 for 3
    const result = computeDrawdown([100, 90, 100, 120, 110, 115, 121])
    expect(result.longest).toBe(3)
    expect(result.longestRecovered).toBe(3)
    expect(result.average).toBe(2.5)
  })

  it('daily Sharpe and Sortino, annualized over 365 days', () => {
    // mean 1/30; sample deviation 0.2 / sqrt(3); downside sqrt(0.01 / 3)
    // 0.288675 * sqrt(365) = 5.52; 0.577350 * sqrt(365) = 11.03
    const result = computeRiskRatios(EQUITY, 24 * 60)
    expect(result.sharpe).toBe(5.52)
    expect(result.sortino).toBe(11.03)
  })

  it('Calmar and recovery factor over exactly one year', () => {
    // Growth 8.9% / drawdown 10%; profit 8.9 / loss of 11
    const result = computeRiskRatios(EQUITY, YEAR / 3)
    expect(result.calmar).toBe(0.89)
    expect(result.recoveryFactor).toBe(0.81)
  })

  it('recovery factor uses the largest loss of money, not of percentage', () => {
    // 100 to 50 loses 50 (50%), 1000 to 800 loses 200 (20%)
    // Profit 1100 - 100 = 1000, and 1000 / 200 = 5
    const equity = [100, 50, 1000, 800, 1100]
    expect(computeRiskRatios(equity, YEAR / 4).recoveryFactor).toBe(5)
    const { maxDrawdown, maxDrawdownAmount } = computeDrawdown(equity)
    expect(maxDrawdown).toBe(0.5)
    expect(maxDrawdownAmount).toBe(200)
  })

  it('Calmar compounds: 21% in two years is 10% a year', () => {
    // Drawdown 121 → 96.8 → 121 is 20%
    const result = computeRiskRatios([100, 121, 96.8, 121], (2 * YEAR) / 3)
    expect(result.calmar).toBe(0.5)
  })

  it('stays finite for a flat or ruined account', () => {
    expect(computeRiskRatios([100, 100, 100], 60)).toEqual({
      sharpe: 0,
      sortino: 0,
      calmar: 0,
      recoveryFactor: 0,
    })
    const ruined = computeRiskRatios([100, 0, 0], 60)
    expect(ruined.calmar).toBe(-1)
    expect(Object.values(ruined).every(Number.isFinite)).toBe(true)
  })
})
