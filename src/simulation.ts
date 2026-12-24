import { fork } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  type AppConfig,
  buildDbModel,
  loadConfig,
  maxArraySizeForInterval,
  type StrategyConfig,
} from './config'
import { countMissing, dataFileName, findGaps, readAndLoadData } from './data'
import { Database, type IDatabase } from './database'
import { logger } from './logger'
import { computeDrawdown, computeRiskRatios, UNBOUNDED } from './metrics'
import { monteCarloSimulation, tTest } from './statistics'
import { getStrategy } from './strategies/registry'
import type { Signal, StrategyFn } from './strategies/types'
import { getTimeframeMinutes } from './timeframes'
import {
  executeBuy,
  executeCover,
  executeLiquidation,
  executeSell,
  executeShort,
} from './trade'
import type { BinanceInterval, CandleStick, LastPosition } from './types'
import {
  createUnique,
  dateLabel,
  formatTimestamp,
  isoDay,
  round,
} from './utils'

export type SimulationParams = {
  pair: string
  interval: BinanceInterval
  startDate: Date
  endDate: Date
  strategy?: string
}

type WorkerData = {
  configPath?: string
  interval: string
  pair: string
  startDateIso: string
  endDateIso: string
  strategyName: string
  dbPath: string
  stopLossPct?: number
  trailingStopPct?: number
  maxDrawdownPct?: number
  riskPerTrade?: number
}

/** Funding times after `prevTimeSec`, up to `currTimeSec` included. */
function countFundingPeriods(prevTimeSec: number, currTimeSec: number): number {
  const period = 8 * 3600 // 8 hours in seconds
  return Math.floor(currTimeSec / period) - Math.floor(prevTimeSec / period)
}

function computeTradeStats(db: IDatabase): void {
  const allPosition = db.get('historicPosition')
  let closePosition = 0
  let successPosition = 0
  let failedPosition = 0
  let longTrades = 0
  let shortTrades = 0
  let longWins = 0
  let shortWins = 0
  let longProfit = 0
  let shortProfit = 0

  for (let i = 0; i < allPosition.length; i++) {
    const pos = allPosition[i]
    if (pos.tradeProfit !== undefined) {
      closePosition++
      pos.tradeProfit > 0 ? successPosition++ : failedPosition++

      // Determine if this was a long or short trade by looking at the previous position
      const prevPos = i > 0 ? allPosition[i - 1] : undefined
      if (prevPos?.type === 'short') {
        shortTrades++
        shortProfit += pos.tradeProfit
        if (pos.tradeProfit > 0) shortWins++
      } else {
        longTrades++
        longProfit += pos.tradeProfit
        if (pos.tradeProfit > 0) longWins++
      }
    }
  }
  db.set('nbPosition', allPosition.length)
  db.set('closePosition', closePosition)
  db.set('successPosition', successPosition)
  db.set('failedPosition', failedPosition)
  db.set(
    'percentagePosition',
    closePosition === 0
      ? '0%'
      : `${round((successPosition / closePosition) * 100)}%`,
  )
  db.set('longTrades', longTrades)
  db.set('shortTrades', shortTrades)
  db.set('longWins', longWins)
  db.set('shortWins', shortWins)
  db.set('longProfit', round(longProfit))
  db.set('shortProfit', round(shortProfit))
}

