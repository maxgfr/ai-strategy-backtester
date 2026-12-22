import type { IDatabase } from './database'
import type { LastPosition } from './types'

const openPosition = (
  type: 'buy' | 'short',
  price: number,
  date: Date,
  db: IDatabase,
  fees: number,
  leverage: number,
  fraction: number,
): void => {
  const lastPosition = db.get('position')
  const invested = lastPosition.capital * fraction
  // Spot: everything is traded, and the fee is taken from what was bought.
  // Perpetual: the fee is due on the position itself, borrowed part included,
  // and leaves the margin: position = (invested - fees * position) * leverage
  const traded =
    type === 'buy' && leverage === 1
      ? invested
      : (invested * leverage) / (1 + fees * leverage)
  const fee = fees * traded
  const capital = invested - fee
  if (capital <= 0) return
  const position = {
    date: date.toISOString(),
    type,
    price,
    capital,
    assets: (capital * leverage) / price,
    fee,
    reserve: lastPosition.capital - invested,
  }
  db.set('position', position)
  db.push('historicPosition', position)
}

/** Record an exit: `margin` is what remains of the invested part. */
const closePosition = (
  price: number,
  date: Date,
  db: IDatabase,
  lastPosition: LastPosition,
  margin: number,
  fee: number,
): void => {
  const remaining = Math.max(0, margin)
  const position = {
    date: date.toISOString(),
    type: 'sell' as const,
    price,
    capital: remaining + (lastPosition.reserve ?? 0),
    assets: 0,
    // Net of both the entry fee and the exit fee
    tradeProfit: remaining - lastPosition.capital - (lastPosition.fee ?? 0),
    fee,
  }
  db.set('position', position)
  db.push('historicPosition', position)
}

/** Buy with `fraction` of the capital; the rest is kept in reserve. */
export const executeBuy = (
  price: number,
  date: Date,
  db: IDatabase,
  fees: number,
  leverage = 1,
  fraction = 1,
): void => openPosition('buy', price, date, db, fees, leverage, fraction)

export const executeShort = (
  price: number,
  date: Date,
  db: IDatabase,
  fees: number,
  leverage = 1,
  fraction = 1,
): void => openPosition('short', price, date, db, fees, leverage, fraction)

export const executeSell = (
  price: number,
  date: Date,
  db: IDatabase,
  fees: number,
  leverage = 1,
  fundingCost = 0,
): void => {
  const lastPosition = db.get('position')
  if (lastPosition.assets === 0) return
  const grossValue = price * lastPosition.assets
  const borrowed = lastPosition.capital * (leverage - 1)
  const fee = fees * grossValue
  const margin = grossValue - borrowed - fee - fundingCost
  closePosition(price, date, db, lastPosition, margin, fee)
}

export const executeCover = (
  price: number,
  date: Date,
  db: IDatabase,
  fees: number,
  _leverage = 1,
  fundingCost = 0,
): void => {
  const lastPosition = db.get('position')
  if (lastPosition.assets === 0) return
  const fee = fees * price * lastPosition.assets
  const margin =
    lastPosition.capital +
    (lastPosition.price - price) * lastPosition.assets -
    fee -
    fundingCost
  closePosition(price, date, db, lastPosition, margin, fee)
}

/** The invested part is lost; only the reserve survives. */
export const executeLiquidation = (
  price: number,
  date: Date,
  db: IDatabase,
): void => {
  const lastPosition = db.get('position')
  if (lastPosition.assets === 0) return
  closePosition(price, date, db, lastPosition, 0, 0)
}
