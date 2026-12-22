import fs from 'node:fs'
import path from 'node:path'
import { getKline } from 'binance-historical'
import { logger } from './logger'
import { getTimeframeMinutes } from './timeframes'
import type { BinanceInterval, CandleStick } from './types'
import { isoDay } from './utils'

function validateCandles(candles: CandleStick[]): CandleStick[] {
  if (candles.length === 0) {
    logger.warn('Empty candle data received')
    return candles
  }

  const validated: CandleStick[] = []
  let prevTime = -1

  for (const c of candles) {
    if (
      Number.isNaN(c.open) ||
      Number.isNaN(c.high) ||
      Number.isNaN(c.low) ||
      Number.isNaN(c.close) ||
      Number.isNaN(c.volume)
    ) {
      logger.warn(`Skipping candle with NaN values at time ${c.time}`)
      continue
    }
    if (c.open <= 0 || c.high <= 0 || c.low <= 0 || c.close <= 0) {
      logger.warn(`Skipping candle with non-positive prices at time ${c.time}`)
      continue
    }
    // Fix OHLC inconsistency instead of discarding (immutable — create new object)
    let { high, low } = c
    if (high < Math.max(c.open, c.close) || low > Math.min(c.open, c.close)) {
      high = Math.max(c.open, high, c.close)
      low = Math.min(c.open, low, c.close)
    }
    // Skip duplicate or out-of-order timestamps
    if (c.time <= prevTime) {
      continue
    }
    prevTime = c.time
    validated.push({ ...c, high, low })
  }

  const skipped = candles.length - validated.length
  if (skipped > 0) {
    logger.warn(
      `Filtered ${skipped} invalid candles (${validated.length} remaining)`,
    )
  }

  return validated
}

export const readJsonData = (fileName: string): Array<CandleStick> => {
  const rawData = fs.readFileSync(fileName, 'utf-8')
  return validateCandles(JSON.parse(rawData))
}

const DAY_MS = 24 * 3600 * 1000
const wholeDays = (startDate: Date, endDate: Date): [Date, Date] => [
  new Date(Math.floor(startDate.getTime() / DAY_MS) * DAY_MS),
  new Date(Math.ceil(endDate.getTime() / DAY_MS) * DAY_MS),
]

/** The cache holds whole UTC days: every range inside them uses the same file. */
export const dataFileName = (
  pair: string,
  interval: string,
  startDate: Date,
  endDate: Date,
): string => {
  const [start, end] = wholeDays(startDate, endDate)
  return `data/${pair}_${interval}_${isoDay(start)}_${isoDay(end)}.json`
}

/**
 * Candles that lie entirely inside a range: opened at or after its start and
 * closed at or before its end. One that is cut by a bound is left out: it holds
 * prices of the other side.
 */
export const selectRange = <T extends { time: number }>(
  candles: T[],
  interval: string,
  startDate: Date,
  endDate: Date,
): T[] => {
  const step = getTimeframeMinutes(interval as BinanceInterval) * 60
  const start = startDate.getTime() / 1000
  const end = endDate.getTime() / 1000
  return candles.filter((c) => c.time >= start && c.time + step <= end)
}

/** Opening times, in seconds, of missing candles: from the first to before `to` */
export type Gap = { from: number; to: number }

/** Candles that a range should have and that the list does not. */
export function findGaps(
  candles: CandleStick[],
  interval: BinanceInterval,
  startDate: Date,
  endDate: Date,
): Gap[] {
  const step = getTimeframeMinutes(interval) * 60
  const start = startDate.getTime() / 1000
  const end = endDate.getTime() / 1000
  if (candles.length === 0) return []

  const gaps: Gap[] = []
  const add = (open: number, next: number) => {
    const from = open + Math.max(0, Math.ceil((start - open) / step)) * step
    const missing = Math.floor((Math.min(next, end) - from) / step)
    if (missing > 0) gaps.push({ from, to: from + missing * step })
  }
  const first = candles[0].time
  add(first - Math.max(0, Math.floor((first - start) / step)) * step, first)
  for (let i = 1; i < candles.length; i++) {
    add(candles[i - 1].time + step, candles[i].time)
  }
  add(candles[candles.length - 1].time + step, end)
  return gaps
}

export const countMissing = (gaps: Gap[], interval: BinanceInterval): number =>
  gaps.reduce((sum, { from, to }) => sum + (to - from), 0) /
  (getTimeframeMinutes(interval) * 60)

