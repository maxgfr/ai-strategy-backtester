import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const GENERATE = resolve(import.meta.dirname, '../generate.ts')
const STRATEGY = {
  name: 'stub-strategy',
  description: 'From the stub',
  indicators: { rsi: { period: 14 } },
  buy: { mode: 'all', conditions: [['rsi', '<', 30]] },
  sell: { mode: 'all', conditions: [['rsi', '>', 70]] },
}

/** The AI endpoint is a local stub: no key, no spending. */
describe('generate-strategy', () => {
  let dir: string
  let server: Server
  let status = 200
  let answer = ''

  beforeEach(async () => {
    status = 200
    answer = `Here it is:\n\`\`\`json\n${JSON.stringify(STRATEGY)}\n\`\`\``
    dir = mkdtempSync(join(tmpdir(), 'generate-'))
    mkdirSync(join(dir, 'strategies'))
    server = createServer((_request, response) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ choices: [{ message: { content: answer } }] }),
      )
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        fees: 0,
        initialCapital: 1000,
        symbols: ['BTCUSDT'],
        dates: [{ start: '2024-01-01', end: '2024-02-01' }],
        strategies: {},
        generation: {
          enabled: true,
          model: 'stub',
          baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          maxTokens: 10,
          temperature: 0,
        },
      }),
    )
  })

  afterEach(async () => {
    await new Promise((done) => server.close(done))
    rmSync(dir, { recursive: true, force: true })
  })

  const generate = () =>
    new Promise<number | null>((done) => {
      spawn(
        process.execPath,
        ['--import', import.meta.resolve('tsx'), GENERATE, 'buy the dip'],
        {
          cwd: dir,
          env: { ...process.env, GENERATION_API_KEY: 'stub' },
          stdio: 'ignore',
        },
      ).on('exit', done)
    })
  const target = () => join(dir, 'strategies', 'stub-strategy.json')

  it('saves a valid strategy', async () => {
    expect(await generate()).toBe(0)
    expect(JSON.parse(readFileSync(target(), 'utf-8'))).toEqual(STRATEGY)
  })

  it('never replaces an existing strategy', async () => {
    writeFileSync(target(), 'mine')
    expect(await generate()).toBe(1)
    expect(readFileSync(target(), 'utf-8')).toBe('mine')
  })

  it('writes nothing when the API fails or the answer is not a strategy', async () => {
    status = 500
    expect(await generate()).toBe(1)
    status = 200
    answer = '{"name": "stub-strategy"}'
    expect(await generate()).toBe(1)
    expect(existsSync(target())).toBe(false)
  })
})
