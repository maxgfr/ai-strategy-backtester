import { describe, expect, it } from 'vitest'
import { buildDbModel } from '../config'
import type { IDatabase } from '../database'
import { runBacktest, type SimulationOptions } from '../simulation'
import { catalog } from '../strategies/custom/catalog'
import { createCustomStrategy } from '../strategies/custom/engine'
import type { Signal, StrategyFn } from '../strategies/types'
import { getTimeframeMinutes } from '../timeframes'
import type { BinanceInterval, CandleStick, DbSchema } from '../types'

const START = Date.UTC(2024, 0, 1) / 1000
const FOUR_HOURS = 4 * 3600

type Ohlc = [open: number, high: number, low: number, close: number]
const flat = (price: number): Ohlc => [price, price, price, price]
const toCandles = (rows: Ohlc[], step = FOUR_HOURS): CandleStick[] =>
  rows.map(([open, high, low, close], i) => ({
    open,
    high,
    low,
    close,
    volume: 1000,
    time: START + i * step,
  }))

const NO_COSTS: SimulationOptions = {
  leverage: 1,
  fundingRate: 0,
  slippage: 0,
  makerFee: 0,
  takerFee: 0,
}

/** Runs the real engine; `signals` maps a candle index to the signal of its close. */
function backtest(
  rows: Ohlc[],
  signals: Record<number, Signal> | StrategyFn,
  opts: Partial<SimulationOptions> = {},
  interval: BinanceInterval = '4h',
): DbSchema {
  const data: DbSchema = buildDbModel('TESTUSDT', interval)
  const db: IDatabase = {
    get: (key) => data[key],
    set: (key, value) => {
      Object.assign(data, { [key]: value })
    },
    push: (key, value) => data[key].push(value),
    flush: () => {},
  }
  const strategy: StrategyFn =
    typeof signals === 'function'
      ? signals
      : (window) => signals[window.length - 1] ?? null
  const candles = toCandles(rows, getTimeframeMinutes(interval) * 60)
  runBacktest(candles, strategy, db, 1000, interval, {
    ...NO_COSTS,
    ...opts,
  })
  return data
}

describe('fills', () => {
  it('fills a signal at the next open, never at the close that produced it', () => {
    const result = backtest(
      [flat(100), flat(110), flat(110), flat(121), flat(130)],
      { 0: 'buy', 2: 'sell' },
    )
    expect(result.historicPosition.map((p) => p.price)).toEqual([110, 121])
    expect(result.historicPosition[0].date).toBe('2024-01-01T04:00:00.000Z')
    expect(result.lastPositionMoney).toBeCloseTo(1100, 9)
  })

  it('only shows closed candles to the strategy', () => {
    const seen: number[][] = []
    backtest([flat(1), flat(2), flat(3)], (window) => {
      seen.push(window.map((c) => c.close))
      return null
    })
    expect(seen).toEqual([[1], [1, 2]])
  })

  it('charges both fees to the trade', () => {
    const result = backtest(
      [flat(100), flat(100), flat(110), flat(110)],
      { 0: 'buy', 1: 'sell' },
      { makerFee: 0.01, takerFee: 0.01 },
    )
    // 1000 - 10 = 990 buys 9.9; 9.9 * 110 = 1089, minus 10.89 = 1078.11
    expect(result.lastPositionMoney).toBeCloseTo(1078.11, 9)
    expect(result.historicPosition[1].tradeProfit).toBeCloseTo(78.11, 9)
    expect(result.totalFeesEstimate).toBe(20.89)
    expect(result.returnIfFees2x).toBe(57.22)
  })

  it('calls a trade that only loses its fees a loss', () => {
    const result = backtest(
      [flat(100), flat(100), flat(100.5), flat(100.5)],
      { 0: 'buy', 1: 'sell' },
      { makerFee: 0.004, takerFee: 0.004 },
    )
    expect(result.lastPositionMoney).toBeLessThan(1000)
    expect(result.successPosition).toBe(0)
    expect(result.failedPosition).toBe(1)
  })

  it('applies slippage against the trader on both sides', () => {
    const result = backtest(
      [flat(100), flat(100), flat(100), flat(100)],
      { 0: 'buy', 1: 'sell' },
      { slippage: 0.01 },
    )
    expect(result.historicPosition.map((p) => p.price)).toEqual([101, 99])
    // Entry: 1000 / 101 units, 1 dearer; exit: the same units, 1 cheaper
    expect(result.returnIfSlippage2x).toBeCloseTo(-39.6, 1)
  })
})

