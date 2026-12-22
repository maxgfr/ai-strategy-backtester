import {
  addMonths,
  createUnique,
  dateLabel,
  parseDateLabel,
  round,
} from '../utils'

describe('Date', () => {
  test('addMonths', () => {
    expect(addMonths(new Date(2020, 0, 1), 2).getMonth()).toBe(2)
    expect(addMonths(new Date(2020, 0, 1), -2).getMonth()).toBe(10)
  })

  test('round', () => {
    expect(round(58.23464412)).toBe(58.23)
    expect(round(0.03572548844364937)).toBe(0.04)
    expect(round(0.03472548844364937, 8)).toBe(0.03472549)
    expect(parseFloat('0.03472548844364937')).toBe(0.03472548844364937)
  })
})

describe('names of files and folders', () => {
  test.each([
    ['2024-01-01T00:00:00.000Z', '2024-01-01'],
    ['2024-01-01T12:00:00.000Z', '2024-01-01T1200'],
    ['2024-10-18T19:12:30.000Z', '2024-10-18T191230'],
    ['2024-10-18T00:00:00.007Z', '2024-10-18T000000007'],
  ])('labels %s as %s, and reads it back', (iso, label) => {
    expect(dateLabel(new Date(iso))).toBe(label)
    expect(parseDateLabel(label).toISOString()).toBe(iso)
  })

  test('gives the first free name, and sorts after the ones before it', () => {
    const taken = new Set<string>()
    const create = (name: string) => {
      if (taken.has(name)) throw Object.assign(new Error(), { code: 'EEXIST' })
      taken.add(name)
    }
    const names = Array.from({ length: 11 }, () => createUnique('run', create))
    expect(names.slice(0, 3)).toEqual(['run', 'run_02', 'run_03'])
    expect([...names].sort()).toEqual(names)
  })

  test('does not hide another failure', () => {
    expect(() =>
      createUnique('run', () => {
        throw new Error('disk full')
      }),
    ).toThrow('disk full')
  })
})
