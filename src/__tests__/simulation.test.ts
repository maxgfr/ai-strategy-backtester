import { describe, expect, test } from 'vitest'
import { buildDbModel } from '../config'
import type { IDatabase } from '../database'
import { runBacktest, type SimulationOptions } from '../simulation'
import { getStrategy, listStrategies } from '../strategies/registry'
import type { PositionType, Signal } from '../strategies/types'
import type { CandleStick, DbSchema } from '../types'

type Candle = Partial<CandleStick> & { close: number }

const START = Date.UTC(2024, 0, 1) / 1000
const toCandles = (rows: Candle[]): CandleStick[] =>
  rows.map((row, i) => ({
    open: row.close,
    high: Math.max(row.open ?? row.close, row.close),
    low: Math.min(row.open ?? row.close, row.close),
    volume: 1000,
    time: START + i * 4 * 3600,
    ...row,
  }))

/** Runs the real engine; `signals` maps a candle index to the signal of its close. */
function simulate(
  rows: Candle[],
  signals: Record<number, Signal>,
  opts: Partial<SimulationOptions> = {},
): DbSchema {
  const data = buildDbModel('TESTUSDT', '4h')
  const db: IDatabase = {
    get: (key) => data[key],
    set: (key, value) => {
      Object.assign(data, { [key]: value })
    },
    push: (key, value) => data[key].push(value),
    flush: () => {},
  }
  runBacktest(
    toCandles(rows),
    (window) => signals[window.length - 1] ?? null,
    db,
    10000,
    '4h',
    {
      leverage: 1,
      fundingRate: 0,
      slippage: 0,
      makerFee: 0,
      takerFee: 0,
      ...opts,
    },
  )
  return data
}

describe('simulation metrics', () => {
  // Bought at 100, 110 and 95, sold at 120, 90 and 105
  const prices = [100, 100, 120, 110, 90, 95, 105, 105]
  const result = simulate(
    prices.map((close) => ({ close })),
    { 0: 'buy', 1: 'sell', 2: 'buy', 3: 'sell', 4: 'buy', 5: 'sell' },
  )
  // 10000 * 1.2 = 12000, * 90 / 110 = 9818.18, * 105 / 95 = 10851.67
  const profits = [2000, -2181.8182, 1033.4928]

  test('counts wins and losses correctly', () => {
    const trades = result.historicPosition
      .map((p) => p.tradeProfit)
      .filter((p) => p !== undefined)
    expect(trades).toHaveLength(3)
    for (const [i, profit] of profits.entries()) {
      expect(trades[i]).toBeCloseTo(profit, 4)
    }
    expect(result.closePosition).toBe(3)
    expect(result.successPosition).toBe(2)
    expect(result.failedPosition).toBe(1)
    expect(result.percentagePosition).toBe('66.67%')
  })

  test('max drawdown calculation', () => {
    // From 12000 to 9818.18: 2181.82 / 12000 = 18.18%
    expect(result.maxDrawdown).toBe('18.18%')
  })

  test('profit factor calculation', () => {
    // (2000 + 1033.49) / 2181.82 = 1.39
    expect(result.profitFactor).toBe(1.39)
  })
})