describe('stops', () => {
  it('fills a stop jumped by a gap at the open, not at the stop price', () => {
    const long = backtest(
      [flat(100), flat(100), [80, 85, 75, 82], flat(82)],
      { 0: 'buy' },
      { stopLossPct: 0.1 },
    )
    expect(long.historicPosition[1].price).toBe(80)
    const short = backtest(
      [flat(100), flat(100), [120, 125, 115, 118], flat(118)],
      { 0: 'short' },
      { stopLossPct: 0.1 },
    )
    expect(short.historicPosition[1].price).toBe(120)
  })

  it('checks stops inside the entry candle', () => {
    const result = backtest(
      [flat(100), [100, 101, 85, 95], flat(95)],
      { 0: 'buy' },
      { stopLossPct: 0.1 },
    )
    expect(result.historicPosition[1].price).toBe(90)
  })

  it('exits at the nearest stop when a candle crosses both', () => {
    const result = backtest(
      [
        flat(100),
        flat(100),
        [130, 150, 130, 145],
        [140, 140, 85, 90],
        flat(90),
      ],
      { 0: 'buy' },
      { stopLossPct: 0.1, trailingStopPct: 0.2 },
    )
    // Trailing stop at 150 * 0.8 = 120 is met before the stop loss at 90
    expect(result.historicPosition[1].price).toBe(120)
  })

  it('does not raise a trailing stop with a high that may come after the low', () => {
    const result = backtest(
      [flat(100), flat(100), [95, 110, 85, 108], flat(108)],
      { 0: 'buy' },
      { trailingStopPct: 0.1 },
    )
    // The stop known at the open is 90; 110 * 0.9 = 99 would be a better price
    expect(result.historicPosition[1].price).toBe(90)
  })

  it('moves a long trailing stop with a favorable opening gap', () => {
    const result = backtest(
      [flat(100), flat(100), [150, 150, 80, 85], flat(85)],
      { 0: 'buy' },
      { trailingStopPct: 0.1 },
    )
    // 1000 / 100 = 10 units. The open is a peak: 150 * 0.9 = 135, not 100 * 0.9
    // 10 * 135 = 1350
    expect(result.historicPosition[1].price).toBeCloseTo(135, 9)
    expect(result.lastPositionMoney).toBeCloseTo(1350, 9)
    // Best move seen: (150 - 100) / 100
    expect(result.avgMFE).toBe(50)
  })

  it('moves a short trailing stop with a favorable opening gap', () => {
    const result = backtest(
      [flat(100), flat(100), [50, 120, 50, 115], flat(115)],
      { 0: 'short' },
      { trailingStopPct: 0.1 },
    )
    // 10 units sold at 100. The open is a trough: 50 * 1.1 = 55, not 100 * 1.1
    // 1000 + 10 * (100 - 55) = 1450
    expect(result.historicPosition[1].price).toBeCloseTo(55, 9)
    expect(result.lastPositionMoney).toBeCloseTo(1450, 9)
  })

  it('keeps the position when a gap is not given back', () => {
    const result = backtest(
      [flat(100), flat(100), [150, 160, 140, 155], flat(155)],
      { 0: 'buy' },
      { trailingStopPct: 0.2 },
    )
    // Stop at 150 * 0.8 = 120 then 160 * 0.8 = 128, low of 140: sold at the end
    expect(result.historicPosition[1].price).toBe(155)
  })

  it('moves the trailing stop with the gap of the last candle too', () => {
    const result = backtest(
      [flat(100), flat(100), [150, 150, 80, 85]],
      { 0: 'buy' },
      { trailingStopPct: 0.1 },
    )
    expect(result.historicPosition[1].price).toBeCloseTo(135, 9)
  })

  it('lets a stop trigger before the liquidation price behind it', () => {
    const result = backtest(
      [flat(100), flat(100), [100, 100, 85, 88], flat(88)],
      { 0: 'buy' },
      { leverage: 10, stopLossPct: 0.05 },
    )
    // 100 units sold at 95: 500 lost, 500 left
    expect(result.historicPosition[1].price).toBe(95)
    expect(result.lastPositionMoney).toBeCloseTo(500, 9)
  })

  it('liquidates when the market opens past the liquidation price', () => {
    const result = backtest(
      [flat(100), flat(100), [80, 82, 78, 80], flat(80)],
      { 0: 'buy' },
      { leverage: 10, stopLossPct: 0.05 },
    )
    expect(result.lastPositionMoney).toBe(0)
  })

  it('liquidates an unleveraged short whose price doubles', () => {
    const result = backtest(
      [flat(100), flat(100), [100, 210, 100, 100], flat(50)],
      { 0: 'short' },
    )
    expect(result.lastPositionMoney).toBe(0)
  })

  it('still reports metrics when the last candle hits a stop', () => {
    const result = backtest(
      [flat(100), flat(100), [100, 100, 85, 88]],
      { 0: 'buy' },
      { stopLossPct: 0.1 },
    )
    expect(result.lastPositionMoney).toBeCloseTo(900, 9)
    expect(result.closePosition).toBe(1)
    expect(result.maxDrawdown).toBe('10%')
  })
})