function computeAdvancedMetrics(
  db: IDatabase,
  initialCapital: number,
  equity: number[],
  candleMinutes: number,
): void {
  const tradeProfits = db
    .get('historicPosition')
    .map((p) => p.tradeProfit)
    .filter((p) => p !== undefined)

  const wins = tradeProfits.filter((p) => p > 0)
  const losses = tradeProfits.filter((p) => p < 0)
  const grossProfit = wins.reduce((s, p) => s + p, 0)
  const grossLoss = Math.abs(losses.reduce((s, p) => s + p, 0))
  const n = tradeProfits.length
  const profitFactor =
    grossLoss === 0
      ? grossProfit > 0
        ? UNBOUNDED
        : 0
      : round(grossProfit / grossLoss)

  const drawdown = computeDrawdown(equity)
  const ratios = computeRiskRatios(equity, candleMinutes)
  const toDays = (candles: number) => round((candles * candleMinutes) / 1440)

  // Max consecutive wins/losses
  let maxConsWins = 0
  let maxConsLosses = 0
  let consWins = 0
  let consLosses = 0
  for (const p of tradeProfits) {
    if (p > 0) {
      consWins++
      consLosses = 0
      if (consWins > maxConsWins) maxConsWins = consWins
    } else if (p < 0) {
      consLosses++
      consWins = 0
      if (consLosses > maxConsLosses) maxConsLosses = consLosses
    }
    // breakeven (p === 0): don't affect streaks
  }

  // Statistical significance (t-test on trade profits)
  const { tStatistic, pValue, isSignificant } = tTest(tradeProfits)

  // Monte Carlo simulation
  const mc = monteCarloSimulation(tradeProfits, initialCapital)

  // Expectancy is the mean profit per trade: winRate × avgWin - lossRate × avgLoss
  const expectancy = n === 0 ? 0 : round((grossProfit - grossLoss) / n)

  db.set('profitFactor', profitFactor)
  db.set('maxDrawdown', `${round(drawdown.maxDrawdown * 100)}%`)
  db.set('sharpeRatio', ratios.sharpe)
  db.set('avgTradeProfit', expectancy)
  db.set('sortino', ratios.sortino)
  db.set('calmarRatio', ratios.calmar)
  db.set('recoveryFactor', ratios.recoveryFactor)
  db.set('avgWin', wins.length === 0 ? 0 : round(grossProfit / wins.length))
  db.set('avgLoss', losses.length === 0 ? 0 : round(grossLoss / losses.length))
  db.set('maxConsecutiveWins', maxConsWins)
  db.set('maxConsecutiveLosses', maxConsLosses)
  db.set('expectancy', expectancy)
  db.set('maxDrawdownDuration', toDays(drawdown.longest))
  db.set('avgDrawdownDuration', toDays(drawdown.average))
  db.set('timeToRecovery', toDays(drawdown.longestRecovered))
  db.set('tStatistic', tStatistic)
  db.set('pValue', pValue)
  db.set('isSignificant', isSignificant)
  db.set('monteCarloMedian', mc.median)
  db.set('monteCarlo5th', mc.p5)
  db.set('monteCarlo95th', mc.p95)
  db.set('ruinProbability', mc.ruinProbability)
}

export type SimulationOptions = {
  leverage: number
  stopLossPct?: number
  trailingStopPct?: number
  maxDrawdownPct?: number
  riskPerTrade?: number
  fundingRate: number
  slippage: number
  makerFee: number
  takerFee: number
}

type IntraCandleExit = {
  kind: 'stop' | 'liquidation'
  /** Market price at which the exit triggers, before slippage */
  price: number
}

/**
 * First exit level the market reaches inside a candle.
 *
 * A candle does not tell whether its high or its low came first, so levels known
 * at the open are tested first, nearest first, and the trailing stop only then
 * follows this candle's own extreme. The open itself is known: a favorable gap
 * moves the trailing stop before anything else. A level already passed at the open
 * is filled at the open: the market never traded at the level itself.
 */
