import { runBars } from './vendor/makefun-bars.ts';
import type { Bar, BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// Multi-Asset Active-OLS Volatility-Regime & Deep-Value Engine (stocks-race-24h, v1)
//
// Architecture:
// 1. Per-asset causal, flat-bar-resilient feature layer (dynamically initialized from hello.symbols):
//    - Active-bar Ordinary Least Squares (OLS) slope (bps/min) and t-statistic over fast (45-bar)
//      and macro (120-bar) windows, regressing non-flat closes against true bar index and requiring
//      a minimum active-bar ratio so stagnant/flat DEX pools do not emit spurious trends.
//    - Dual Exponential Moving Averages (EMA 24 / EMA 96) for macro regime confirmation.
//    - 30-bar Kaufman Efficiency Ratio (ER30) to filter directional follow-through from chop.
//    - Diffusive sqrt(T)-scaled 90-bar range volatility gate and 90-bar channel position.
//    - 60-bar equilibrium dispersion (z-score and bps deviation) + 24-bar EWMA true-range volatility.
// 2. Dual-sleeve multi-asset alpha:
//    - Macro-Gated Trend Rider: enters active, expanding-range assets with aligned macro+fast OLS,
//      EMA alignment, and directional efficiency; rides multi-hour moves without exiting on shallow
//      noise pullbacks; locks in gains via trailing peak stop and parabolic profit harvests.
//    - Deep-Value Mean-Reversion: strictly gated to active volatile assets experiencing deep
//      intraday oversold dislocations near channel lows (well beyond 2x-fee round-trip cost)
//      outside free-fall crashes, targeting large bounces (+75..125 bps).
// 3. Portfolio & risk management:
//    - Strictly respects the 50%-per-position cap (target <= 48.5%), cash budget, min notional,
//      and max_orders_per_bar across all assets.
//    - Cross-asset candidate ranking allocates capital to highest-conviction signals first.
//    - Sleeve-adaptive volatility stops, trailing profit lock, and two-tier equity drawdown
//      circuit breakers (soft 3.5%, hard 8.5%).
// 4. Microstructure execution & 24h pace guard:
//    - Pool-depth-budgeted tranches (~1.5 bps constant-product impact per fill instead of ~6 bps
//      full-size impact), cutting round-trip costs by ~9 bps.
//    - Late-window 1440-bar minimal-cost micro-pace guard ($1.35 fills on lowest-vol flat asset)
//      guaranteeing >= 20 filled trades even in an all-day bear/flat market at ~$0.04 total cost.

type Sleeve = 'none' | 'trend' | 'mr' | 'pace';

interface StrategyParams {
  // Feature windows
  readonly maxHistory: number;
  readonly olsFastWin: number;
  readonly olsSlowWin: number;
  readonly minActiveRatioSlow: number;
  readonly minActiveRatioFast: number;
  readonly emaFastSpan: number;
  readonly emaSlowSpan: number;
  readonly erWin: number;
  readonly eqWin: number;
  readonly rangeWin: number;
  readonly volSpan: number;
  readonly warmupBars: number;
  readonly trendWarmupBars: number;

  // Macro Trend Rider sleeve
  readonly minExpansionRangeBps: number;
  readonly minTrendVolBps: number;
  readonly slowSlopeInBps: number;
  readonly minSlowTStat: number;
  readonly fastSlopeInBps: number;
  readonly minTrendRet20Bps: number;
  readonly minTrendEr: number;
  readonly maxEntryZ: number;
  readonly maxScaleZ: number;
  readonly maxScaleHoldBars: number;
  readonly slowSlopeOutBps: number;
  readonly trendExitRet45Bps: number;
  readonly minTrendHoldBars: number;
  readonly trendMaxWeight: number;

  // Trend profit-harvesting on parabolic extensions
  readonly harvestMinWeight: number;
  readonly harvestMinPnlBps: number;
  readonly harvestZ: number;
  readonly harvestCooldownBars: number;

  // Deep-Value Mean-Reversion sleeve
  readonly mrMinRangeBps: number;
  readonly mrMaxVolBps: number;
  readonly mrMaxNegSlowSlopeBps: number;
  readonly mrMaxNegFastSlopeBps: number;
  readonly mrMaxDrop20Bps: number;
  readonly mrFreshZ: number;
  readonly mrFreshDevBps: number;
  readonly mrFreshChPos: number;
  readonly mrScaleZ: number;
  readonly mrScaleDevBps: number;
  readonly mrMaxWeight: number;
  readonly mrExitZ: number;
  readonly mrMinTpBps: number;
  readonly mrHardTpBps: number;
  readonly mrMaxHoldBars: number;

  // Risk & Drawdown controls
  readonly mrStopMinBps: number;
  readonly mrStopVolMult: number;
  readonly trendStopMinBps: number;
  readonly trendStopVolMult: number;
  readonly trailActivateBps: number;
  readonly trailMinBps: number;
  readonly trailVolMult: number;
  readonly softDdPct: number;
  readonly hardDdPct: number;
  readonly stopCooldownBars: number;
  readonly exitCooldownBars: number;
  readonly hardDdCooldownBars: number;

  // Portfolio, execution & 24h pace guard
  readonly maxPortfolioWeight: number;
  readonly maxAssetCapWeight: number;
  readonly targetImpactBps: number;
  readonly minTrancheUsdc: number;
  readonly maxTrancheUsdc: number;
  readonly windowBars: number;
  readonly minWindowTrades: number;
  readonly paceStartBar: number;
  readonly lastOrderBar: number;
}

const PARAMS: StrategyParams = {
  maxHistory: 200,
  olsFastWin: 45,
  olsSlowWin: 135,
  minActiveRatioSlow: 0.50,
  minActiveRatioFast: 0.44,
  emaFastSpan: 24,
  emaSlowSpan: 110,
  erWin: 30,
  eqWin: 60,
  rangeWin: 90,
  volSpan: 24,
  warmupBars: 30,
  trendWarmupBars: 90,

  minExpansionRangeBps: 70,
  minTrendVolBps: 3.2,
  slowSlopeInBps: 0.34,
  minSlowTStat: 3.6,
  fastSlopeInBps: 0.60,
  minTrendRet20Bps: 22,
  minTrendEr: 0.25,
  maxEntryZ: 1.95,
  maxScaleZ: 1.85,
  maxScaleHoldBars: 18,
  slowSlopeOutBps: 0.22,
  trendExitRet45Bps: 20,
  minTrendHoldBars: 30,
  trendMaxWeight: 0.48,

  harvestMinWeight: 0.34,
  harvestMinPnlBps: 165,
  harvestZ: 2.2,
  harvestCooldownBars: 25,

  mrMinRangeBps: 85,
  mrMaxVolBps: 18.0,
  mrMaxNegSlowSlopeBps: 0.58,
  mrMaxNegFastSlopeBps: 1.80,
  mrMaxDrop20Bps: 85,
  mrFreshZ: 1.60,
  mrFreshDevBps: 45,
  mrFreshChPos: 0.20,
  mrScaleZ: 0.95,
  mrScaleDevBps: 28,
  mrMaxWeight: 0.42,
  mrExitZ: 0.55,
  mrMinTpBps: 72,
  mrHardTpBps: 120,
  mrMaxHoldBars: 120,

  mrStopMinBps: 105,
  mrStopVolMult: 6.5,
  trendStopMinBps: 130,
  trendStopVolMult: 8.0,
  trailActivateBps: 105,
  trailMinBps: 60,
  trailVolMult: 4.5,
  softDdPct: 0.035,
  hardDdPct: 0.085,
  stopCooldownBars: 25,
  exitCooldownBars: 18,
  hardDdCooldownBars: 45,

  maxPortfolioWeight: 0.96,
  maxAssetCapWeight: 0.485,
  targetImpactBps: 1.6,
  minTrancheUsdc: 120,
  maxTrancheUsdc: 170,
  windowBars: 1440,
  minWindowTrades: 20,
  paceStartBar: 1340,
  lastOrderBar: 1438,
};

interface OlsStats {
  readonly slopeBps: number;
  readonly tStat: number;
  readonly activeRatio: number;
}

interface AssetFeatures {
  readonly close: number;
  readonly prevClose: number;
  readonly high: number;
  readonly low: number;
  readonly depthUsdc: number;
  readonly emaFast: number;
  readonly emaSlow: number;
  readonly volBps: number;
  readonly olsFast: OlsStats;
  readonly olsSlow: OlsStats;
  readonly er: number;
  readonly zScore: number;
  readonly devEqBps: number;
  readonly scaledRangeBps: number;
  readonly chPos: number;
  readonly ret5Bps: number;
  readonly ret20Bps: number;
  readonly ret45Bps: number;
}

interface AssetState {
  readonly symbol: string;
  readonly priceDiv: number;
  readonly qtyDiv: number;

  barsSeen: number;
  closes: number[];
  highs: number[];
  lows: number[];
  emaFast: number;
  emaSlow: number;
  volBps: number;
  lastFeatures: AssetFeatures | null;

  sleeve: Sleeve;
  entrySeq: number;
  posPeakPrice: number;
  cooldownUntil: number;
  harvestCooldownUntil: number;
  harvested: boolean;
  unwinding: boolean;
}

interface EngineState {
  quoteDiv: number;
  minNotional: bigint;
  feeBps: number;
  slippageBps: number;
  maxWeightBps: number;
  maxOpenPositions: number;
  maxOrdersPerBar: number;

  peakEquity: number;
  hardPauseUntil: number;
  fillSeqs: number[];
  symbolOrder: string[];
  assets: Map<string, AssetState>;
}

interface BuyCandidate {
  readonly asset: AssetState;
  readonly f: AssetFeatures;
  readonly targetSleeve: 'trend' | 'mr';
  readonly targetWeight: number;
  readonly score: number;
  readonly hasPos: boolean;
  readonly posWeight: number;
}

function createEngine(): EngineState {
  return {
    quoteDiv: 1e6,
    minNotional: 1_000_000n,
    feeBps: 10,
    slippageBps: 5,
    maxWeightBps: 5000,
    maxOpenPositions: 10,
    maxOrdersPerBar: 16,

    peakEquity: 1000,
    hardPauseUntil: -1,
    fillSeqs: [],
    symbolOrder: [],
    assets: new Map(),
  };
}

function createAssetState(symbol: string, priceScale: number, qtyScale: number): AssetState {
  return {
    symbol,
    priceDiv: 10 ** priceScale,
    qtyDiv: 10 ** qtyScale,

    barsSeen: 0,
    closes: [],
    highs: [],
    lows: [],
    emaFast: 0,
    emaSlow: 0,
    volBps: 2.0,
    lastFeatures: null,

    sleeve: 'none',
    entrySeq: -1,
    posPeakPrice: 0,
    cooldownUntil: -1,
    harvestCooldownUntil: -1,
    harvested: false,
    unwinding: false,
  };
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

function computeEfficiencyRatio(closes: readonly number[], window: number): number {
  const n = closes.length;
  const w = Math.min(window, n - 1);
  if (w < 2) return 0;
  const latest = closes[n - 1]!;
  const disp = Math.abs(latest - closes[n - 1 - w]!);
  let path = 0;
  for (let i = n - w; i < n; i++) {
    path += Math.abs(closes[i]! - closes[i - 1]!);
  }
  return path > latest * 1e-10 ? disp / path : 0;
}

// Flat-bar-resilient OLS: regresses only active (non-flat) closes against their true bar index k.
// Keeps slope in true bps/minute and returns activeRatio separately so entries can gate on activity
// while exits always observe genuine downward slopes even if pool activity slows down.
function computeActiveOls(closes: readonly number[], window: number): OlsStats {
  const n = closes.length;
  const len = Math.min(window, n);
  if (len < 6) return { slopeBps: 0, tStat: 0, activeRatio: 0 };

  const start = n - len;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let k = 0; k < len; k++) {
    const idx = start + k;
    const c = closes[idx]!;
    if (k === 0 || c !== closes[idx - 1]!) {
      xs.push(k);
      ys.push(c);
    }
  }

  const m = xs.length;
  const activeRatio = m / len;
  if (m < 4) {
    return { slopeBps: 0, tStat: 0, activeRatio };
  }

  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < m; i++) {
    const x = xs[i]!;
    const y = ys[i]!;
    sx += x;
    sy += y;
    sxx += x * x;
    sxy += x * y;
  }

  const denom = m * sxx - sx * sx;
  if (denom <= 0) return { slopeBps: 0, tStat: 0, activeRatio };

  const slope = (m * sxy - sx * sy) / denom;
  const meanY = sy / m;
  const intercept = (sy - slope * sx) / m;

  let ssRes = 0;
  for (let i = 0; i < m; i++) {
    const err = ys[i]! - (intercept + slope * xs[i]!);
    ssRes += err * err;
  }
  const resStd = Math.sqrt(ssRes / Math.max(1, m - 2));
  const xVar = sxx - (sx * sx) / m;
  const slopeBps = meanY > 0 ? (slope / meanY) * 10000 : 0;
  const tStat = resStd > meanY * 1e-9 && xVar > 0 ? (slope * Math.sqrt(xVar)) / resStd : 0;
  return { slopeBps, tStat, activeRatio };
}

