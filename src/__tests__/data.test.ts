import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { getKline } from 'binance-historical'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  dataFileName,
  findGaps,
  readAndLoadData,
  readJsonData,
  selectRange,
} from '../data'
import type { CandleStick } from '../types'

vi.mock('binance-historical', () => ({ getKline: vi.fn() }))

const TEST_DIR = resolve(import.meta.dirname, '../../tmp/test-data')

beforeEach(() => {
  mkdirSync(TEST_DIR, { recursive: true })
})

afterEach(() => {
  if (existsSync(TEST_DIR)) {
    rmSync(TEST_DIR, { recursive: true })
  }
})

describe('readJsonData', () => {
  test('reads and parses candle data from JSON file', () => {
    const filePath = resolve(TEST_DIR, 'candles.json')
    const candles: CandleStick[] = [
      {
        open: 100,
        high: 110,
        low: 95,
        close: 105,
        volume: 1000,
        time: 1672531200,
      },
      {
        open: 105,
        high: 115,
        low: 100,
        close: 112,
        volume: 1200,
        time: 1672545600,
      },
    ]
    writeFileSync(filePath, JSON.stringify(candles))

    const result = readJsonData(filePath)

    expect(result).toHaveLength(2)
    expect(result[0].open).toBe(100)
    expect(result[0].close).toBe(105)
    expect(result[1].volume).toBe(1200)
  })

  test('throws on non-existent file', () => {
    expect(() => readJsonData(resolve(TEST_DIR, 'nope.json'))).toThrow()
  })
})

describe('readAndLoadData', () => {
  const load = (file: string) =>
    readAndLoadData(
      '4h',
      'BTCUSDT',
      new Date('2024-01-01'),
      new Date('2024-01-02'),
      file,
    )

  test('does not cache an empty answer', async () => {
    const filePath = resolve(TEST_DIR, 'empty.json')
    vi.mocked(getKline).mockResolvedValue([])
    expect(await load(filePath)).toEqual([])
    expect(existsSync(filePath)).toBe(false)
  })

  test('downloads again when an older run cached an empty answer', async () => {
    const filePath = resolve(TEST_DIR, 'stale.json')
    writeFileSync(filePath, '[]')
    vi.mocked(getKline).mockResolvedValue([
      {
        openTime: 1704067200000,
        open: '100',
        high: '110',
        low: '90',
        close: '105',
        volume: '7',
        closeTime: 1704081599999,
        quoteAssetVolume: '700',
        trades: 3,
        takerBaseAssetVolume: '1',
        takerQuoteAssetVolume: '100',
        ignored: '0',
      },
    ])
    expect(await load(filePath)).toEqual([
      {
        open: 100,
        high: 110,
        low: 90,
        close: 105,
        volume: 7,
        time: 1704067200,
      },
    ])
    expect(readJsonData(filePath)).toHaveLength(1)
  })

  test('lets a download failure through without caching anything', async () => {
    const filePath = resolve(TEST_DIR, 'failed.json')
    vi.mocked(getKline).mockRejectedValue(new Error('HTTP 503'))
    await expect(load(filePath)).rejects.toThrow('HTTP 503')
    expect(existsSync(filePath)).toBe(false)
  })
})

const HOUR = 3600
const DAY_1 = Date.UTC(2024, 0, 1) / 1000
const at = (hours: number): CandleStick => ({
  open: 100,
  high: 110,
  low: 90,
  close: 105,
  volume: 7,
  time: DAY_1 + hours * HOUR,
})
const hours = (candles: CandleStick[]) =>
  candles.map((c) => (c.time - DAY_1) / HOUR)
/** What Binance answers for candles that open at these hours */
const klines = (opens: number[]) =>
  opens.map((hour) => ({
    openTime: at(hour).time * 1000,
    open: '100',
    high: '110',
    low: '90',
    close: '105',
    volume: '7',
    closeTime: (at(hour).time + 4 * HOUR) * 1000 - 1,
    quoteAssetVolume: '700',
    trades: 3,
    takerBaseAssetVolume: '1',
    takerQuoteAssetVolume: '100',
    ignored: '0',
  }))
const FULL_DAY = [0, 4, 8, 12, 16, 20]
const iso = (hour: number) => new Date(at(hour).time * 1000)