describe('strategy function contract', () => {
  // Always the same market: every strategy of the repository has to find both a
  // way in and a way out. First rises, falls and jolts, then slow climbs with
  // wide candles, broken by sharp drops on a large volume
  const market = (() => {
    let seed = 7
    const random = () => {
      seed = (seed * 16807) % 2147483647
      return seed / 2147483647
    }
    let price = 100
    const candle = (change: number, wick: number, volume: number) => {
      const open = price
      price *= 1 + change
      return {
        open,
        close: price,
        high: Math.max(open, price) * (1 + wick),
        low: Math.min(open, price) * (1 - wick),
        volume,
      }
    }
    const drifts = [0.004, -0.006, 0.0005, 0.008, -0.003, -0.012, 0.005, 0.001]
    const trends = Array.from({ length: 1200 }, (_, i) => {
      const change = drifts[Math.floor(i / 50) % 8] + (random() - 0.5) * 0.03
      const volume = 1000 * (1 + random() + Math.abs(change) * 40)
      return candle(change, random() * 0.01, volume)
    })
    const climbs = Array.from({ length: 300 }, (_, i) =>
      i % 25 === 24
        ? candle(-0.05, 0.015, 10000)
        : candle(0.003 + (random() - 0.5) * 0.002, 0.015, 1000),
    )
    return toCandles([...trends, ...climbs])
  })()

  const names = listStrategies()

  test('finds the strategies of the repository', () => {
    expect(names.length).toBeGreaterThanOrEqual(24)
  })

  test.each(names)('%s opens and closes positions, one at a time', (name) => {
    const { fn } = getStrategy(name, '4h')
    const allowed: Record<PositionType, Signal[]> = {
      sell: ['buy', 'short'],
      buy: ['sell'],
      short: ['cover'],
    }
    const next: Record<Signal, PositionType> = {
      buy: 'buy',
      short: 'short',
      sell: 'sell',
      cover: 'sell',
    }
    let position: PositionType = 'sell'
    const seen = new Set<Signal>()
    for (let i = 1; i <= market.length; i++) {
      const signal = fn(market.slice(Math.max(0, i - 260), i), position)
      if (signal === null) continue
      expect(allowed[position]).toContain(signal)
      seen.add(signal)
      position = next[signal]
    }
    expect([...seen]).toEqual(expect.arrayContaining(['buy', 'sell']))
  })

  test.each([
    'supertrend',
    'pmax',
    'turtle',
    'ichimoku-cloud',
    'trend-momentum-rider',
  ])('%s buys a rise, and sells once it turns', (name) => {
    const { fn } = getStrategy(name, '4h')
    const calm = Array.from({ length: 210 }, (_, i) => 100 + (i % 2) * 0.1)
    const rise = Array.from({ length: 60 }, (_, i) => 101 * 1.01 ** i)
    const fall = Array.from({ length: 60 }, (_, i) => rise[59] * 0.98 ** i)
    const wide = (closes: number[]) =>
      toCandles(
        closes.map((close) => ({
          close,
          high: close * 1.002,
          low: close * 0.998,
        })),
      )
    expect(fn(wide([...calm, ...rise]), 'sell')).toBe('buy')
    expect(fn(wide([...calm, ...rise]), 'buy')).toBeNull()
    expect(fn(wide([...calm, ...rise, ...fall]), 'sell')).toBeNull()
    expect(fn(wide([...calm, ...rise, ...fall]), 'buy')).toBe('sell')
  })

  test('signal-based execution logic', () => {
    const types = (signals: Record<number, Signal>) =>
      simulate(
        Array.from({ length: 8 }, () => ({ close: 100 })),
        signals,
      ).historicPosition.map((p) => p.type)

    // The position left at the end is closed with the last candle
    expect(types({ 0: 'buy' })).toEqual(['buy', 'sell'])
    // Already bought: no second purchase
    expect(types({ 0: 'buy', 1: 'buy' })).toEqual(['buy', 'sell'])
    expect(types({ 0: 'buy', 1: 'sell', 2: 'short' })).toEqual([
      'buy',
      'sell',
      'short',
      'sell',
    ])
    // Already short, and a purchase does not turn a short into a long
    expect(types({ 0: 'short', 1: 'short', 2: 'buy' })).toEqual([
      'short',
      'sell',
    ])
    expect(types({ 0: 'short', 1: 'cover', 3: 'buy' })).toEqual([
      'short',
      'sell',
      'buy',
      'sell',
    ])
    // Nothing to close
    expect(types({ 0: 'cover', 1: 'sell' })).toEqual([])
    expect(types({})).toEqual([])
  })
})

describe('intra-candle stop loss', () => {
  const opts = { stopLossPct: 0.1, slippage: 0.001 }
  // The fill of the entry moves with the slippage, and the stop with it
  const LONG = 1000 * 1.001
  const SHORT = 1000 * 0.999
  const exit = (side: 'buy' | 'short', candle: Candle) =>
    simulate(
      [
        { close: 1000 },
        { close: 1000 },
        { open: 1000, ...candle },
        { close: candle.close },
      ],
      { 0: side, 2: side === 'buy' ? 'sell' : 'cover' },
      opts,
    ).historicPosition[1]

  test('long stop loss triggers when candle.low breaches stop price', () => {
    // Not at the close of 950
    const { price } = exit('buy', { low: 895, high: 1020, close: 950 })
    expect(price).toBeCloseTo(LONG * 0.9 * 0.999, 9)
  })

  test('long stop loss does NOT trigger if candle.low stays above stop price', () => {
    const { price } = exit('buy', { low: 905, high: 1020, close: 910 })
    expect(price).toBeCloseTo(910 * 0.999, 9)
  })

  test('long stop loss triggers exactly at stop price', () => {
    const { price } = exit('buy', { low: LONG * 0.9, high: 1010, close: 920 })
    expect(price).toBeCloseTo(LONG * 0.9 * 0.999, 9)
  })

  test('short stop loss triggers when candle.high breaches stop price', () => {
    const { price } = exit('short', { low: 980, high: 1150, close: 1050 })
    expect(price).toBeCloseTo(SHORT * 1.1 * 1.001, 9)
  })

  test('short stop loss does NOT trigger if candle.high stays below stop price', () => {
    const { price } = exit('short', { low: 980, high: 1090, close: 1050 })
    expect(price).toBeCloseTo(1050 * 1.001, 9)
  })
})

