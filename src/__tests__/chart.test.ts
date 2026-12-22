import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { generateHtml } from '../report-html'
import type { LastPosition } from '../types'

type Marker = { text: string; color: string }

/** Runs the script of a report and opens its chart, with stubs for the page. */
function openChart(historicPosition: LastPosition[]) {
  const html = generateHtml(
    [
      {
        pair: 'BTCUSDT',
        interval: '1d',
        strategy: 'a',
        startDate: '2024-01-01',
        endDate: '2024-01-06',
        category: 'Shorting',
        data: { historicPosition },
      },
    ],
    {
      'BTCUSDT_1d_2024-01-01_2024-01-06': historicPosition.map((p) => [
        Date.parse(p.date) / 1000,
        p.price,
        p.price,
        p.price,
        p.price,
        1,
      ]),
    },
  )
  const script = html.slice(
    html.lastIndexOf('<script>') + '<script>'.length,
    html.lastIndexOf('</script>'),
  )

  let markers: Marker[] = []
  const elements = new Map<string, Record<string, unknown>>()
  const element = (id = '') => {
    if (!elements.has(id)) {
      elements.set(id, {
        clientWidth: 800,
        style: {},
        classList: { add() {}, remove() {} },
        addEventListener() {},
        querySelector: () => element(`${id}>`),
        querySelectorAll: () => [],
      })
    }
    return elements.get(id)
  }
  const series = {
    setData() {},
    setMarkers: (value: Marker[]) => {
      markers = value
    },
  }
  const scale = { applyOptions() {}, fitContent() {} }
  const window: Record<string, unknown> = {
    innerHeight: 800,
    addEventListener() {},
  }
  runInContext(
    `${script}\nwindow.openChart('BTCUSDT_1d_a_2024-01-01_2024-01-06')`,
    createContext({
      window,
      document: {
        body: { style: {} },
        getElementById: element,
        querySelectorAll: () => [],
        addEventListener() {},
      },
      requestAnimationFrame: (callback: () => void) => callback(),
      LightweightCharts: {
        createChart: () => ({
          addCandlestickSeries: () => series,
          addHistogramSeries: () => series,
          addLineSeries: () => series,
          priceScale: () => scale,
          timeScale: () => scale,
        }),
      },
    }),
  )
  const table = String(element('trade-table-container')?.innerHTML)
  return {
    markers,
    types: [...table.matchAll(/>(BUY|SELL|SHORT|COVER)</g)].map((m) => m[1]),
  }
}

describe('chart of a report', () => {
  const trade = (day: number, type: LastPosition['type']): LastPosition => ({
    date: `2024-01-0${day}T00:00:00.000Z`,
    type,
    price: 100 + day,
    capital: 1000,
    assets: type === 'sell' ? 0 : 1,
    ...(type === 'sell' ? { tradeProfit: -5 } : {}),
  })

  it('marks what closes a short as COVER in orange, and a long as SELL in red', () => {
    const { markers, types } = openChart([
      trade(1, 'short'),
      trade(2, 'sell'),
      trade(3, 'buy'),
      trade(4, 'sell'),
    ])
    expect(markers.map(({ text, color }) => [text, color])).toEqual([
      ['SHORT $101.00', '#be4bdb'],
      ['COVER $102.00 ($-5)', '#e8a838'],
      ['BUY $103.00', '#40c057'],
      ['SELL $104.00 ($-5)', '#f03e3e'],
    ])
    expect(types).toEqual(['SHORT', 'COVER', 'BUY', 'SELL'])
  })
})