describe('candles of a range', () => {
  const load = (file: string, from = 0, to = 24, download = true) =>
    readAndLoadData('4h', 'BTCUSDT', iso(from), iso(to), file, download)
  const cache = (name: string, opens: number[]) => {
    const file = resolve(TEST_DIR, name)
    writeFileSync(file, JSON.stringify(opens.map(at)))
    return file
  }

  beforeEach(() => {
    vi.mocked(getKline).mockReset()
  })

  test('never returns a cached candle from before the start or after the end', async () => {
    const file = cache('full.json', FULL_DAY)
    expect(hours(await load(file, 12))).toEqual([12, 16, 20])
    expect(hours(await load(file, 0, 12))).toEqual([0, 4, 8])
    expect(getKline).not.toHaveBeenCalled()
  })

  test('leaves out a candle that a bound cuts in two', async () => {
    const file = cache('cut.json', FULL_DAY)
    // 04:00 to 08:00 holds prices from before 05:00, 16:00 to 20:00 from after 19:00
    expect(hours(await load(file, 5, 19))).toEqual([8, 12])
    expect(getKline).not.toHaveBeenCalled()
  })

  test('downloads again a cached file that misses candles', async () => {
    const file = cache('one.json', [0])
    vi.mocked(getKline).mockResolvedValue(klines(FULL_DAY))
    expect(hours(await load(file))).toEqual(FULL_DAY)
    expect(hours(readJsonData(file))).toEqual(FULL_DAY)
    expect(await load(file)).toHaveLength(6)
    expect(getKline).toHaveBeenCalledTimes(1)
  })

  test.each([
    { name: 'at the start', opens: [4, 8, 12, 16, 20] },
    { name: 'in the middle', opens: [0, 4, 12, 16, 20] },
    { name: 'at the end', opens: [0, 4, 8, 12, 16] },
  ])('sees a candle missing $name', async ({ opens }) => {
    const file = cache('hole.json', opens)
    vi.mocked(getKline).mockResolvedValue(klines(FULL_DAY))
    expect(await load(file)).toHaveLength(6)
  })

  test('asks once for candles that Binance does not have', async () => {
    const file = resolve(TEST_DIR, 'outage.json')
    vi.mocked(getKline).mockResolvedValue(klines([8, 16]))
    expect(hours(await load(file))).toEqual([8, 16])
    expect(hours(await load(file))).toEqual([8, 16])
    expect(hours(await load(file, 8))).toEqual([8, 16])
    expect(getKline).toHaveBeenCalledTimes(1)
  })

  test('uses the same whole days for every range inside them', async () => {
    const file = resolve(TEST_DIR, 'days.json')
    vi.mocked(getKline).mockResolvedValue(klines(FULL_DAY))
    expect(hours(await load(file, 12))).toEqual([12, 16, 20])
    expect(getKline).toHaveBeenCalledWith('BTCUSDT', '4h', iso(0), iso(24))
    expect(await load(file)).toHaveLength(6)
    expect(getKline).toHaveBeenCalledTimes(1)
    const name = 'data/BTCUSDT_4h_2024-01-01_2024-01-02.json'
    expect(dataFileName('BTCUSDT', '4h', iso(0), iso(24))).toBe(name)
    expect(dataFileName('BTCUSDT', '4h', iso(12), iso(20))).toBe(name)
  })

  test('keeps the cached file when the download fails', async () => {
    const file = cache('kept.json', [0, 4])
    vi.mocked(getKline).mockRejectedValue(new Error('HTTP 503'))
    await expect(load(file)).rejects.toThrow('HTTP 503')
    expect(hours(readJsonData(file))).toEqual([0, 4])
  })

  test('keeps cached candles that Binance no longer gives', async () => {
    const file = cache('removed.json', [0, 4])
    vi.mocked(getKline).mockResolvedValue(klines([4, 8]))
    expect(hours(await load(file))).toEqual([0, 4, 8])
    vi.mocked(getKline).mockResolvedValue([])
    const other = cache('gone.json', [0, 4])
    expect(hours(await load(other))).toEqual([0, 4])
  })

  test('downloads again a file that cannot be read', async () => {
    const file = resolve(TEST_DIR, 'half.json')
    writeFileSync(file, '[{"open": 1')
    vi.mocked(getKline).mockResolvedValue(klines(FULL_DAY))
    expect(await load(file)).toHaveLength(6)
  })

  test('does not expect a candle that is not closed yet', async () => {
    vi.useFakeTimers({ now: iso(18), toFake: ['Date'] })
    try {
      const file = cache('today.json', [0, 4, 8, 12])
      expect(await load(file)).toHaveLength(4)
      expect(getKline).not.toHaveBeenCalled()
      // The next one closed at 20:00
      vi.setSystemTime(iso(20))
      vi.mocked(getKline).mockResolvedValue(klines([0, 4, 8, 12]))
      await load(file)
      expect(getKline).toHaveBeenCalledTimes(1)
      // It may only be late: it is asked for again
      vi.mocked(getKline).mockResolvedValue(klines([0, 4, 8, 12, 16]))
      expect(await load(file)).toHaveLength(5)
    } finally {
      vi.useRealTimers()
    }
  })

  test('reads the cache only when told so', async () => {
    const file = cache('worker.json', [0, 8])
    expect(hours(await load(file, 0, 24, false))).toEqual([0, 8])
    expect(getKline).not.toHaveBeenCalled()
  })

  test('finds gaps on the grid of the candles', () => {
    const find = (opens: number[], from: number, to: number) =>
      findGaps(opens.map(at), '4h', iso(from), iso(to)).map((gap) => [
        (gap.from - DAY_1) / HOUR,
        (gap.to - DAY_1) / HOUR,
      ])
    expect(find(FULL_DAY, 0, 24)).toEqual([])
    expect(find([4, 16], 0, 24)).toEqual([
      [0, 4],
      [8, 16],
      [20, 24],
    ])
    // From 5 to 19: only 8 and 12 fit
    expect(find([4, 16], 5, 19)).toEqual([[8, 16]])
    // A range with no candle at all
    expect(find([0, 4], 12, 24)).toEqual([[12, 24]])
  })

  test('uses the length of the interval', () => {
    const days = [0, 24, 48].map(at)
    expect(hours(selectRange(days, '1d', iso(12), iso(72)))).toEqual([24, 48])
    expect(hours(selectRange(days, '1d', iso(0), iso(60)))).toEqual([0, 24])
  })
})
