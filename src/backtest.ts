import { exec } from 'node:child_process'
import 'dotenv/config'
import { logger } from './logger'
import { generateReport } from './report'
import { runSimulation, type SimulationParams } from './simulation'
import { TIMEFRAME_MINUTES } from './timeframes'
import type { BinanceInterval } from './types'

// Usage: pnpm backtest [pair] [interval] [startDate] [endDate] [strategy] [--config path]
// Example: pnpm backtest BTCUSDT 4h 2020-01-09 2021-01-12 pmax
// Without args: runs the full matrix from config (strategies x timeframes x symbols x dates)

const args = process.argv.slice(2)

const reportFlagIndex = args.indexOf('--report')
const openReport = reportFlagIndex !== -1
if (reportFlagIndex !== -1) {
  args.splice(reportFlagIndex, 1)
}

const configFlagIndex = args.indexOf('--config')
let configPath: string | undefined
if (configFlagIndex !== -1) {
  configPath = args[configFlagIndex + 1]
  args.splice(configFlagIndex, 2)
}

const [pair, interval, startDateStr, endDateStr, strategy] = args

function fail(message: string): never {
  logger.error(message)
  process.exit(1)
}

function parseTarget(): SimulationParams | undefined {
  if (args.length === 0) return undefined
  // A partial target must not silently start the full matrix
  if (!pair || !interval || !startDateStr || !endDateStr) {
    fail('Usage: pnpm backtest [pair interval startDate endDate [strategy]]')
  }
  if (!(interval in TIMEFRAME_MINUTES)) {
    fail(
      `Unknown interval "${interval}". Use one of: ${Object.keys(TIMEFRAME_MINUTES).join(', ')}`,
    )
  }
  const startDate = new Date(startDateStr)
  const endDate = new Date(endDateStr)
  if (!(startDate.getTime() < endDate.getTime())) {
    fail(
      `Invalid date range: "${startDateStr}" to "${endDateStr}". Use YYYY-MM-DD, start before end`,
    )
  }
  return {
    pair: pair.toUpperCase(),
    interval: interval as BinanceInterval,
    startDate,
    endDate,
    strategy,
  }
}

const params = parseTarget()

const totalStart = Date.now()
const runId = await runSimulation(params, configPath).catch((error: unknown) =>
  fail(error instanceof Error ? error.message : String(error)),
)

logger.info('Generating report...')
const reportStart = Date.now()
const reportPath = generateReport(runId)
const reportElapsed = ((Date.now() - reportStart) / 1000).toFixed(1)
if (reportPath) {
  logger.info(`Report generated in ${reportElapsed}s`)
}

const totalElapsed = ((Date.now() - totalStart) / 1000).toFixed(1)
logger.info(`Total execution time: ${totalElapsed}s`)

if (reportPath && openReport) {
  exec(`open "${reportPath}"`)
}