const describeGaps = (gaps: Gap[], interval: BinanceInterval): string => {
  const time = (seconds: number) =>
    new Date(seconds * 1000).toISOString().slice(0, 16)
  const shown = gaps
    .slice(0, 3)
    .map(({ from, to }) => `${time(from)} to ${time(to)}`)
  const more = gaps.length > 3 ? `, and ${gaps.length - 3} more` : ''
  return `${countMissing(gaps, interval)} candles missing (${shown.join(', ')}${more})`
}

function readCache(fileName: string): CandleStick[] {
  if (!fs.existsSync(fileName)) return []
  try {
    return readJsonData(fileName)
  } catch {
    logger.warn(`Unreadable ${fileName}: downloading it again`)
    return []
  }
}

/** Gaps that Binance itself confirmed, kept next to the candles. */
const gapsFileName = (fileName: string) =>
  fileName.replace(/(\.json)?$/, '.gaps.json')

function readKnownGaps(fileName: string): Gap[] {
  try {
    return JSON.parse(fs.readFileSync(gapsFileName(fileName), 'utf-8'))
  } catch {
    return [] // Never checked: the next step asks Binance
  }
}

/** Written aside then renamed: a reader never sees half a file. */
function writeJson(fileName: string, value: unknown): void {
  const temporary = `${fileName}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(value), 'utf-8')
  fs.renameSync(temporary, fileName)
}

/**
 * Candles of a range, from the cache or from Binance.
 *
 * A cached file that misses candles of the range is downloaded again. What
 * Binance does not have either (before the listing of the pair, after its
 * removal, during an outage) is remembered and only warned about. Without
 * `download`, the cache is used as it is: the workers of a run all read what
 * their parent has just checked.
 */
export const readAndLoadData = async (
  interval: BinanceInterval,
  pair: string,
  startDate: Date,
  endDate: Date,
  fileOutputName: string,
  download = true,
): Promise<Array<CandleStick>> => {
  const now = new Date()
  const end = endDate < now ? endDate : now
  const select = (candles: CandleStick[]) =>
    selectRange(candles, interval, startDate, endDate)

  const cached = readCache(fileOutputName)
  if (!download) return select(cached)
  if (cached.length > 0) {
    const gaps = findGaps(cached, interval, startDate, end)
    const known = readKnownGaps(fileOutputName)
    if (
      gaps.every((gap) =>
        known.some((k) => k.from <= gap.from && gap.to <= k.to),
      )
    ) {
      if (gaps.length > 0) {
        logger.warn(
          `${pair} ${interval}: ${describeGaps(gaps, interval)}, Binance has none`,
        )
      }
      return select(cached)
    }
    logger.warn(
      `${fileOutputName}: ${describeGaps(gaps, interval)}, downloading it again`,
    )
  }

  const [from, to] = wholeDays(startDate, endDate)
  logger.info(
    `Downloading ${pair} ${interval} from ${from.toISOString()} to ${to.toISOString()}`,
  )
  const klines = await getKline(pair, interval, from, to)
  const downloaded = validateCandles(
    klines.map((k) => ({
      open: Number.parseFloat(k.open),
      high: Number.parseFloat(k.high),
      low: Number.parseFloat(k.low),
      close: Number.parseFloat(k.close),
      volume: Number.parseFloat(k.volume),
      time: Math.floor(k.openTime / 1000),
    })),
  )
  // Binance may forget a pair: a candle that was cached is never lost
  const byTime = new Map(
    [...cached, ...downloaded].map((candle) => [candle.time, candle]),
  )
  const candles = [...byTime.values()].sort((a, b) => a.time - b.time)
  // An empty answer is not cached: the pair may be listed by the next run
  if (candles.length === 0) return candles

  // The last day is not taken as final: Binance may still be publishing it
  const settled = new Date(Math.min(to.getTime(), now.getTime() - DAY_MS))
  const gaps = findGaps(candles, interval, from, settled)
  fs.mkdirSync(path.dirname(fileOutputName), { recursive: true })
  writeJson(fileOutputName, candles)
  writeJson(gapsFileName(fileOutputName), gaps)
  logger.info(`Saved ${candles.length} candles to ${fileOutputName}`)
  const missing = findGaps(candles, interval, startDate, end)
  if (missing.length > 0) {
    logger.warn(
      `${pair} ${interval}: ${describeGaps(missing, interval)}, Binance has none`,
    )
  }
  return select(candles)
}