function findIntraCandleExit(
  position: LastPosition,
  candle: CandleStick,
  previousExtreme: number,
  funding: number,
  opts: SimulationOptions,
): { exit?: IntraCandleExit; extreme: number } {
  const isLong = position.type === 'buy'
  const side = isLong ? 1 : -1
  const adverse = isLong ? candle.low : candle.high
  const reached = (price: number, level: number) => side * (level - price) >= 0
  const nearest = isLong ? Math.max : Math.min
  const worst = isLong ? Math.min : Math.max
  const extreme = nearest(previousExtreme, candle.open)

  const levels: number[] = []
  if (opts.stopLossPct !== undefined) {
    levels.push(position.price * (1 - side * opts.stopLossPct))
  }
  if (opts.trailingStopPct !== undefined) {
    levels.push(extreme * (1 - side * opts.trailingStopPct))
  }
  const stop = levels.length > 0 ? nearest(...levels) : undefined

  // Price at which the margin, eroded by funding, is gone. A short can lose more
  // than its margin even without leverage; an unleveraged long cannot.
  const liquidation =
    opts.leverage > 1 || !isLong
      ? position.price - (side * (position.capital - funding)) / position.assets
      : undefined

  if (liquidation !== undefined && reached(candle.open, liquidation)) {
    return { exit: { kind: 'liquidation', price: candle.open }, extreme }
  }
  if (
    stop !== undefined &&
    reached(adverse, stop) &&
    (liquidation === undefined || reached(liquidation, stop))
  ) {
    return { exit: { kind: 'stop', price: worst(stop, candle.open) }, extreme }
  }
  if (liquidation !== undefined && reached(adverse, liquidation)) {
    return { exit: { kind: 'liquidation', price: liquidation }, extreme }
  }

  const newExtreme = nearest(extreme, isLong ? candle.high : candle.low)
  if (opts.trailingStopPct !== undefined) {
    const trail = newExtreme * (1 - side * opts.trailingStopPct)
    if (reached(adverse, trail)) {
      return { exit: { kind: 'stop', price: trail }, extreme: newExtreme }
    }
  }
  return { extreme: newExtreme }
}

/**
 * Replay a strategy over candles and store positions and metrics in `db`.
 *
 * A signal is computed from closed candles only and filled at the open of the next
 * one, the first price an order sent after the close can get.
 */
