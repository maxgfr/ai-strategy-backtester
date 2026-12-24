import { describe, expect, it } from 'vitest'
import { PSAR, psar } from '../psar'

const candle = (high: number, low: number, i = 0) => ({
  time: i,
  high,
  low,
  close: (high + low) / 2,
})

describe('psar', () => {
  it('turns above the price when a rising trend breaks, and below when it recovers', () => {
    const candles = [
      candle(101, 99),
      candle(105, 103),
      candle(110, 108),
      candle(100, 95), // falls through the stop: it moves to the peak of the trend
      candle(95, 90),
      candle(112, 108), // rises through the stop: it moves to the trough
    ]

    // 1: starts on the previous low, 99
    // 2: 99 + 0.02 * (101 - 99) = 99.04, not above the lows before it (103, 99)
    // 3: reversal at the peak, 110; the trend now looks at its trough, 95
    // 4: 110 + 0.02 * (95 - 110) = 109.7, raised to the high two candles back, 110
    // 5: 110 + 0.04 * (90 - 110) = 109.2, passed by 112: reversal at the trough
    const values = psar(candles)
    expect(values[0]).toBe(99)
    expect(values[1]).toBeCloseTo(99, 9)
    expect(values[2]).toBe(110)
    expect(values[3]).toBeCloseTo(110, 9)
    expect(values[4]).toBe(90)
  })

  it('is on both sides of a price that goes up and down', () => {
    const candles = Array.from({ length: 200 }, (_, i) => {
      const price = 100 + 20 * Math.sin(i / 10)
      return candle(price + 1, price - 1)
    })
    const values = psar(candles)
    const above = values.filter((v, i) => v > candles[i + 1].close).length
    expect(above).toBeGreaterThan(50)
    expect(above).toBeLessThan(150)
  })

  it('replaces the last candle without changing the ones before', () => {
    const candles = Array.from({ length: 60 }, (_, i) => {
      const price = 100 + 20 * Math.sin(i / 5)
      return candle(price + 1, price - 1, i)
    })
    const live = PSAR({ candles: candles.slice(0, 2) })
    for (const c of candles.slice(2)) {
      live.update({ ...c, high: c.high + 30, low: c.low - 30 })
      live.update(c)
    }
    expect(live.result()).toEqual(PSAR({ candles }).result())
  })
})
