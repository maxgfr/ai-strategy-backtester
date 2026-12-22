import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { getKline } from 'binance-historical'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { readAndLoadData, readJsonData } from '../data'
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