export function runBacktest(
  historic: CandleStick[],
  strategy: StrategyFn,
  db: IDatabase,
  initialCapital: number,
  interval: BinanceInterval,
  opts: SimulationOptions,
  maxArraySize = maxArraySizeForInterval(interval),
): void {
  if (historic.length === 0) throw new Error('No candles to backtest')

  const {
    leverage,
    stopLossPct,
    maxDrawdownPct,
    riskPerTrade,
    fundingRate,
    slippage,
    makerFee,
    takerFee,
  } = opts
  const first = historic[0]
  const last = historic[historic.length - 1]

  db.set('initialCapital', initialCapital)
  db.set('position', {
    date: '',
    type: 'sell',
    price: first.close,
    assets: 0,
    capital: initialCapital,
  })
  db.set(
    'hodlAssets',
    (initialCapital - initialCapital * makerFee) / first.close,
  )
  db.set('historicPosition', [])

  // Risk-per-trade: a stop costs leverage × stop distance of what is invested
  const investedFraction =
    riskPerTrade !== undefined && stopLossPct !== undefined && stopLossPct > 0
      ? Math.min(1, riskPerTrade / (stopLossPct * leverage))
      : 1

  const equity: number[] = [initialCapital]
  const maeValues: number[] = []
  const mfeValues: number[] = []
  let pending: Signal | null = null
  let extreme = 0 // best price since entry: peak for a long, trough for a short
  let mae = 0 // max adverse excursion (worst unrealized loss %)
  let mfe = 0 // max favorable excursion (best unrealized gain %)
  let funding = 0
  let totalFundingPaid = 0
  let slippageCost = 0
  let equityPeak = initialCapital
  let circuitBreakerTripped = false

  const trackExcursion = (position: LastPosition, price: number) => {
    const side = position.type === 'buy' ? 1 : -1
    const move = (side * (price - position.price)) / position.price
    mae = Math.min(mae, move)
    mfe = Math.max(mfe, move)
  }
  const open = (type: 'buy' | 'short', price: number, date: Date) => {
    const fill = price * (type === 'buy' ? 1 + slippage : 1 - slippage)
    const execute = type === 'buy' ? executeBuy : executeShort
    execute(fill, date, db, makerFee, leverage, investedFraction)
    const position = db.get('position')
    if (position.type !== type) return // nothing left to invest
    slippageCost += Math.abs(fill - price) * position.assets
    extreme = fill
    mae = 0
    mfe = 0
    funding = 0
  }
  /** Perpetuals only: leverage or short */
  const payFunding = (price: number, from: number, to: number) => {
    const held = db.get('position')
    if (held.type === 'sell' || (held.type === 'buy' && leverage === 1)) return
    const periods = countFundingPeriods(from, to)
    const fee = held.assets * price * fundingRate * periods
    funding += fee
    totalFundingPaid += fee
  }
  const close = (price: number, date: Date) => {
    const position = db.get('position')
    const isLong = position.type === 'buy'
    const fill = price * (isLong ? 1 - slippage : 1 + slippage)
    const execute = isLong ? executeSell : executeCover
    execute(fill, date, db, takerFee, leverage, funding)
    slippageCost += Math.abs(fill - price) * position.assets
    maeValues.push(mae)
    mfeValues.push(mfe)
  }

  for (let i = 0; i < historic.length; i++) {
    const candle = historic[i]
    const date = new Date(candle.time * 1000)

    // === Funding due since the previous open ===
    if (i > 0) payFunding(candle.open, historic[i - 1].time, candle.time)

    // === Fill the signal of the previous close at this open ===
    if (pending === 'buy' || pending === 'short') {
      open(pending, candle.open, date)
    } else if (pending !== null) {
      trackExcursion(db.get('position'), candle.open)
      close(candle.open, date)
    }
    pending = null

    // === Stops and liquidation inside the candle ===
    let position = db.get('position')
    if (position.type !== 'sell') {
      const result = findIntraCandleExit(
        position,
        candle,
        extreme,
        funding,
        opts,
      )
      extreme = result.extreme
      if (result.exit) {
        trackExcursion(position, extreme)
        trackExcursion(position, result.exit.price)
        if (result.exit.kind === 'liquidation') {
          executeLiquidation(result.exit.price, date, db)
          maeValues.push(mae)
          mfeValues.push(mfe)
        } else {
          close(result.exit.price, date)
        }
      } else {
        trackExcursion(position, candle.low)
        trackExcursion(position, candle.high)
        if (i === historic.length - 1) {
          // Sold at the close, just before the next candle would have opened
          const closeTime = candle.time + getTimeframeMinutes(interval) * 60 - 1
          payFunding(candle.close, candle.time, closeTime)
          close(candle.close, date)
        }
      }
      position = db.get('position')
    }

    // === Mark the account to market at the close ===
    const side = position.type === 'short' ? -1 : 1
    const margin =
      position.capital +
      side * position.assets * (candle.close - position.price) -
      (position.type === 'sell' ? 0 : funding)
    equity.push(
      Math.max(0, margin) +
        (position.type === 'sell' ? 0 : (position.reserve ?? 0)),
    )

    // === Circuit breaker: stop opening positions after a realized drawdown ===
    if (maxDrawdownPct !== undefined && position.type === 'sell') {
      equityPeak = Math.max(equityPeak, position.capital)
      if ((equityPeak - position.capital) / equityPeak >= maxDrawdownPct) {
        circuitBreakerTripped = true
      }
    }

    // === Strategy signal, filled at the next open ===
    if (i === historic.length - 1) break
    const window = historic.slice(Math.max(i + 1 - maxArraySize, 0), i + 1)
    const signal = strategy(window, position.type)
    if (position.type === 'sell') {
      if ((signal === 'buy' || signal === 'short') && !circuitBreakerTripped) {
        pending = signal
      }
    } else if (signal === (position.type === 'buy' ? 'sell' : 'cover')) {
      pending = signal
    }
  }

  // === Results ===
  const finalCapital = db.get('position').capital
  const hodlGross = (db.get('hodlAssets') ?? 0) * last.close
  const hodlMoney = hodlGross - hodlGross * takerFee
  const strategyReturn = round(finalCapital - initialCapital)
  const percentOf = (value: number, base: number) =>
    base === 0 ? '0%' : `${round((value / base) * 100)}%`

  db.set('hodlMoney', hodlMoney)
  db.set('lastPositionMoney', finalCapital)
  db.set('profit', finalCapital - hodlMoney)
  db.set('percentageProfit', percentOf(finalCapital - hodlMoney, hodlMoney))
  db.set('totalFundingPaid', round(totalFundingPaid))

  // Buy & Hold benchmark
  db.set('buyAndHoldReturn', round(hodlMoney - initialCapital))
  db.set('buyAndHoldPct', percentOf(hodlMoney - initialCapital, initialCapital))
  db.set('strategyReturn', strategyReturn)
  db.set(
    'strategyReturnPct',
    percentOf(finalCapital - initialCapital, initialCapital),
  )
  db.set('alpha', round((finalCapital - hodlMoney) / initialCapital, 4))

  // MAE/MFE
  const averagePct = (values: number[]) =>
    values.length === 0
      ? 0
      : round((values.reduce((s, v) => s + v, 0) / values.length) * 100)
  const avgMAE = averagePct(maeValues)
  const avgMFE = averagePct(mfeValues)
  db.set('avgMAE', avgMAE)
  db.set('avgMFE', avgMFE)
  db.set('maeToMfeRatio', avgMFE === 0 ? 0 : round(Math.abs(avgMAE) / avgMFE))

  computeTradeStats(db)

  // Sensitivity analysis: pay the fees or the slippage of this run a second time
  const totalFees = db
    .get('historicPosition')
    .reduce((s, p) => s + (p.fee ?? 0), 0)
  const closedTrades = db.get('closePosition') ?? 0
  db.set(
    'feesPerTrade',
    closedTrades === 0 ? 0 : round(totalFees / closedTrades, 4),
  )
  db.set('totalFeesEstimate', round(totalFees))
  db.set('returnIfFees2x', round(strategyReturn - totalFees))
  db.set('returnIfSlippage2x', round(strategyReturn - slippageCost))

  computeAdvancedMetrics(
    db,
    initialCapital,
    equity,
    getTimeframeMinutes(interval),
  )
}