function updateAssetFeatures(asset: AssetState, bar: Bar): AssetFeatures {
  const close = Number(bar.c) / asset.priceDiv;
  const high = Number(bar.h) / asset.priceDiv;
  const low = Number(bar.l) / asset.priceDiv;
  const depthUsdc = bar.c_depth.length > 0 ? Number(bar.c_depth[0]) / 1e6 : 800_000;
  const prevClose = asset.barsSeen > 0 ? asset.closes[asset.closes.length - 1]! : close;

  asset.barsSeen += 1;
  asset.closes.push(close);
  asset.highs.push(high);
  asset.lows.push(low);
  if (asset.closes.length > PARAMS.maxHistory) {
    asset.closes.shift();
    asset.highs.shift();
    asset.lows.shift();
  }

  const trBps =
    prevClose > 0
      ? (Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose)) / prevClose) *
        10000
      : 0;

  if (asset.barsSeen === 1) {
    asset.volBps = Math.max(1.5, trBps);
    asset.emaFast = close;
    asset.emaSlow = close;
  } else {
    const alphaVol = 2 / (PARAMS.volSpan + 1);
    const alphaFast = 2 / (PARAMS.emaFastSpan + 1);
    const alphaSlow = 2 / (PARAMS.emaSlowSpan + 1);
    asset.volBps += alphaVol * (trBps - asset.volBps);
    asset.emaFast += alphaFast * (close - asset.emaFast);
    asset.emaSlow += alphaSlow * (close - asset.emaSlow);
  }

  const n = asset.closes.length;
  const retLag = (lag: number): number => {
    const effLag = Math.min(lag, n - 1);
    if (effLag <= 0) return 0;
    const base = asset.closes[n - 1 - effLag]!;
    return base > 0 ? ((close - base) / base) * 10000 : 0;
  };

  const olsFast = computeActiveOls(asset.closes, PARAMS.olsFastWin);
  const olsSlow = computeActiveOls(asset.closes, PARAMS.olsSlowWin);
  const er = computeEfficiencyRatio(asset.closes, PARAMS.erWin);

  const eqLen = Math.min(PARAMS.eqWin, n);
  let eqSum = 0;
  for (let i = n - eqLen; i < n; i++) eqSum += asset.closes[i]!;
  const eqMean = eqSum / eqLen;
  let varSum = 0;
  for (let i = n - eqLen; i < n; i++) {
    const d = asset.closes[i]! - eqMean;
    varSum += d * d;
  }
  const eqStd = Math.sqrt(varSum / eqLen);
  const zScore = eqStd > close * 1e-7 ? (close - eqMean) / eqStd : 0;
  const devEqBps = eqMean > 0 ? ((close - eqMean) / eqMean) * 10000 : 0;

  const rLen = Math.min(PARAMS.rangeWin, n);
  let rHi = -Infinity;
  let rLo = Infinity;
  for (let i = n - rLen; i < n; i++) {
    if (asset.highs[i]! > rHi) rHi = asset.highs[i]!;
    if (asset.lows[i]! < rLo) rLo = asset.lows[i]!;
  }
  const rawRangeBps = close > 0 ? ((rHi - rLo) / close) * 10000 : 0;
  const scaledRangeBps = rawRangeBps * Math.sqrt(PARAMS.rangeWin / Math.max(1, rLen));
  const chPos = rHi - rLo > close * 1e-8 ? (close - rLo) / (rHi - rLo) : 0.5;

  const features: AssetFeatures = {
    close,
    prevClose,
    high,
    low,
    depthUsdc,
    emaFast: asset.emaFast,
    emaSlow: asset.emaSlow,
    volBps: asset.volBps,
    olsFast,
    olsSlow,
    er,
    zScore,
    devEqBps,
    scaledRangeBps,
    chPos,
    ret5Bps: retLag(5),
    ret20Bps: retLag(20),
    ret45Bps: retLag(45),
  };
  asset.lastFeatures = features;
  return features;
}

