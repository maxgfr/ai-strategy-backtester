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

const KEY = ['synthetic', 'credential', 'for', 'tests'].join('-')

/** The AI endpoint is a local stub: no key, no spending. */
describe('generate-strategy', () => {
  let dir: string
  let server: Server
  let status = 200
  let requests = 0
  let echo = false
  let padding = ''
  let output = ''
  let answer = ''

  beforeEach(async () => {
    status = 200
    answer = `Here it is:\n\`\`\`json\n${JSON.stringify(STRATEGY)}\n\`\`\``
    dir = mkdtempSync(join(tmpdir(), 'generate-'))
    mkdirSync(join(dir, 'strategies'))
    requests = 0
    echo = false
    server = createServer((request, response) => {
      requests++
      response.writeHead(status, { 'content-type': 'application/json' })
      if (echo) {
        // Like a gateway that answers with the request it refused
        const { authorization } = request.headers
        response.end(JSON.stringify({ padding, authorization }))
        return
      }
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

  const generate = (description = 'buy the dip') =>
    new Promise<number | null>((done) => {
      output = ''
      const child = spawn(
        process.execPath,
        ['--import', import.meta.resolve('tsx'), GENERATE, description],
        {
          cwd: dir,
          env: { ...process.env, GENERATION_API_KEY: KEY },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk) => {
          output += chunk
        })
      }
      child.on('close', done)
    })
  const target = () => join(dir, 'strategies', 'stub-strategy.json')

  it('never logs the key that an error message repeats', async () => {
    status = 401
    echo = true
    // The second one puts the cut of a long message inside the key
    for (const length of [0, 960]) {
      padding = 'x'.repeat(length)
      expect(await generate()).toBe(1)
      const log = readFileSync(join(dir, 'all.log'), 'utf-8')
      expect(output).toContain('API error 401')
      for (const text of [output, log]) {
        expect(text).not.toContain(KEY)
        expect(text).not.toContain(KEY.slice(0, 12))
      }
    }
  })

  it('refuses an option before it calls the API', async () => {
    expect(await generate('--dry-run')).toBe(2)
    expect(output).toContain('Unknown option --dry-run')
    expect(requests).toBe(0)
  })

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