export async function runSingleSimulation(
  interval: BinanceInterval,
  pair: string,
  startDate: Date,
  endDate: Date,
  dbPath: string,
  strategyName: string,
  config: AppConfig,
  strategyConfig?: Partial<StrategyConfig>,
  download = true,
): Promise<void> {
  const { fn, leverage } = getStrategy(strategyName, interval)
  const historic = await readAndLoadData(
    interval,
    pair,
    startDate,
    endDate,
    dataFileName(pair, interval, startDate, endDate),
    download,
  )
  if (historic.length === 0) {
    throw new Error(
      `No ${pair} ${interval} candles between ${isoDay(startDate)} and ${isoDay(endDate)}`,
    )
  }
  const db = new Database(dbPath, buildDbModel(pair, interval))
  const now = new Date()
  const gaps = findGaps(
    historic,
    interval,
    startDate,
    endDate < now ? endDate : now,
  )
  const missing = countMissing(gaps, interval)
  db.set('missingCandles', missing)
  db.set('expectedCandles', historic.length + missing)
  runBacktest(historic, fn, db, config.initialCapital, interval, {
    leverage,
    stopLossPct: strategyConfig?.stop_loss_pct,
    trailingStopPct: strategyConfig?.trailing_stop_pct,
    maxDrawdownPct: strategyConfig?.max_drawdown_pct,
    riskPerTrade: strategyConfig?.risk_per_trade,
    fundingRate: config.fundingRate,
    slippage: config.slippage,
    makerFee: config.makerFee,
    takerFee: config.takerFee,
  })
  db.flush()
}

