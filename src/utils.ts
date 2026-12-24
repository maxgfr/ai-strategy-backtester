export const pad2 = (n: number): string => String(n).padStart(2, '0')

export const getErrorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err)

export const round = (v: string | number, precision = 2): number => {
  const scaling = 10 ** precision
  return (
    Math.round((parseFloat(v.toString()) + Number.EPSILON) * scaling) / scaling
  )
}

export const formatDate = (date: Date, withHour = false): string => {
  const year = date.getFullYear()
  const month = pad2(date.getMonth() + 1)
  const day = pad2(date.getDate())
  const hour = pad2(date.getHours())
  const minute = pad2(date.getMinutes())
  const second = pad2(date.getSeconds())
  return withHour
    ? `${year}-${month}-${day} ${hour}:${minute}:${second}`
    : `${year}-${month}-${day}`
}

/** `new Date` takes 2025-02-29 for the first of March: here it is invalid. */
export const parseDate = (value: string): Date => {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(value)?.[0]
  const exists =
    day === undefined ||
    new Date(`${day}T00:00:00Z`).getUTCDate() === +day.slice(8)
  return new Date(exists ? value : Number.NaN)
}

/** UTC calendar day: Binance candles and configured dates are both UTC. */
export const isoDay = (date: Date): string => date.toISOString().slice(0, 10)

/**
 * Name of a date in file names: the UTC day, with the time when it is not
 * midnight, as in `2024-10-18T1912`. Two different dates never share a label.
 */
export const dateLabel = (date: Date): string => {
  const [day, time] = date.toISOString().split('T')
  const digits = time.replace(/\D/g, '')
  return Number(digits) === 0
    ? day
    : `${day}T${digits.replace(/(00)?000$/, '')}`
}

export const DATE_LABEL = String.raw`\d{4}-\d{2}-\d{2}(?:T\d{4,9})?`

export const parseDateLabel = (label: string): Date => {
  const [day, time = ''] = label.split('T')
  const t = time.padEnd(9, '0')
  return new Date(
    `${day}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}.${t.slice(6)}Z`,
  )
}

/**
 * Runs `create` with the first free name: `base`, then `base_02`, `base_03`...
 * `create` must fail with EEXIST when the name is taken, so that two processes
 * started in the same second never share one.
 */
export const createUnique = (
  base: string,
  create: (name: string) => void,
): string => {
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}_${pad2(i)}`
    try {
      create(name)
      return name
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

export const formatTimestamp = (date: Date): string =>
  `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}_${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`

const getDaysInMonth = (year: number, month: number): number =>
  new Date(year, month, 0).getDate()

export const addMonths = (inputDate: Date, months: number): Date => {
  const originalDay = inputDate.getDate()
  const date = new Date(inputDate.getTime())
  date.setDate(1)
  date.setMonth(date.getMonth() + months)
  date.setDate(
    Math.min(
      originalDay,
      getDaysInMonth(date.getFullYear(), date.getMonth() + 1),
    ),
  )
  return date
}