describe('position sizing', () => {
  it.each([
    1, 2,
  ])('loses risk_per_trade at the stop with %ix leverage', (lev) => {
    const result = backtest(
      [flat(100), flat(100), [100, 100, 85, 88], flat(88)],
      { 0: 'buy' },
      { leverage: lev, stopLossPct: 0.1, riskPerTrade: 0.02 },
    )
    expect(result.lastPositionMoney).toBeCloseTo(980, 9)
    // The reserve is part of the account: it is not a drawdown
    expect(result.maxDrawdown).toBe('2%')
    expect(result.historicPosition[1].capital).toBeCloseTo(980, 9)
  })

  // The position P and its fee share the 1000: P = (1000 - fee * P) * leverage
  it.each([
    // P = 1000 * 5 / (1 + 0.01 * 5) = 4761.9048, fee 1% = 47.6190
    { side: 'buy', leverage: 5, fee: 0.01, position: 4761.9048, paid: 47.619 },
    // P = 1000 * 100 / (1 + 0.005 * 100) = 66666.6667, fee 0.5% = 333.3333
    {
      side: 'buy',
      leverage: 100,
      fee: 0.005,
      position: 66666.6667,
      paid: 333.3333,
    },
    {
      side: 'short',
      leverage: 100,
      fee: 0.005,
      position: 66666.6667,
      paid: 333.3333,
    },
    // P = 1000 / 1.01 = 990.0990, fee 1% = 9.9010
    { side: 'short', leverage: 1, fee: 0.01, position: 990.099, paid: 9.901 },
  ] as const)('charges the entry fee on the position itself: $side at $leverage x', ({
    side,
    leverage,
    fee,
    position,
    paid,
  }) => {
    const result = backtest(
      [flat(100), flat(100), flat(100)],
      { 0: side },
      { leverage, makerFee: fee },
    )
    const [entry] = result.historicPosition
    expect(entry.assets * 100).toBeCloseTo(position, 3)
    expect(entry.fee).toBeCloseTo(paid, 3)
    expect(result.lastPositionMoney).toBeCloseTo(1000 - paid, 3)
  })

  it('charges the same rule at the exit, on the reserve never', () => {
    const result = backtest(
      [flat(100), flat(100), flat(100)],
      { 0: 'buy' },
      {
        leverage: 2,
        makerFee: 0.01,
        takerFee: 0.01,
        stopLossPct: 0.1,
        riskPerTrade: 0.1,
      },
    )
    // Invested 0.1 / (0.1 * 2) = half: 500. P = 500 * 2 / 1.02 = 980.3922
    // Entry fee 9.8039 and exit fee 9.8039: 1000 - 19.6078 = 980.3922
    expect(result.historicPosition[0].fee).toBeCloseTo(9.8039, 4)
    expect(result.historicPosition[1].fee).toBeCloseTo(9.8039, 4)
    expect(result.lastPositionMoney).toBeCloseTo(980.3922, 4)
  })

  it('takes the fee of a spot purchase from what was bought', () => {
    const result = backtest(
      [flat(100), flat(100), flat(100)],
      { 0: 'buy' },
      { makerFee: 0.01 },
    )
    // 1000 is traded: 1% = 10, and 990 / 100 = 9.9 units are left
    expect(result.historicPosition[0].fee).toBeCloseTo(10, 9)
    expect(result.historicPosition[0].assets).toBeCloseTo(9.9, 9)
    // Same rule as Buy & Hold: buying once and holding cannot beat it
    expect(result.alpha).toBe(0)
  })
})