function spawnWorker(data: WorkerData): Promise<void> {
  return new Promise((resolve, reject) => {
    const workerPath = fileURLToPath(
      new URL('./simulation.worker.ts', import.meta.url),
    )
    const child = fork(workerPath, [], {
      execArgv: ['--import', 'tsx'],
    })
    let settled = false
    child.on('message', (msg: { type: string; message?: string }) => {
      if (settled) return
      if (msg.type === 'done') {
        settled = true
        resolve()
      }
      if (msg.type === 'error') {
        settled = true
        reject(new Error(msg.message))
      }
    })
    child.on('error', (err) => {
      if (!settled) {
        settled = true
        reject(err)
      }
    })
    child.on('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true
        reject(new Error(`Worker exited with code ${code}`))
      }
    })
    child.send(data)
  })
}

async function runWorkerPool(
  tasks: WorkerData[],
  maxWorkers: number,
): Promise<void> {
  let nextIndex = 0
  let completed = 0
  const total = tasks.length

  async function lane(): Promise<void> {
    while (nextIndex < tasks.length) {
      const task = tasks[nextIndex++]
      const taskStart = Date.now()
      await spawnWorker(task)
      completed++
      const elapsed = ((Date.now() - taskStart) / 1000).toFixed(1)
      logger.info(
        `[${completed}/${total}] ${task.strategyName} (${task.pair} ${task.interval}) completed in ${elapsed}s`,
      )
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(maxWorkers, tasks.length) }, () => lane()),
  )
}

/** Creates `db/<timestamp>`, a folder that no other run has. */
function createRunFolder(): string {
  mkdirSync('db', { recursive: true })
  return createUnique(formatTimestamp(new Date()), (name) =>
    mkdirSync(`db/${name}`),
  )
}

