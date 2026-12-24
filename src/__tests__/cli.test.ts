import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DbSchema } from '../types'

const ROOT = resolve(import.meta.dirname, '../..')
const HOURS = [0, 4, 8, 12, 16, 20]
/** Every process starts at the same instant, so in the same second */
const FROZEN_CLOCK = `data:text/javascript,${encodeURIComponent(`
  const now = Date.UTC(2024, 5, 1)
  globalThis.Date = class extends Date {
    constructor(...args) { super(...(args.length === 0 ? [now] : args)) }
    static now() { return now }
  }`)}`
/** No test may reach Binance: the candles are in the cache */
const NO_NETWORK = `data:text/javascript,${encodeURIComponent(`
  import net from 'node:net'
  net.Socket.prototype.connect = () => { throw new Error('network used') }
  globalThis.fetch = async () => { throw new Error('network used') }`)}`

describe('command line', () => {
  let dir: string

  const run = (script: string, args: string[] = [], imports: string[] = []) =>
    new Promise<{ code: number | null; output: string }>((done) => {
      const child = spawn(
        process.execPath,
        [
          ...[import.meta.resolve('tsx'), NO_NETWORK, ...imports].flatMap(
            (url) => ['--import', url],
          ),
          join(ROOT, 'src', script),
          ...args,
        ],
        { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let output = ''
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk) => {
          output += chunk
        })
      }
      child.on('close', (code) => done({ code, output }))
    })

  const configure = (changes: Record<string, unknown> = {}) =>
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        fees: 0,
        initialCapital: 1000,
        symbols: ['BTCUSDT'],
        dates: [{ start: '2024-01-01', end: '2024-01-02' }],
        strategies: { always: { timeframes: ['4h'] } },
        ...changes,
      }),
    )
  const folders = (name: string) =>
    existsSync(join(dir, name)) ? readdirSync(join(dir, name)).sort() : []
  const results = (folder: string) =>
    readdirSync(join(dir, 'db', folder)).map((file) => ({
      file,
      data: JSON.parse(
        readFileSync(join(dir, 'db', folder, file), 'utf-8'),
      ) as DbSchema,
    }))

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'backtest-'))
    // The workers of the matrix load tsx from the working directory
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'))
    for (const name of ['strategies', 'data']) mkdirSync(join(dir, name))
    writeFileSync(
      join(dir, 'strategies/always.json'),
      JSON.stringify({
        name: 'always',
        description: 'Buys at once and never sells',
        indicators: {},
        buy: { mode: 'all', conditions: [['close', '>', 0]] },
        sell: { mode: 'all', conditions: [['close', '<', 0]] },
      }),
    )
    writeFileSync(
      join(dir, 'data/BTCUSDT_4h_2024-01-01_2024-01-02.json'),
      JSON.stringify(
        HOURS.map((hour) => ({
          open: 100,
          high: 100,
          low: 100,
          close: 100,
          volume: 1,
          time: Date.UTC(2024, 0, 1, hour) / 1000,
        })),
      ),
    )
    configure()
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('keeps the results of two runs started in the same second', async () => {
    const target = ['BTCUSDT', '4h', '2024-01-01', '2024-01-02', 'always']
    const first = await run('backtest.ts', target, [FROZEN_CLOCK])
    expect(first).toMatchObject({ code: 0 })
    configure({ initialCapital: 2000 })
    const second = await run('backtest.ts', target, [FROZEN_CLOCK])
    expect(second).toMatchObject({ code: 0 })

    const runs = folders('db')
    expect(runs).toHaveLength(2)
    expect(runs.map((name) => results(name)[0].data.initialCapital)).toEqual([
      1000, 2000,
    ])
    expect(folders('reports')).toHaveLength(2)
  })

  it('tests a walk-forward split on nothing from before the split', async () => {
    configure({ walkForward: { enabled: true, trainRatio: 0.5 } })
    expect(await run('backtest.ts')).toMatchObject({ code: 0 })
    const [{ file, data }] = results(folders('db')[0])
    expect(file).toBe('BTCUSDT_4h_always_2024-01-01T1200_2024-01-02.json')
    // First candle of the test: 12:00 to 16:00. Its signal is filled at 16:00
    expect(data.historicPosition[0].date).toBe('2024-01-01T16:00:00.000Z')
    expect(data.expectedCandles).toBe(3)
    expect(data.missingCandles).toBe(0)
  })

  it('keeps two ranges of the same day apart', async () => {
    const noon = '2024-01-01T12:00:00Z'
    configure({
      dates: [
        { start: '2024-01-01', end: noon },
        { start: noon, end: '2024-01-02' },
      ],
    })
    expect(await run('backtest.ts')).toMatchObject({ code: 0 })
    const found = results(folders('db')[0])
    const entries = found.map(({ data }) => data.historicPosition[0].date)
    expect(entries.sort()).toEqual([
      '2024-01-01T04:00:00.000Z',
      '2024-01-01T16:00:00.000Z',
    ])
  })

  it.each([
    { args: ['--config'], message: '--config needs the path' },
    { args: ['--config', '--report'], message: '--config needs the path' },
    { args: ['--dry-run'], message: 'Unexpected "--dry-run"' },
    { args: ['BTCUSDT', '4h'], message: 'Usage: ' },
    {
      args: ['BTCUSDT', '4h', '2024-01-01', '2024-01-02', 'always', 'more'],
      message: 'Unexpected "more"',
    },
    {
      args: ['BTCUSDT', '4h', '2025-02-29', '2025-03-02', 'always'],
      message: 'Invalid date range: "2025-02-29"',
    },
  ])('refuses $args before it starts anything', async ({ args, message }) => {
    const { code, output } = await run('backtest.ts', args)
    expect(output).toContain(message)
    expect(code).toBe(2)
    expect(folders('db')).toEqual([])
  })

  it('fails when there is nothing to report', async () => {
    mkdirSync(join(dir, 'db'))
    expect(await run('report.ts')).toMatchObject({ code: 1 })
    mkdirSync(join(dir, 'db/20240101_000000'))
    const empty = await run('report.ts')
    expect(empty.code).toBe(1)
    expect(empty.output).toContain('db/20240101_000000')
    expect(await run('report.ts', ['--dry-run'])).toMatchObject({ code: 2 })
    expect(folders('reports')).toEqual([])
  })

  it('fails when the matrix has nothing to run', async () => {
    configure({ strategies: {} })
    expect(await run('backtest.ts')).toMatchObject({ code: 1 })
  })
})
