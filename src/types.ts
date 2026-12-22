export type CandleStick = {
  open: number
  high: number
  close: number
  low: number
  volume: number
  time: number
}

export type Position = 'buy' | 'sell' | 'short'

export type LastPosition = {
  date: string
  type: Position
  price: number
  /** Open position: margin net of the entry fee. Flat: whole account. */
  capital: number
  assets: number
  tradeProfit?: number
  /** Fee paid by this transaction */
  fee?: number
  /** Capital left out of an open position (risk-per-trade sizing) */
  reserve?: number
}

export type BinanceInterval =
  | '1m'
  | '3m'
  | '5m'
  | '15m'
  | '30m'
  | '1h'
  | '2h'
  | '4h'
  | '6h'
  | '8h'
  | '12h'
  | '1d'
  | '3d'
  | '1w'

export type InitialParameters = {
  readonly period: BinanceInterval
  readonly pair: string
}

export type DbSchema = {
  readonly version: number
  readonly initialParameters: InitialParameters
  historicPosition: LastPosition[]
  position: LastPosition
  initialCapital?: number
  /** Candles of the range that Binance does not have, out of `expectedCandles` */
  missingCandles?: number
  expectedCandles?: number
  hodlAssets?: number
  hodlMoney?: number
  lastPositionMoney?: number
  profit?: number
  percentageProfit?: string
  nbPosition?: number
  closePosition?: number
  successPosition?: number
  failedPosition?: number
  percentagePosition?: string
  profitFactor?: number
  maxDrawdown?: string
  sharpeRatio?: number
  avgTradeProfit?: number
  // Separate long/short trade metrics
  longTrades?: number
  shortTrades?: number
  longWins?: number
  shortWins?: number
  longProfit?: number
  shortProfit?: number
  totalFundingPaid?: number
  // Advanced risk metrics
  sortino?: number
  calmarRatio?: number
  recoveryFactor?: number
  avgWin?: number
  avgLoss?: number
  maxConsecutiveWins?: number
  maxConsecutiveLosses?: number
  expectancy?: number
  // Buy & Hold benchmark
  buyAndHoldReturn?: number
  buyAndHoldPct?: string
  strategyReturn?: number
  strategyReturnPct?: string
  alpha?: number
  // Drawdown analysis (durations in days)
  maxDrawdownDuration?: number
  avgDrawdownDuration?: number
  timeToRecovery?: number
  // MAE/MFE analysis
  avgMAE?: number
  avgMFE?: number
  maeToMfeRatio?: number
  // Statistical significance
  tStatistic?: number
  pValue?: number
  isSignificant?: boolean
  // Monte Carlo
  monteCarloMedian?: number
  monteCarlo5th?: number
  monteCarlo95th?: number
  ruinProbability?: number
  // Sensitivity analysis
  feesPerTrade?: number
  totalFeesEstimate?: number
  returnIfFees2x?: number
  returnIfSlippage2x?: number
}