export async function runSimulation(
  params?: SimulationParams,
  configPath?: string,
): Promise<string> {
  const config = loadConfig(configPath)
  const simulationStart = Date.now()
  const runId = createRunFolder()
  const runFolder = `db/${runId}`
  logger.info(`Starting simulation (run: ${runId})`)

  if (params) {
    const strategyName = params.strategy ?? Object.keys(config.strategies)[0]
    const strategyConfig = config.strategies[strategyName] ?? config.defaults
    logger.info(
      `Running single backtest: ${strategyName} on ${params.pair} ${params.interval}`,
    )
    const singleStart = Date.now()
    await runSingleSimulation(
      params.interval,
      params.pair,
      params.startDate,
      params.endDate,
      `${runFolder}/${params.pair}_${params.interval}_${strategyName}_${dateLabel(params.startDate)}_${dateLabel(params.endDate)}.json`,
      strategyName,
      config,
      strategyConfig,
    )
    const singleElapsed = ((Date.now() - singleStart) / 1000).toFixed(1)
    logger.info(
      `Backtest ${strategyName} (${params.pair} ${params.interval}) completed in ${singleElapsed}s`,
    )
  } else {
    const { symbols, dates, strategies, walkForward } = config
    const allCombinations: WorkerData[] = []
    const uniqueData = new Map<
      string,
      { interval: BinanceInterval; pair: string; start: Date; end: Date }
    >()

    // Walk-forward: split each date range and keep only the test period (last portion)
    const effectiveDates = walkForward?.enabled
      ? dates.map((d) => {
          const totalMs = d.end.getTime() - d.start.getTime()
          const splitMs = d.start.getTime() + totalMs * walkForward.trainRatio
          const splitDate = new Date(splitMs)
          return { start: splitDate, end: d.end }
        })
      : dates

    if (walkForward?.enabled) {
      logger.info(
        `Walk-forward enabled: ${(walkForward.trainRatio * 100).toFixed(0)}% train (discarded) / ${((1 - walkForward.trainRatio) * 100).toFixed(0)}% test (kept)`,
      )
      for (const d of effectiveDates) {
        logger.info(
          `  Test period: ${dateLabel(d.start)} → ${dateLabel(d.end)}`,
        )
      }
    }

    const strategyNames = Object.keys(strategies)
    logger.info(`Symbols: ${symbols.join(', ')}`)
    logger.info(`Strategies: ${strategyNames.length}`)

    for (const [strategyName, strategyConfig] of Object.entries(strategies)) {
      const {
        timeframes,
        stop_loss_pct,
        trailing_stop_pct,
        max_drawdown_pct,
        risk_per_trade,
      } = strategyConfig
      logger.info(
        `  ${strategyName}: ${timeframes.join(', ')}${stop_loss_pct !== undefined ? ` SL=${(stop_loss_pct * 100).toFixed(0)}%` : ''}${trailing_stop_pct !== undefined ? ` TS=${(trailing_stop_pct * 100).toFixed(0)}%` : ''}${max_drawdown_pct !== undefined ? ` CB=${(max_drawdown_pct * 100).toFixed(0)}%` : ''}${risk_per_trade !== undefined ? ` RPT=${(risk_per_trade * 100).toFixed(0)}%` : ''}`,
      )

      for (const pair of symbols) {
        for (const tf of timeframes) {
          for (const dateRange of effectiveDates) {
            const dataKey = `${pair}_${tf}_${dateLabel(dateRange.start)}_${dateLabel(dateRange.end)}`
            if (!uniqueData.has(dataKey)) {
              uniqueData.set(dataKey, {
                interval: tf,
                pair,
                start: dateRange.start,
                end: dateRange.end,
              })
            }
            allCombinations.push({
              configPath,
              interval: tf,
              pair,
              startDateIso: dateRange.start.toISOString(),
              endDateIso: dateRange.end.toISOString(),
              strategyName,
              dbPath: `${runFolder}/${pair}_${tf}_${strategyName}_${dateLabel(dateRange.start)}_${dateLabel(dateRange.end)}.json`,
              stopLossPct: stop_loss_pct,
              trailingStopPct: trailing_stop_pct,
              maxDrawdownPct: max_drawdown_pct,
              riskPerTrade: risk_per_trade,
            })
          }
        }
      }
    }

    if (allCombinations.length === 0) {
      logger.warn('No simulation combinations generated')
      return runId
    }

    logger.info(`Downloading ${uniqueData.size} unique data files...`)
    const downloadStart = Date.now()
    const emptyRanges = new Set<string>()
    await Promise.all(
      Array.from(uniqueData.entries()).map(async ([key, d]) => {
        const candles = await readAndLoadData(
          d.interval,
          d.pair,
          d.start,
          d.end,
          dataFileName(d.pair, d.interval, d.start, d.end),
        )
        if (candles.length === 0) emptyRanges.add(key)
      }),
    )
    for (const key of emptyRanges) {
      logger.warn(`Skipping ${key}: Binance has no candles for this range`)
    }
    const runnable = allCombinations.filter(
      (c) =>
        !emptyRanges.has(
          `${c.pair}_${c.interval}_${dateLabel(new Date(c.startDateIso))}_${dateLabel(new Date(c.endDateIso))}`,
        ),
    )
    if (runnable.length === 0) throw new Error('No candles to backtest')
    const downloadElapsed = ((Date.now() - downloadStart) / 1000).toFixed(1)
    logger.info(`Data download completed in ${downloadElapsed}s`)

    const maxWorkers = availableParallelism()
    logger.info(
      `Dispatching ${runnable.length} simulations across ${Math.min(maxWorkers, runnable.length)} parallel processes`,
    )

    await runWorkerPool(runnable, maxWorkers)
  }

  const totalElapsed = ((Date.now() - simulationStart) / 1000).toFixed(1)
  logger.info(`Simulation finished in ${totalElapsed}s (run: ${runId})`)
  return runId
}