describe('intra-candle trailing stop', () => {
  const exit = (side: 'buy' | 'short', first: Candle, second: Candle) =>
    simulate(
      [
        { close: 1000 },
        { close: 1000 },
        first,
        second,
        { close: second.close },
      ],
      { 0: side },
      { trailingStopPct: 0.15, slippage: 0 },
    ).historicPosition[1]

  test('long trailing stop tracks peak via candle.high', () => {
    // 1200 * 0.85 = 1020
    const { price } = exit(
      'buy',
      { open: 1060, low: 1050, high: 1200, close: 1150 },
      { open: 1150, low: 1010, high: 1150, close: 1100 },
    )
    expect(price).toBeCloseTo(1020, 9)
  })

  test('long trailing stop does NOT trigger when low stays above trail level', () => {
    const { price } = exit(
      'buy',
      { open: 1060, low: 1050, high: 1200, close: 1150 },
      { open: 1150, low: 1025, high: 1180, close: 1100 },
    )
    expect(price).toBe(1100)
  })

  test('short trailing stop tracks trough via candle.low', () => {
    // 800 * 1.15 = 920
    const { price } = exit(
      'short',
      { open: 900, low: 800, high: 910, close: 850 },
      { open: 850, low: 850, high: 925, close: 900 },
    )
    expect(price).toBeCloseTo(920, 9)
  })

  test('short trailing stop does NOT trigger when high stays below trail level', () => {
    const { price } = exit(
      'short',
      { open: 900, low: 800, high: 910, close: 850 },
      { open: 850, low: 810, high: 915, close: 900 },
    )
    expect(price).toBe(900)
  })
})

describe('intra-candle MAE/MFE tracking', () => {
  const excursions = (side: 'buy' | 'short', ...candles: Candle[]) => {
    const { avgMAE, avgMFE } = simulate(
      [{ close: 1000 }, { close: 1000 }, ...candles],
      { 0: side },
    )
    return { avgMAE, avgMFE }
  }

  test('long MAE uses candle.low, MFE uses candle.high', () => {
    // (950 - 1000) / 1000 and (1100 - 1000) / 1000
    expect(excursions('buy', { low: 950, high: 1100, close: 1050 })).toEqual({
      avgMAE: -5,
      avgMFE: 10,
    })
  })

  test('long MAE keeps worst value across candles', () => {
    // -8% then only -4%; +5% then +8%
    expect(
      excursions(
        'buy',
        { low: 920, high: 1050, close: 1000 },
        { low: 960, high: 1080, close: 1000 },
      ),
    ).toEqual({ avgMAE: -8, avgMFE: 8 })
  })

  test('a sale at the next open counts that opening price', () => {
    // Bought at 100, sold by a signal at an open of 140, then of 60
    const sold = (open: number) =>
      simulate([{ close: 100 }, { close: 100 }, { open, close: 100 }], {
        0: 'buy',
        1: 'sell',
      })
    expect(sold(140)).toMatchObject({ avgMAE: 0, avgMFE: 40 })
    expect(sold(60)).toMatchObject({ avgMAE: -40, avgMFE: 0 })
  })

  test('short MAE uses candle.high (adverse), MFE uses candle.low (favorable)', () => {
    // (1000 - 1080) / 1000 and (1000 - 900) / 1000
    expect(excursions('short', { low: 900, high: 1080, close: 1000 })).toEqual({
      avgMAE: -8,
      avgMFE: 10,
    })
  })
})
