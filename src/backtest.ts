import { exec } from 'node:child_process'
import 'dotenv/config'
import { logger } from './logger'
import { generateReport } from './report'
import { runSimulation, type SimulationParams } from './simulation'
import { TIMEFRAME_MINUTES } from './timeframes'
import type { BinanceInterval } from './types'
import { parseDate } from './utils'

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

const USAGE =
  'Usage: pnpm backtest [pair interval startDate endDate [strategy]] [--config path] [--report]'

function fail(message: string, code = 1): never {
  logger.error(message)
  process.exit(code)
}

// A mistake in the command must not silently start the full matrix
if (configFlagIndex !== -1 && (!configPath || configPath.startsWith('--'))) {
  fail(`--config needs the path of a file. ${USAGE}`, 2)
}
const unknown = args.find((arg) => arg.startsWith('--')) ?? args[5]
if (unknown !== undefined) fail(`Unexpected "${unknown}". ${USAGE}`, 2)

const [pair, interval, startDateStr, endDateStr, strategy] = args

function parseTarget(): SimulationParams | undefined {
  if (args.length === 0) return undefined
  if (!pair || !interval || !startDateStr || !endDateStr) {
    fail(USAGE, 2)
  }
  if (!(interval in TIMEFRAME_MINUTES)) {
    fail(
      `Unknown interval "${interval}". Use one of: ${Object.keys(TIMEFRAME_MINUTES).join(', ')}`,
      2,
    )
  }
  const startDate = parseDate(startDateStr)
  const endDate = parseDate(endDateStr)
  if (!(startDate.getTime() < endDate.getTime())) {
    fail(
      `Invalid date range: "${startDateStr}" to "${endDateStr}". Use YYYY-MM-DD, start before end`,
      2,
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
} else {
  process.exitCode = 1
}

const totalElapsed = ((Date.now() - totalStart) / 1000).toFixed(1)
logger.info(`Total execution time: ${totalElapsed}s`)

if (reportPath && openReport) {
  exec(`open "${reportPath}"`)
}