function trancheUnitsFor(eng: EngineState, depthUsdc: number): { usdc: number; units: bigint } {
  const minUsdc = Number(eng.minNotional) / eng.quoteDiv;
  const usdc = clamp(
    (PARAMS.targetImpactBps / 10000) * depthUsdc,
    Math.max(minUsdc + 10, PARAMS.minTrancheUsdc),
    PARAMS.maxTrancheUsdc,
  );
  return { usdc, units: BigInt(Math.round(usdc * eng.quoteDiv)) };
}

function buildBuyOrder(
  state: BarsState,
  eng: EngineState,
  symbol: string,
  desiredUnits: bigint,
  remainingCash: bigint,
  maxWeightFrac: number,
): { order: OrderInput; spend: bigint } | null {
  const capRoom = state.weightRoom(symbol);
  const posQty = state.positions.get(symbol)?.qty ?? 0n;
  const curVal = posQty > 0n ? state.value(symbol, posQty) : 0n;
  const targetVal = BigInt(Math.floor(Number(state.equity) * maxWeightFrac));
  const targetRoom = targetVal > curVal ? targetVal - curVal : 0n;

  // Keep a 25 bps safety buffer inside the hard weightRoom so close->open drift never triggers max_weight
  const safeCapRoom = (capRoom * 995n) / 1000n;
  let room = safeCapRoom < targetRoom ? safeCapRoom : targetRoom;
  if (room < eng.minNotional) return null;

  let spend = desiredUnits;
  if (spend > remainingCash) spend = remainingCash;
  if (spend > room) spend = room;

  // Sweep tiny remainder if nearly at target weight
  const remTarget = room - spend;
  if (remTarget > 0n && remTarget < eng.minNotional * 15n && room <= remainingCash) {
    spend = room;
  }

  if (spend < eng.minNotional) return null;

  const impact = Number(state.impactBps(symbol, spend) ?? 3n);
  const slipCap = clamp(Math.round(eng.slippageBps + impact + 140), 120, 260);

  return {
    order: {
      side: 'buy',
      symbol,
      notional_quote_units: spend,
      max_slippage_bps: slipCap,
    },
    spend,
  };
}