describe('account metrics', () => {
  it('measures the drawdown of an open position', () => {
    const result = backtest(
      [flat(100), flat(100), flat(60), flat(120), flat(120)],
      { 0: 'buy', 3: 'sell' },
    )
    expect(result.strategyReturnPct).toBe('20%')
    expect(result.maxDrawdown).toBe('40%')
  })

  it('charges funding every 8 hours to leveraged positions', () => {
    const rows = Array.from({ length: 6 }, () => flat(100))
    const signals: Record<number, Signal> = { 0: 'buy', 4: 'sell' }
    const opts = { leverage: 2, fundingRate: 0.001 }
    // Open from 04:00 to 20:00: 08:00 and 16:00, each 20 units * 100 * 0.1%
    const result = backtest(rows, signals, opts)
    expect(result.totalFundingPaid).toBe(4)
    expect(result.lastPositionMoney).toBeCloseTo(996, 9)
  })

  it.each([
    // Bought on Jan 2 at 00:00, sold on Jan 3 just before 00:00: 08:00 and 16:00
    // 1000 * 2 / 100 = 20 units, 20 * 100 * 0.1% = 2 each time
    { name: 'leveraged long', side: 'buy', leverage: 2, days: 2, cost: 4 },
    // 10 units: 1 each time
    { name: 'short', side: 'short', leverage: 1, days: 2, cost: 2 },
    // One more day: 08:00, 16:00, 00:00, then 08:00 and 16:00
    { name: 'two days', side: 'buy', leverage: 2, days: 3, cost: 10 },
    // Spot pays no funding
    { name: 'spot long', side: 'buy', leverage: 1, days: 2, cost: 0 },
  ] as const)('charges the funding of the last day: $name', ({
    side,
    leverage,
    days,
    cost,
  }) => {
    const result = backtest(
      Array.from({ length: days }, () => flat(100)),
      { 0: side },
      { leverage, fundingRate: 0.001 },
      '1d',
    )
    expect(result.totalFundingPaid).toBe(cost)
    expect(result.lastPositionMoney).toBeCloseTo(1000 - cost, 9)
    // The trade itself carries the cost
    expect(result.historicPosition[1].tradeProfit).toBeCloseTo(-cost, 9)
  })

  it.each([
    // The last candle runs from 04:00 to 08:00: sold just before the funding
    { interval: '4h', rows: 2, cost: 0 },
    // From 08:00, bought there, to 16:00: idem
    { interval: '8h', rows: 2, cost: 0 },
    // From 12:00 to 00:00: 16:00 only
    { interval: '12h', rows: 2, cost: 2 },
  ] as const)('counts the funding inside the last $interval candle', ({
    interval,
    rows,
    cost,
  }) => {
    const result = backtest(
      Array.from({ length: rows }, () => flat(100)),
      { 0: 'buy' },
      { leverage: 2, fundingRate: 0.001 },
      interval,
    )
    expect(result.totalFundingPaid).toBe(cost)
  })

  it('refuses an empty history', () => {
    expect(() => backtest([], {})).toThrow('No candles')
  })
})

describe('indicators seen by a strategy', () => {
  const candles = Array.from({ length: 220 }, (_, i) => {
    const close = 100 + Math.sin(i / 7) * 10 + (i % 5)
    return {
      time: START + i * FOUR_HOURS,
      open: close - 1,
      high: close + 2 + (i % 3),
      low: close - 3 - (i % 2),
      close,
      volume: 1000 + (i % 11) * 50,
    }
  })
  const defaults = (name: string) =>
    Object.fromEntries(catalog[name].params.map((p) => [p.name, p.default]))

  it.each(Object.keys(catalog))('%s never changes a past value', (name) => {
    const compute = catalog[name].compute
    const all = compute(candles, defaults(name))
    for (const length of [130, 175]) {
      const past = compute(candles.slice(0, length), defaults(name))
      expect(past.at(-1)).toEqual(all[all.length - 1 - (220 - length)])
    }
  })

  it('gives no signal while an indicator is warming up', () => {
    const above = (ref: string, indicator: string, op: '>' | '<' = '>') =>
      createCustomStrategy({
        name: 'warm-up',
        description: 'warm-up',
        indicators: { [indicator]: {} },
        buy: { mode: 'all', conditions: [['close', op, ref]] },
        sell: { mode: 'all', conditions: [['close', '<', 0]] },
      })
    const early = candles.slice(0, 3)
    expect(above('bollingerBands.upper', 'bollingerBands')(early)).toBeNull()
    expect(above('vwma', 'vwma')(early)).toBeNull()
    expect(above('dpo', 'dpo')(early)).toBeNull()
    expect(above('fisherTransform', 'fisherTransform')(early)).toBeNull()
  })
})