function buildSellOrder(
  state: BarsState,
  eng: EngineState,
  symbol: string,
  desiredUnits: bigint,
  sellAll: boolean,
): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty <= 0n) return null;

  const posVal = state.value(symbol, pos.qty);
  if (posVal <= 0n) return null;

  const safeMin = (eng.minNotional * 120n) / 100n;
  const full = sellAll || desiredUnits >= posVal || posVal - desiredUnits < safeMin;
  const sellVal = full ? posVal : desiredUnits < safeMin ? safeMin : desiredUnits;
  const sellQty = full ? pos.qty : (pos.qty * sellVal) / posVal;
  if (sellQty <= 0n) return null;

  const actualQty = sellQty >= pos.qty ? pos.qty : sellQty;
  const impact = Number(state.impactBps(symbol, sellVal) ?? 3n);
  const slipCap = clamp(Math.round(eng.slippageBps + impact + 160), 140, 280);

  return {
    side: 'sell',
    symbol,
    qty: actualQty,
    max_slippage_bps: slipCap,
  };
}

const eng = createEngine();

await runBars({
  onHello(state: BarsState): void {
    eng.quoteDiv = 10 ** state.hello.capital.quote_scale;
    eng.minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    eng.feeBps = state.hello.fees.fee_bps;
    eng.slippageBps = state.hello.fees.slippage_bps;
    eng.maxWeightBps = state.hello.caps.max_weight_bps;
    eng.maxOpenPositions = state.hello.caps.max_open_positions;
    eng.maxOrdersPerBar = state.hello.caps.max_orders_per_bar;
    eng.peakEquity = Number(state.equity) / eng.quoteDiv;

    eng.symbolOrder = [];
    eng.assets.clear();
    for (const sym of state.hello.symbols) {
      eng.symbolOrder.push(sym.symbol);
      eng.assets.set(sym.symbol, createAssetState(sym.symbol, sym.price_scale, sym.qty_scale));
    }
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Track ground-truth filled trades over rolling 1440-bar window
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        eng.fillSeqs.push(batch.seq);
      }
    }
    const windowCutoff = batch.seq - PARAMS.windowBars;
    while (eng.fillSeqs.length > 0 && eng.fillSeqs[0]! <= windowCutoff) {
      eng.fillSeqs.shift();
    }

    // 2. Update per-asset features for every bar received in this batch
    const presentBar = new Set<string>();
    for (const bar of batch.bars) {
      const asset = eng.assets.get(bar.symbol);
      if (!asset) continue;
      presentBar.add(bar.symbol);
      updateAssetFeatures(asset, bar);
    }

    // 3. Portfolio equity & drawdown state
    const equityUsdc = Number(state.equity) / eng.quoteDiv;
    if (equityUsdc > eng.peakEquity) eng.peakEquity = equityUsdc;
    const ddPct = eng.peakEquity > 0 ? (eng.peakEquity - equityUsdc) / eng.peakEquity : 0;

    // Synchronize per-asset position tracking
    let totalPosWeight = 0;
    for (const sym of eng.symbolOrder) {
      const asset = eng.assets.get(sym)!;
      const pos = state.positions.get(sym);
      const hasPos = pos !== undefined && pos.qty > 0n;
      if (!hasPos) {
        asset.sleeve = 'none';
        asset.entrySeq = -1;
        asset.posPeakPrice = 0;
        asset.harvested = false;
        asset.unwinding = false;
      } else {
        if (asset.entrySeq < 0) asset.entrySeq = batch.seq;
        const f = asset.lastFeatures;
        if (f) {
          if (f.high > asset.posPeakPrice) asset.posPeakPrice = f.high;
          if (f.close > asset.posPeakPrice) asset.posPeakPrice = f.close;
        }
        const posValUsdc = Number(state.value(sym, pos.qty)) / eng.quoteDiv;
        totalPosWeight += equityUsdc > 0 ? posValUsdc / equityUsdc : 0;
      }
    }

    // Respect warm-up and avoid after_end rejections on final bar of 1440-bar window
    const scoredSeq = batch.seq - state.warmupBars;
    const blockPos = scoredSeq >= 0 ? scoredSeq % PARAMS.windowBars : 0;
    if (state.warmingUp || blockPos > PARAMS.lastOrderBar) {
      return [];
    }

    const orders: OrderInput[] = [];
    const actedSymbols = new Set<string>();

    // 4. Hard Equity Drawdown Circuit Breaker
    if (ddPct >= PARAMS.hardDdPct) {
      eng.hardPauseUntil = batch.seq + PARAMS.hardDdCooldownBars;
      for (const sym of eng.symbolOrder) {
        if (orders.length >= eng.maxOrdersPerBar) break;
        if (!presentBar.has(sym)) continue;
        const pos = state.positions.get(sym);
        if (!pos || pos.qty <= 0n) continue;
        const sell = buildSellOrder(state, eng, sym, state.value(sym, pos.qty), true);
        if (sell) orders.push(sell);
      }
      return orders;
    }

    const riskScale = ddPct >= PARAMS.softDdPct ? 0.5 : 1.0;
    const maxCapWeight = Math.min(PARAMS.maxAssetCapWeight, (eng.maxWeightBps / 10000) * 0.97);
    const maxPortWeight = PARAMS.maxPortfolioWeight * riskScale;

    // 5. Per-Asset Exits, Stops, Profit Locks & Unwinds (always evaluated before buys)
    for (const sym of eng.symbolOrder) {
      if (orders.length >= eng.maxOrdersPerBar) break;
      if (!presentBar.has(sym)) continue;
      const asset = eng.assets.get(sym)!;
      const f = asset.lastFeatures;
      if (!f || asset.barsSeen < PARAMS.warmupBars) continue;

      const pos = state.positions.get(sym);
      if (!pos || pos.qty <= 0n) continue;

      const posValBig = state.value(sym, pos.qty);
      const posValUsdc = Number(posValBig) / eng.quoteDiv;
      const posWeight = equityUsdc > 0 ? posValUsdc / equityUsdc : 0;
      const { usdc: trancheUsdc, units: trancheUnits } = trancheUnitsFor(eng, f.depthUsdc);

      let pnlBps = 0;
      let peakPnlBps = 0;
      let fromPeakBps = 0;
      if (pos.cost > 0n) {
        const costUsdc = Number(pos.cost) / eng.quoteDiv;
        const qtyFloat = Number(pos.qty) / asset.qtyDiv;
        const avgEntry = qtyFloat > 0 ? costUsdc / qtyFloat : 0;
        if (avgEntry > 0) {
          pnlBps = ((f.close - avgEntry) / avgEntry) * 10000;
          peakPnlBps = ((asset.posPeakPrice - avgEntry) / avgEntry) * 10000;
        }
        if (asset.posPeakPrice > 0) {
          fromPeakBps = ((asset.posPeakPrice - f.close) / asset.posPeakPrice) * 10000;
        }
      }
      const heldBars = asset.entrySeq >= 0 ? batch.seq - asset.entrySeq : 0;

      // 5a. Immediate exit for pace-guard micro-positions
      if (asset.sleeve === 'pace') {
        const sell = buildSellOrder(state, eng, sym, posValBig, true);
        if (sell) {
          orders.push(sell);
          actedSymbols.add(sym);
        }
        continue;
      }

      // 5b. Sleeve-adaptive protective stop-loss
      const baseStop = asset.sleeve === 'mr' ? PARAMS.mrStopMinBps : PARAMS.trendStopMinBps;
      const stopMult = asset.sleeve === 'mr' ? PARAMS.mrStopVolMult : PARAMS.trendStopVolMult;
      const dynStopBps = Math.max(baseStop, f.volBps * stopMult);
      if (pnlBps <= -dynStopBps) {
        asset.cooldownUntil = batch.seq + PARAMS.stopCooldownBars;
        asset.unwinding = true;
        const sell = buildSellOrder(
          state,
          eng,
          sym,
          trancheUnits * 2n,
          posValUsdc <= trancheUsdc * 2.4,
        );
        if (sell) {
          orders.push(sell);
          actedSymbols.add(sym);
        }
        continue;
      }

      // 5c. Trailing peak profit lock
      const dynTrailBps = Math.max(PARAMS.trailMinBps, f.volBps * PARAMS.trailVolMult);
      if (peakPnlBps >= PARAMS.trailActivateBps && fromPeakBps >= dynTrailBps) {
        asset.unwinding = true;
        asset.cooldownUntil = batch.seq + PARAMS.exitCooldownBars;
      }

      if (asset.unwinding) {
        const sell = buildSellOrder(state, eng, sym, trancheUnits, posValUsdc <= trancheUsdc * 1.45);
        if (sell) {
          orders.push(sell);
          actedSymbols.add(sym);
        }
        continue;
      }

      // 5d. Promote profitable MR position into Trend if macro expansion confirms
      const trendUpHere =
        asset.barsSeen >= PARAMS.trendWarmupBars &&
        f.scaledRangeBps >= PARAMS.minExpansionRangeBps &&
        f.volBps >= PARAMS.minTrendVolBps &&
        f.olsSlow.activeRatio >= PARAMS.minActiveRatioSlow &&
        f.olsFast.activeRatio >= PARAMS.minActiveRatioFast &&
        f.olsSlow.slopeBps >= PARAMS.slowSlopeInBps &&
        f.olsSlow.tStat >= PARAMS.minSlowTStat &&
        f.olsFast.slopeBps >= PARAMS.fastSlopeInBps &&
        f.ret20Bps >= PARAMS.minTrendRet20Bps &&
        f.er >= PARAMS.minTrendEr &&
        f.emaFast > f.emaSlow &&
        f.close > f.emaSlow;

      if (asset.sleeve === 'mr' && trendUpHere && pnlBps >= 35) {
        asset.sleeve = 'trend';
      }

      // 5e. Deep-Value MR take-profit & stale time-stop
      if (
        asset.sleeve === 'mr' &&
        (pnlBps >= PARAMS.mrHardTpBps ||
          (f.zScore >= PARAMS.mrExitZ && pnlBps >= PARAMS.mrMinTpBps) ||
          (heldBars >= PARAMS.mrMaxHoldBars && pnlBps >= 35) ||
          (heldBars >= PARAMS.mrMaxHoldBars + 45 && pnlBps < 0))
      ) {
        asset.unwinding = true;
        asset.cooldownUntil = batch.seq + PARAMS.exitCooldownBars;
        const sell = buildSellOrder(state, eng, sym, trancheUnits, posValUsdc <= trancheUsdc * 1.45);
        if (sell) {
          orders.push(sell);
          actedSymbols.add(sym);
        }
        continue;
      }

      // 5f. Macro Trend break exit
      const trendBreak =
        f.olsSlow.slopeBps <= -PARAMS.slowSlopeOutBps &&
        f.close < f.emaSlow &&
        f.emaFast < f.emaSlow &&
        f.ret45Bps <= -PARAMS.trendExitRet45Bps;

      if (asset.sleeve === 'trend' && trendBreak && heldBars >= PARAMS.minTrendHoldBars) {
        asset.unwinding = true;
        asset.cooldownUntil = batch.seq + PARAMS.exitCooldownBars;
        const sell = buildSellOrder(state, eng, sym, trancheUnits, posValUsdc <= trancheUsdc * 1.45);
        if (sell) {
          orders.push(sell);
          actedSymbols.add(sym);
        }
        continue;
      }

      // 5g. Parabolic profit-harvest trim inside strong trend (sets harvested=true to avoid re-chasing top)
      if (
        asset.sleeve === 'trend' &&
        posWeight > PARAMS.harvestMinWeight * riskScale &&
        pnlBps >= PARAMS.harvestMinPnlBps &&
        f.zScore >= PARAMS.harvestZ &&
        batch.seq >= asset.harvestCooldownUntil
      ) {
        asset.harvested = true;
        asset.harvestCooldownUntil = batch.seq + PARAMS.harvestCooldownBars;
        const sell = buildSellOrder(state, eng, sym, trancheUnits, false);
        if (sell) {
          orders.push(sell);
          actedSymbols.add(sym);
        }
        continue;
      }
    }

    // 6. Cross-Asset Alpha Buy Signal Evaluation & Ranked Capital Allocation
    const canEnterAny = batch.seq >= eng.hardPauseUntil && blockPos <= PARAMS.lastOrderBar - 30;
    const candidates: BuyCandidate[] = [];

    if (canEnterAny) {
      for (const sym of eng.symbolOrder) {
        if (!presentBar.has(sym) || actedSymbols.has(sym)) continue;
        const asset = eng.assets.get(sym)!;
        const f = asset.lastFeatures;
        if (!f || asset.barsSeen < PARAMS.warmupBars) continue;
        if (batch.seq < asset.cooldownUntil || asset.unwinding) continue;

        const pos = state.positions.get(sym);
        const hasPos = pos !== undefined && pos.qty > 0n;
        const posValUsdc = hasPos ? Number(state.value(sym, pos.qty)) / eng.quoteDiv : 0;
        const posWeight = equityUsdc > 0 ? posValUsdc / equityUsdc : 0;
        const heldBars = hasPos && asset.entrySeq >= 0 ? batch.seq - asset.entrySeq : 0;

        let pnlBps = 0;
        if (hasPos && pos.cost > 0n) {
          const costUsdc = Number(pos.cost) / eng.quoteDiv;
          const qtyFloat = Number(pos.qty) / asset.qtyDiv;
          const avgEntry = qtyFloat > 0 ? costUsdc / qtyFloat : 0;
          if (avgEntry > 0) pnlBps = ((f.close - avgEntry) / avgEntry) * 10000;
        }

        const trendBreak =
          f.olsSlow.slopeBps <= -PARAMS.slowSlopeOutBps &&
          f.close < f.emaSlow &&
          f.ret45Bps <= -PARAMS.trendExitRet45Bps;

        const trendUp =
          asset.barsSeen >= PARAMS.trendWarmupBars &&
          f.scaledRangeBps >= PARAMS.minExpansionRangeBps &&
          f.volBps >= PARAMS.minTrendVolBps &&
          f.olsSlow.activeRatio >= PARAMS.minActiveRatioSlow &&
          f.olsFast.activeRatio >= PARAMS.minActiveRatioFast &&
          f.olsSlow.slopeBps >= PARAMS.slowSlopeInBps &&
          f.olsSlow.tStat >= PARAMS.minSlowTStat &&
          f.olsFast.slopeBps >= PARAMS.fastSlopeInBps &&
          f.ret20Bps >= PARAMS.minTrendRet20Bps &&
          f.er >= PARAMS.minTrendEr &&
          f.emaFast > f.emaSlow &&
          f.close > f.emaSlow &&
          f.zScore <= PARAMS.maxEntryZ;

        // Only scale up an existing trend position during its initial build-in window, never after harvesting
        const trendContinue =
          hasPos &&
          asset.sleeve === 'trend' &&
          !asset.harvested &&
          heldBars <= PARAMS.maxScaleHoldBars &&
          !trendBreak &&
          f.olsSlow.slopeBps >= PARAMS.slowSlopeInBps * 0.5 &&
          f.emaFast > f.emaSlow &&
          f.zScore <= PARAMS.maxScaleZ;

        const trendTargetW = Math.min(PARAMS.trendMaxWeight * riskScale, maxCapWeight);
        if (
          ((!hasPos && trendUp) || trendContinue) &&
          batch.seq >= asset.harvestCooldownUntil &&
          posWeight < trendTargetW - 0.01
        ) {
          const score =
            100 +
            f.olsSlow.slopeBps * Math.sqrt(Math.max(1, f.olsSlow.tStat)) * (0.5 + f.er) +
            (hasPos ? 10 : 0);
          candidates.push({
            asset,
            f,
            targetSleeve: 'trend',
            targetWeight: trendTargetW,
            score,
            hasPos,
            posWeight,
          });
          continue;
        }

        // Deep-Value Mean-Reversion candidate (strict uptick f.close > f.prevClose avoids flat-bar falling knives)
        const mrRegimeOk =
          f.scaledRangeBps >= PARAMS.mrMinRangeBps &&
          f.olsSlow.activeRatio >= PARAMS.minActiveRatioSlow &&
          f.volBps <= PARAMS.mrMaxVolBps &&
          f.olsSlow.slopeBps >= -PARAMS.mrMaxNegSlowSlopeBps &&
          f.olsFast.slopeBps >= -PARAMS.mrMaxNegFastSlopeBps &&
          f.ret20Bps >= -PARAMS.mrMaxDrop20Bps;

        const mrFresh =
          !hasPos &&
          mrRegimeOk &&
          f.zScore <= -PARAMS.mrFreshZ &&
          f.devEqBps <= -PARAMS.mrFreshDevBps &&
          f.chPos <= PARAMS.mrFreshChPos &&
          f.close > f.prevClose;

        const mrScaleAdd =
          hasPos &&
          asset.sleeve === 'mr' &&
          heldBars <= PARAMS.maxScaleHoldBars &&
          mrRegimeOk &&
          f.zScore <= -PARAMS.mrScaleZ &&
          f.devEqBps <= -PARAMS.mrScaleDevBps &&
          pnlBps > -35;

        const mrTargetW = Math.min(PARAMS.mrMaxWeight * riskScale, maxCapWeight);
        if ((mrFresh || mrScaleAdd) && posWeight < mrTargetW - 0.01) {
          const score = 40 + -f.zScore * (-f.devEqBps / 40) + (hasPos ? 5 : 0);
          candidates.push({
            asset,
            f,
            targetSleeve: 'mr',
            targetWeight: mrTargetW,
            score,
            hasPos,
            posWeight,
          });
        }
      }
    }

    // Deterministic descending score sort (tie-break by symbol name)
    candidates.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.asset.symbol.localeCompare(b.asset.symbol),
    );

    let remainingCash = state.cash;
    let openPosCount = state.positions.size;
    let projectedPortWeight = totalPosWeight;

    for (const cand of candidates) {
      if (orders.length >= eng.maxOrdersPerBar) break;
      if (!cand.hasPos && openPosCount >= eng.maxOpenPositions) continue;
      if (projectedPortWeight >= maxPortWeight - 0.01) break;

      const { units: trancheUnits } = trancheUnitsFor(eng, cand.f.depthUsdc);
      const portRoomUsdc = Math.max(0, (maxPortWeight - projectedPortWeight) * equityUsdc);
      const portRoomUnits = BigInt(Math.floor(portRoomUsdc * eng.quoteDiv));
      const desiredUnits = trancheUnits < portRoomUnits ? trancheUnits : portRoomUnits;
      if (desiredUnits < eng.minNotional) continue;

      const built = buildBuyOrder(
        state,
        eng,
        cand.asset.symbol,
        desiredUnits,
        remainingCash,
        cand.targetWeight,
      );
      if (!built) continue;

      orders.push(built.order);
      actedSymbols.add(cand.asset.symbol);
      remainingCash -= built.spend;
      projectedPortWeight += equityUsdc > 0 ? Number(built.spend) / eng.quoteDiv / equityUsdc : 0;
      if (!cand.hasPos) {
        openPosCount += 1;
        cand.asset.sleeve = cand.targetSleeve;
        cand.asset.entrySeq = batch.seq;
        cand.asset.posPeakPrice = cand.f.close;
      }
    }

    // 7. Late-Window 24-Hour Minimal-Cost Micro-Pace Guard
    // Guarantees >= 20 filled trades in a 1440-bar window even in a pure bear/flat day,
    // using tiny ~$1.35 round-trips on the calmest flat symbol (total cost ~$0.04).
    const recentFills = eng.fillSeqs.length;
    const needed = PARAMS.minWindowTrades - recentFills;
    const barsLeft = PARAMS.lastOrderBar - blockPos;

    if (
      needed > 0 &&
      blockPos >= PARAMS.paceStartBar &&
      barsLeft >= 2 &&
      batch.seq >= eng.hardPauseUntil &&
      orders.length < eng.maxOrdersPerBar
    ) {
      const paceNotional = (eng.minNotional * 135n) / 100n;
      if (remainingCash >= paceNotional) {
        // Pick the quietest flat symbol with a current bar and no active alpha position
        let bestSym: string | null = null;
        let bestVol = Infinity;
        for (const sym of eng.symbolOrder) {
          if (!presentBar.has(sym) || actedSymbols.has(sym)) continue;
          const pos = state.positions.get(sym);
          if (pos && pos.qty > 0n) continue;
          const asset = eng.assets.get(sym)!;
          const v = asset.lastFeatures?.volBps ?? 999;
          if (v < bestVol) {
            bestVol = v;
            bestSym = sym;
          }
        }

        if (bestSym && openPosCount < eng.maxOpenPositions) {
          const built = buildBuyOrder(
            state,
            eng,
            bestSym,
            paceNotional,
            remainingCash,
            maxCapWeight,
          );
          if (built) {
            orders.push(built.order);
            const asset = eng.assets.get(bestSym)!;
            asset.sleeve = 'pace';
            asset.entrySeq = batch.seq;
            asset.posPeakPrice = asset.lastFeatures?.close ?? 0;
          }
        }
      }
    }

    return orders;
  },
});
