// Institutional-Grade On-Device Technical Analysis Engine (v3.0).
// Key improvements over v2.0:
//   1. Orthogonal 5-factor weighting (avoids multicollinearity / double-counting trend).
//   2. ADX regime filter dampens trend whipsaws in sideways markets (ADX < 18).
//   3. Full indicator parity: Golden/Death Cross, RSI Divergence, Stoch RSI, A/D Line,
//      Gap-Up/Down, HH/HL/LH/LL, BB Width Percentile, Candlestick & Chart Patterns.
//   4. Anti-falling-knife check on oversold RSI.
//   5. NO synthetic fallback candles — returns sufficient_data=false when real bars are absent.

export interface OHLCVBar {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TechnicalResult {
  sufficient_data: boolean;
  technical_score: number;
  relative_strength_score: number;
  trend_regime: string;
  annualized_volatility: number;
  atr_14: number;
  atr_pct: number;
  rsi_14: number | null;
  adx_14: number | null;
  supertrend_signal: "BULLISH" | "BEARISH" | null;
  cross_signal: string;
  divergence: string;
  structure: string;
  gap_signal: string;
  weekly_trend: "BULLISH" | "BEARISH" | "NEUTRAL";
  adtv_cr_20: number;
  liquidity_tier: "HIGH" | "MODERATE" | "LOW";
  indicators: Record<string, any>;
  sub_scores: {
    trend: number;
    momentum: number;
    volume: number;
    volatility: number;
    price_action: number;
  };
  positive_factors: string[];
  negative_factors: string[];
  support_levels: number[];
  resistance_levels: number[];
  candlestick_patterns: string[];
  chart_patterns: string[];
  patterns_detected: string[];
}

function round(v: number, d = 2): number {
  const m = Math.pow(10, d);
  return Math.round(v * m) / m;
}

function sma(vals: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(vals.length).fill(null);
  let sum = 0;
  for (let i = 0; i < vals.length; i++) {
    sum += vals[i];
    if (i >= period) sum -= vals[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function ema(vals: number[], span: number): number[] {
  const out: number[] = new Array(vals.length).fill(vals[0] || 0);
  const k = 2 / (span + 1);
  for (let i = 1; i < vals.length; i++) {
    out[i] = vals[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

// Wilder's smoothing (RMA) used by RSI, ATR, and ADX
function rma(vals: number[], length: number): number[] {
  const out: number[] = new Array(vals.length).fill(vals[0] || 0);
  const alpha = 1 / length;
  for (let i = 1; i < vals.length; i++) {
    out[i] = vals[i] * alpha + out[i - 1] * (1 - alpha);
  }
  return out;
}

function computeRSI(closes: number[], period = 14): number[] {
  const gains: number[] = [0];
  const losses: number[] = [0];
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    gains.push(diff > 0 ? diff : 0);
    losses.push(diff < 0 ? -diff : 0);
  }
  const ag = rma(gains, period);
  const al = rma(losses, period);
  return ag.map((g, i) => {
    const l = al[i];
    if (l <= 1e-9) return g > 0 ? 100 : 50;
    const rs = g / l;
    return 100 - 100 / (1 + rs);
  });
}

function computeATR(bars: OHLCVBar[], period = 14): number[] {
  const tr: number[] = [bars[0].high - bars[0].low];
  for (let i = 1; i < bars.length; i++) {
    const pc = bars[i - 1].close;
    tr.push(Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - pc), Math.abs(bars[i].low - pc)));
  }
  return rma(tr, period);
}

function computeADX(bars: OHLCVBar[], period = 14): { adx: number; plusDI: number; minusDI: number } {
  const plusDM: number[] = [0];
  const minusDM: number[] = [0];
  for (let i = 1; i < bars.length; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const down = bars[i - 1].low - bars[i].low;
    plusDM.push(up > down && up > 0 ? up : 0);
    minusDM.push(down > up && down > 0 ? down : 0);
  }
  const atr = computeATR(bars, period);
  const pR = rma(plusDM, period);
  const mR = rma(minusDM, period);
  const dx: number[] = [];
  let lastP = 0;
  let lastM = 0;
  for (let i = 0; i < bars.length; i++) {
    const a = atr[i] || 1e-6;
    const pdi = (100 * pR[i]) / a;
    const mdi = (100 * mR[i]) / a;
    lastP = pdi;
    lastM = mdi;
    const denom = pdi + mdi;
    dx.push(denom > 1e-6 ? (100 * Math.abs(pdi - mdi)) / denom : 0);
  }
  const adxArr = rma(dx, period);
  return { adx: adxArr[adxArr.length - 1] || 0, plusDI: lastP, minusDI: lastM };
}

function computeSupertrend(bars: OHLCVBar[], period = 10, mult = 3): { val: number; bullish: boolean } {
  const atr = computeATR(bars, period);
  const upper: number[] = new Array(bars.length).fill(0);
  const lower: number[] = new Array(bars.length).fill(0);
  const dir: number[] = new Array(bars.length).fill(1);
  for (let i = 0; i < bars.length; i++) {
    const hl2 = (bars[i].high + bars[i].low) / 2;
    const ub = hl2 + mult * atr[i];
    const lb = hl2 - mult * atr[i];
    if (i === 0) {
      upper[i] = ub;
      lower[i] = lb;
      dir[i] = 1;
    } else {
      const pc = bars[i - 1].close;
      upper[i] = ub < upper[i - 1] || pc > upper[i - 1] ? ub : upper[i - 1];
      lower[i] = lb > lower[i - 1] || pc < lower[i - 1] ? lb : lower[i - 1];
      dir[i] = dir[i - 1] === 1 ? (bars[i].close < lower[i] ? -1 : 1) : bars[i].close > upper[i] ? 1 : -1;
    }
  }
  const last = bars.length - 1;
  return { val: dir[last] === 1 ? lower[last] : upper[last], bullish: dir[last] === 1 };
}

function detectDivergence(closes: number[], rsi: number[], lookback = 32): string {
  if (closes.length < lookback + 5) return "NONE";
  const cWin = closes.slice(-lookback);
  const rWin = rsi.slice(-lookback);
  const mid = Math.floor(lookback / 2);
  const p1L = Math.min(...cWin.slice(0, mid));
  const p2L = Math.min(...cWin.slice(mid));
  const r1L = Math.min(...rWin.slice(0, mid));
  const r2L = Math.min(...rWin.slice(mid));
  if (p2L < p1L * 0.995 && r2L > r1L + 3.0) return "BULLISH_DIVERGENCE";

  const p1H = Math.max(...cWin.slice(0, mid));
  const p2H = Math.max(...cWin.slice(mid));
  const r1H = Math.max(...rWin.slice(0, mid));
  const r2H = Math.max(...rWin.slice(mid));
  if (p2H > p1H * 1.005 && r2H < r1H - 3.0) return "BEARISH_DIVERGENCE";
  return "NONE";
}

function detectStructure(bars: OHLCVBar[]): string {
  if (bars.length < 60) return "CONSOLIDATING";
  const s1 = bars.slice(-60, -40);
  const s2 = bars.slice(-40, -20);
  const s3 = bars.slice(-20);
  const h1 = Math.max(...s1.map((b) => b.high));
  const h2 = Math.max(...s2.map((b) => b.high));
  const h3 = Math.max(...s3.map((b) => b.high));
  const l1 = Math.min(...s1.map((b) => b.low));
  const l2 = Math.min(...s2.map((b) => b.low));
  const l3 = Math.min(...s3.map((b) => b.low));
  if (h3 > h2 && h2 > h1 && l3 > l2 && l2 > l1) return "UPTREND_HH_HL";
  if (h3 < h2 && h2 < h1 && l3 < l2 && l2 < l1) return "DOWNTREND_LH_LL";
  if (h3 > h2 && l3 > l2) return "DEVELOPING_UPTREND";
  if (h3 < h2 && l3 < l2) return "DEVELOPING_DOWNTREND";
  return "RANGE_BOUND";
}

function detectCandlesticks(bars: OHLCVBar[]): string[] {
  const out: string[] = [];
  if (bars.length < 3) return out;
  const c1 = bars[bars.length - 3];
  const c2 = bars[bars.length - 2];
  const c3 = bars[bars.length - 1];
  const body3 = Math.abs(c3.close - c3.open);
  const rng3 = Math.max(c3.high - c3.low, 1e-6);
  const upperW = c3.high - Math.max(c3.open, c3.close);
  const lowerW = Math.min(c3.open, c3.close) - c3.low;

  if (body3 / rng3 < 0.12) out.push("Doji (Indecision)");
  if (lowerW >= 2 * body3 && upperW <= 0.6 * body3 && body3 / rng3 > 0.08) out.push("Hammer (Bullish Reversal)");
  if (upperW >= 2 * body3 && lowerW <= 0.6 * body3 && body3 / rng3 > 0.08) out.push("Shooting Star (Bearish Reversal)");
  if (c2.close < c2.open && c3.close > c3.open && c3.close >= c2.open && c3.open <= c2.close) out.push("Bullish Engulfing");
  if (c2.close > c2.open && c3.close < c3.open && c3.open >= c2.close && c3.close <= c2.open) out.push("Bearish Engulfing");

  const body1 = Math.abs(c1.close - c1.open);
  const body2 = Math.abs(c2.close - c2.open);
  if (c1.close < c1.open && body2 < body1 * 0.45 && c3.close > c3.open && c3.close > (c1.open + c1.close) / 2) {
    out.push("Morning Star (Bullish)");
  }
  return out;
}

function detectChartPatterns(bars: OHLCVBar[], isSqueeze: boolean, structure: string): string[] {
  const out: string[] = [];
  if (bars.length < 65) return out;
  const lastClose = bars[bars.length - 1].close;
  const high20 = Math.max(...bars.slice(-21, -1).map((b) => b.high));
  const low20 = Math.min(...bars.slice(-21, -1).map((b) => b.low));
  const high50 = Math.max(...bars.slice(-51, -1).map((b) => b.high));
  const low50 = Math.min(...bars.slice(-51, -1).map((b) => b.low));

  if (lastClose > high20) out.push("20-Day Breakout");
  else if (lastClose < low20) out.push("20-Day Breakdown");
  if (lastClose > high50) out.push("50-Day Range Breakout");
  else if (lastClose < low50) out.push("50-Day Range Breakdown");
  if (isSqueeze) out.push("Volatility Squeeze");

  // Ascending triangle heuristic
  const f20 = bars.slice(-40, -20);
  const l20 = bars.slice(-20);
  const f20H = Math.max(...f20.map((b) => b.high));
  const l20H = Math.max(...l20.map((b) => b.high));
  const f20L = Math.min(...f20.map((b) => b.low));
  const l20L = Math.min(...l20.map((b) => b.low));
  if (Math.abs(f20H - l20H) / Math.max(lastClose, 1) < 0.025 && l20L > f20L * 1.02) {
    out.push("Ascending Triangle");
  }

  // Double bottom heuristic
  const low1 = Math.min(...bars.slice(-60, -25).map((b) => b.low));
  const low2 = Math.min(...bars.slice(-25).map((b) => b.low));
  const midHigh = Math.max(...bars.slice(-40, -15).map((b) => b.high));
  if (Math.abs(low1 - low2) / Math.max(low1, 1) < 0.025 && midHigh > Math.max(low1, low2) * 1.05 && lastClose > (low2 + midHigh) / 2) {
    out.push("Double Bottom");
  }

  // Bull flag heuristic
  const prior = (bars[bars.length - 12].close / Math.max(bars[bars.length - 32].close, 1e-6)) - 1;
  const flag = (lastClose / Math.max(bars[bars.length - 12].close, 1e-6)) - 1;
  if (prior > 0.08 && flag >= -0.04 && flag <= 0.02 && structure !== "DOWNTREND_LH_LL") {
    out.push("Bull Flag");
  }
  return out;
}

function detectSupportsResistances(bars: OHLCVBar[]): { supports: number[]; resistances: number[] } {
  const sub = bars.slice(-Math.min(140, bars.length));
  const lastClose = sub[sub.length - 1].close;
  const pH: number[] = [];
  const pL: number[] = [];
  for (let i = 2; i < sub.length - 2; i++) {
    const hMax = Math.max(sub[i - 2].high, sub[i - 1].high, sub[i].high, sub[i + 1].high, sub[i + 2].high);
    const lMin = Math.min(sub[i - 2].low, sub[i - 1].low, sub[i].low, sub[i + 1].low, sub[i + 2].low);
    if (sub[i].high >= hMax) pH.push(sub[i].high);
    if (sub[i].low <= lMin) pL.push(sub[i].low);
  }
  const cluster = (lvls: number[]) => {
    if (!lvls.length) return [];
    const sorted = [...lvls].sort((a, b) => a - b);
    const groups: number[][] = [[sorted[0]]];
    for (let i = 1; i < sorted.length; i++) {
      const g = groups[groups.length - 1];
      if (Math.abs(sorted[i] - g[g.length - 1]) / Math.max(g[g.length - 1], 1) <= 0.02) g.push(sorted[i]);
      else groups.push([sorted[i]]);
    }
    return groups.sort((a, b) => b.length - a.length).map((g) => round(g.reduce((s, x) => s + x, 0) / g.length));
  };
  let supports = cluster(pL).filter((x) => x < lastClose).sort((a, b) => b - a).slice(0, 3);
  let resistances = cluster(pH).filter((x) => x > lastClose).sort((a, b) => a - b).slice(0, 3);
  if (!supports.length) supports = [round(Math.min(...sub.slice(-20).map((b) => b.low)))];
  if (!resistances.length) resistances = [round(Math.max(...sub.slice(-20).map((b) => b.high)))];
  return { supports, resistances };
}

function retPct(closes: number[], n: number): number {
  if (closes.length < 2) return 0;
  const idx = Math.max(0, closes.length - 1 - n);
  return ((closes[closes.length - 1] - closes[idx]) / Math.max(closes[idx], 1e-6)) * 100;
}

export function computeChartOverlays(bars: OHLCVBar[], maxBars = 100) {
  const closes = bars.map((b) => b.close);
  const s20 = sma(closes, 20);
  const s50 = sma(closes, 50);
  const s200 = sma(closes, 200);
  const start = Math.max(0, bars.length - maxBars);
  return bars.slice(start).map((b, i) => {
    const idx = start + i;
    const win = closes.slice(Math.max(0, idx - 19), idx + 1);
    const mean = win.reduce((s, x) => s + x, 0) / win.length;
    const std = Math.sqrt(win.reduce((s, x) => s + (x - mean) ** 2, 0) / win.length);
    return {
      ...b,
      sma20: s20[idx],
      sma50: s50[idx],
      sma200: s200[idx],
      bbUpper: win.length === 20 ? mean + 2 * std : null,
      bbLower: win.length === 20 ? mean - 2 * std : null,
    };
  });
}

export function analyzeTechnicals(bars: OHLCVBar[], benchBars?: OHLCVBar[]): TechnicalResult {
  if (!bars || bars.length < 35) {
    return {
      sufficient_data: false,
      technical_score: 50,
      relative_strength_score: 50,
      trend_regime: "AWAITING_SYNC",
      annualized_volatility: 0,
      atr_14: 0,
      atr_pct: 0,
      rsi_14: null,
      adx_14: null,
      supertrend_signal: null,
      cross_signal: "NONE",
      divergence: "NONE",
      structure: "INSUFFICIENT_DATA",
      gap_signal: "NONE",
      weekly_trend: "NEUTRAL",
      adtv_cr_20: 0,
      liquidity_tier: "LOW",
      indicators: {},
      sub_scores: { trend: 14, momentum: 12, volume: 9, volatility: 6, price_action: 9 },
      positive_factors: [],
      negative_factors: ["Tap ↻ Sync to fetch real historical OHLCV bars from Yahoo Finance."],
      support_levels: [],
      resistance_levels: [],
      candlestick_patterns: [],
      chart_patterns: [],
      patterns_detected: [],
    };
  }

  const n = bars.length;
  const closes = bars.map((b) => b.close);
  const vols = bars.map((b) => b.volume || 0);
  const lastClose = closes[n - 1];
  const prevClose = closes[n - 2];

  const sma20Arr = sma(closes, 20);
  const sma50Arr = sma(closes, 50);
  const sma100Arr = sma(closes, 100);
  const sma200Arr = sma(closes, 200);
  const sma20 = sma20Arr[n - 1];
  const sma50 = sma50Arr[n - 1];
  const sma100 = sma100Arr[n - 1];
  const sma200 = sma200Arr[n - 1];
  const ema9 = ema(closes, 9)[n - 1];
  const ema20 = ema(closes, 20)[n - 1];
  const ema50 = ema(closes, 50)[n - 1];
  const ema200 = ema(closes, 200)[n - 1];

  // Golden Cross / Death Cross (SMA 50 vs SMA 200)
  let crossSignal = "NONE";
  if (n >= 206 && sma50Arr[n - 1] != null && sma200Arr[n - 1] != null && sma50Arr[n - 6] != null && sma200Arr[n - 6] != null) {
    if (sma50Arr[n - 1]! > sma200Arr[n - 1]! && sma50Arr[n - 6]! <= sma200Arr[n - 6]!) crossSignal = "GOLDEN_CROSS";
    else if (sma50Arr[n - 1]! < sma200Arr[n - 1]! && sma50Arr[n - 6]! >= sma200Arr[n - 6]!) crossSignal = "DEATH_CROSS";
    else crossSignal = sma50Arr[n - 1]! > sma200Arr[n - 1]! ? "BULLISH_ALIGNMENT" : "BEARISH_ALIGNMENT";
  }

  const { adx, plusDI, minusDI } = computeADX(bars, 14);
  const st = computeSupertrend(bars, 10, 3);
  const rsiArr = computeRSI(closes, 14);
  const rsi = rsiArr[n - 1];
  const divergence = detectDivergence(closes, rsiArr, 32);

  // MACD (12, 26, 9) + histogram slope (is momentum accelerating or decelerating?)
  const e12 = ema(closes, 12);
  const e26 = ema(closes, 26);
  const macdLine = e12.map((v, i) => v - e26[i]);
  const macdSig = ema(macdLine, 9);
  const macdHist = macdLine[n - 1] - macdSig[n - 1];
  const macdHistPrev = macdLine[n - 2] - macdSig[n - 2];
  const macdRising = macdHist > macdHistPrev;

  // Stoch RSI (14, 14, 3)
  const kArr: number[] = [];
  for (let i = Math.max(0, n - 5); i < n; i++) {
    const win = rsiArr.slice(Math.max(0, i - 13), i + 1);
    const mn = Math.min(...win);
    const mx = Math.max(...win);
    kArr.push(mx - mn > 1e-6 ? ((rsiArr[i] - mn) / (mx - mn)) * 100 : 50);
  }
  const stochRsiK = kArr.slice(-3).reduce((s, x) => s + x, 0) / Math.min(3, kArr.length);
  const roc12 = retPct(closes, 12);

  // Bollinger Width Percentile (true Volatility Contraction vs Expansion)
  const bbWidths: number[] = [];
  for (let i = 19; i < n; i++) {
    const win = closes.slice(i - 19, i + 1);
    const m = win.reduce((s, x) => s + x, 0) / 20;
    const sd = Math.sqrt(win.reduce((s, x) => s + (x - m) ** 2, 0) / 20);
    bbWidths.push(m > 0 ? ((4 * sd) / m) * 100 : 0);
  }
  const lastBBW = bbWidths[bbWidths.length - 1] || 0;
  const bbPctile = bbWidths.length >= 20
    ? (bbWidths.filter((w) => w < lastBBW).length / bbWidths.length) * 100
    : 50;
  const isSqueeze = bbPctile <= 20;
  const volRegime = isSqueeze ? "CONTRACTION" : bbPctile >= 80 ? "EXPANSION" : "NORMAL";

  const atr14 = computeATR(bars, 14)[n - 1];
  const atrPct = (atr14 / Math.max(lastClose, 1)) * 100;
  const logRets: number[] = [];
  for (let i = Math.max(1, n - 30); i < n; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) logRets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const lrMean = logRets.reduce((s, x) => s + x, 0) / Math.max(1, logRets.length);
  const histVol = Math.sqrt(logRets.reduce((s, x) => s + (x - lrMean) ** 2, 0) / Math.max(1, logRets.length)) * Math.sqrt(252);

  // Volume & Money Flow: RelVol, OBV, 20d VWAP proxy, A/D Line
  const vAvg20 = vols.slice(-20).reduce((s, x) => s + x, 0) / 20;
  const relVol = vAvg20 > 0 ? vols[n - 1] / vAvg20 : 1;
  let obv = 0;
  let obv10 = 0;
  let adLine = 0;
  let ad15 = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      if (closes[i] > closes[i - 1]) obv += vols[i];
      else if (closes[i] < closes[i - 1]) obv -= vols[i];
    }
    const hl = Math.max(bars[i].high - bars[i].low, 1e-6);
    const mfm = ((bars[i].close - bars[i].low) - (bars[i].high - bars[i].close)) / hl;
    adLine += mfm * vols[i];
    if (i === n - 11) obv10 = obv;
    if (i === n - 16) ad15 = adLine;
  }
  const obvSlope = (obv - obv10) / (Math.abs(obv10) + 1);
  const adTrend = adLine > ad15 ? "ACCUMULATION" : "DISTRIBUTION";

  let pvSum = 0;
  let vSum = 0;
  for (let i = Math.max(0, n - 20); i < n; i++) {
    pvSum += ((bars[i].high + bars[i].low + bars[i].close) / 3) * vols[i];
    vSum += vols[i];
  }
  const vwap20 = vSum > 0 ? pvSum / vSum : lastClose;

  // Price Action & Patterns
  const w52 = bars.slice(-Math.min(252, n));
  const high52w = Math.max(...w52.map((b) => b.high));
  const low52w = Math.min(...w52.map((b) => b.low));
  const prox52High = ((lastClose - high52w) / Math.max(high52w, 1)) * 100;
  const prox52Low = ((lastClose - low52w) / Math.max(low52w, 1)) * 100;
  const { supports, resistances } = detectSupportsResistances(bars);
  const structure = detectStructure(bars);
  const candlesticks = detectCandlesticks(bars);
  const chartPatterns = detectChartPatterns(bars, isSqueeze, structure);
  const gapPct = ((bars[n - 1].open - prevClose) / Math.max(prevClose, 1)) * 100;
  const gapSignal = gapPct >= 1.2 ? "GAP_UP" : gapPct <= -1.2 ? "GAP_DOWN" : "NONE";

  // Relative Strength vs NIFTY 50 (0-100)
  let rsScore = 50;
  let ex1m = 0;
  let ex3m = 0;
  let ex6m = 0;
  if (benchBars && benchBars.length >= 25) {
    const bCloses = benchBars.map((b) => b.close);
    ex1m = retPct(closes, 21) - retPct(bCloses, 21);
    ex3m = retPct(closes, 63) - retPct(bCloses, 63);
    ex6m = retPct(closes, 126) - retPct(bCloses, 126);
    rsScore = Math.max(5, Math.min(98, 50 + (0.35 * ex1m + 0.4 * ex3m + 0.25 * ex6m) * 2.2));
  }

  // ---------------- ORTHOGONAL 5-FACTOR SCORING (anti-multicollinearity) ----------------
  const pos: string[] = [];
  const neg: string[] = [];

  // ADX damping: sideways markets (ADX < 18) damp trend-following swings to reduce whipsaws
  const isSideways = adx < 18;
  const trendMult = isSideways ? 0.55 : adx >= 25 ? 1.1 : 0.88;

  // 1. Trend Structure (0..28, centered at 14) — uses ONE unified MA alignment metric instead of double-counting 3 SMAs
  let trendRaw = 0;
  const maVotes =
    (sma20 && lastClose > sma20 ? 1 : -1) +
    (sma50 && lastClose > sma50 ? 1 : -1) +
    (sma200 && lastClose > sma200 ? 1.5 : -1.5);
  trendRaw += maVotes * 2.1; // range ~[-7.35, +7.35]
  if (sma200 && lastClose > sma200) pos.push(`Above 200-DMA (₹${round(sma200)})`);
  else if (sma200) neg.push(`Below 200-DMA (₹${round(sma200)})`);

  if (crossSignal === "GOLDEN_CROSS") {
    trendRaw += 3.0;
    pos.push("Recent Golden Cross (50/200 DMA)");
  } else if (crossSignal === "DEATH_CROSS") {
    trendRaw -= 3.2;
    neg.push("Recent Death Cross (50/200 DMA)");
  }
  trendRaw += st.bullish ? 2.2 : -2.2;
  if (st.bullish) pos.push(`Supertrend bullish (₹${round(st.val)})`);
  else neg.push(`Supertrend bearish (₹${round(st.val)})`);
  if (structure === "UPTREND_HH_HL") {
    trendRaw += 2.0;
    pos.push("Higher Highs / Higher Lows");
  } else if (structure === "DOWNTREND_LH_LL") {
    trendRaw -= 2.0;
    neg.push("Lower Highs / Lower Lows");
  }
  if (adx >= 22) trendRaw += plusDI > minusDI ? 1.6 : -1.6;

  // Weekly multi-timeframe trend filter (group daily bars into ISO weeks; avoid daily whipsaws)
  let weeklyTrend: "BULLISH" | "BEARISH" | "NEUTRAL" = "NEUTRAL";
  const weekCloses: number[] = [];
  let lastWk = "";
  for (let i = 0; i < n; i++) {
    const dt = new Date(bars[i].time + "T00:00:00Z");
    const wkStart = new Date(dt);
    wkStart.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
    const key = wkStart.toISOString().slice(0, 10);
    if (key !== lastWk) {
      weekCloses.push(bars[i].close);
      lastWk = key;
    } else {
      weekCloses[weekCloses.length - 1] = bars[i].close;
    }
  }
  if (weekCloses.length >= 22) {
    const ws10 = weekCloses.slice(-10).reduce((s, x) => s + x, 0) / 10;
    const ws20 = weekCloses.slice(-20).reduce((s, x) => s + x, 0) / 20;
    const wkLast = weekCloses[weekCloses.length - 1];
    if (wkLast > ws10 && ws10 > ws20) {
      weeklyTrend = "BULLISH";
      trendRaw += 1.5;
      pos.push("Weekly trend bullish (10W > 20W SMA)");
    } else if (wkLast < ws10 && ws10 < ws20) {
      weeklyTrend = "BEARISH";
      trendRaw -= 1.5;
      neg.push("Weekly trend bearish (10W < 20W SMA)");
    }
  }

  // 20-day Average Daily Traded Value (INR Crore) for liquidity risk gating on small/mid-caps
  const adtvSlice = bars.slice(-Math.min(20, n));
  const adtvCr = round(
    adtvSlice.reduce((s, b) => s + b.close * (b.volume || 0), 0) / Math.max(1, adtvSlice.length) / 1e7,
    2
  );
  const liqTier: "HIGH" | "MODERATE" | "LOW" = adtvCr >= 25 ? "HIGH" : adtvCr >= 5 ? "MODERATE" : "LOW";
  if (liqTier === "LOW") neg.push(`Low liquidity (ADTV ₹${adtvCr} Cr/day) — higher slippage risk`);

  const trendPts = Math.max(0, Math.min(28, 14 + trendRaw * trendMult));
  if (isSideways) neg.push(`Low trend strength (ADX ${round(adx, 1)}) — choppy regime`);

  // 2. Momentum & Divergence (0..24, centered at 12)
  let momPts = 12;
  if (rsi >= 50 && rsi <= 68) {
    momPts += 3.8;
    pos.push(`Healthy RSI(14) ${round(rsi, 1)}`);
  } else if (rsi > 74) {
    momPts -= 2.5;
    neg.push(`Overbought RSI(14) ${round(rsi, 1)}`);
  } else if (rsi < 30) {
    // Anti-falling-knife: oversold ONLY gets reversal bonus with bullish divergence
    if (divergence === "BULLISH_DIVERGENCE") {
      momPts += 2.5;
      pos.push(`Oversold RSI (${round(rsi, 1)}) with bullish divergence`);
    } else {
      momPts -= 3.0;
      neg.push(`Oversold RSI (${round(rsi, 1)}) without divergence — falling-knife risk`);
    }
  } else if (rsi < 44) {
    momPts -= 2.8;
    neg.push(`Weak RSI (${round(rsi, 1)})`);
  }
  momPts += macdHist > 0 ? (macdRising ? 3.5 : 1.5) : (macdRising ? -1.0 : -3.5);
  if (macdHist > 0 && macdRising) pos.push("MACD expanding positive");
  else if (macdHist < 0 && !macdRising) neg.push("MACD weakening below signal");
  if (roc12 > 3) momPts += 1.8;
  else if (roc12 < -3) momPts -= 1.8;
  if (divergence === "BULLISH_DIVERGENCE") momPts += 2.2;
  else if (divergence === "BEARISH_DIVERGENCE") {
    momPts -= 2.4;
    neg.push("Bearish RSI divergence");
  }
  momPts = Math.max(0, Math.min(24, momPts));

  // 3. Volume & Money Flow (0..18, centered at 9)
  let volPts = 9;
  if (relVol >= 1.25 && lastClose > prevClose) {
    volPts += 3.8;
    pos.push(`Up-move volume expansion (${round(relVol)}x)`);
  } else if (relVol >= 1.25 && lastClose < prevClose) {
    volPts -= 3.8;
    neg.push(`Distribution volume (${round(relVol)}x)`);
  }
  volPts += obvSlope > 0.01 ? 2.2 : obvSlope < -0.01 ? -2.2 : 0;
  volPts += adTrend === "ACCUMULATION" ? 1.5 : -1.5;
  volPts += lastClose > vwap20 ? 1.5 : -1.5;
  volPts = Math.max(0, Math.min(18, volPts));

  // 4. Volatility & Squeeze (0..12, centered at 6)
  let vltPts = 6;
  if (histVol > 0.36) {
    vltPts -= 3.0;
    neg.push(`High annualized vol (${round(histVol * 100, 1)}%)`);
  } else if (histVol < 0.22) {
    vltPts += 2.5;
  }
  if (isSqueeze) {
    vltPts += 1.8;
    pos.push(`BB Squeeze (${round(bbPctile, 0)}th pctile)`);
  }
  vltPts = Math.max(0, Math.min(12, vltPts));

  // 5. Price Action & Patterns (0..18, centered at 9)
  let paPts = 9;
  if (chartPatterns.includes("20-Day Breakout") || chartPatterns.includes("50-Day Range Breakout")) {
    paPts += 3.2;
    pos.push("Multi-week resistance breakout");
  } else if (chartPatterns.includes("20-Day Breakdown") || chartPatterns.includes("50-Day Range Breakdown")) {
    paPts -= 3.2;
    neg.push("Multi-week support breakdown");
  }
  if (prox52High >= -10) {
    paPts += 2.5;
    pos.push(`Within ${Math.abs(round(prox52High, 1))}% of 52W high`);
  } else if (prox52Low <= 10) {
    paPts -= 2.5;
    neg.push(`Near 52W low (₹${round(low52w)})`);
  }
  if (chartPatterns.some((p) => ["Ascending Triangle", "Double Bottom", "Bull Flag"].includes(p))) paPts += 1.5;
  if (candlesticks.some((p) => p.includes("Bullish") || p.includes("Hammer") || p.includes("Morning Star"))) paPts += 1.0;
  if (candlesticks.some((p) => p.includes("Bearish") || p.includes("Shooting Star"))) paPts -= 1.0;
  paPts = Math.max(0, Math.min(18, paPts));

  const total = round(Math.max(0, Math.min(100, trendPts + momPts + volPts + vltPts + paPts)), 1);
  const regime = isSideways
    ? "SIDEWAYS_CHOP"
    : total >= 68
    ? "STRONG_UPTREND"
    : total >= 56
    ? "UPTREND"
    : total >= 44
    ? "SIDEWAYS"
    : total >= 32
    ? "DOWNTREND"
    : "STRONG_DOWNTREND";

  return {
    sufficient_data: true,
    technical_score: total,
    relative_strength_score: round(rsScore, 1),
    trend_regime: regime,
    annualized_volatility: round(histVol, 4),
    atr_14: round(atr14, 2),
    atr_pct: round(atrPct, 2),
    rsi_14: round(rsi, 1),
    adx_14: round(adx, 1),
    supertrend_signal: st.bullish ? "BULLISH" : "BEARISH",
    cross_signal: crossSignal,
    divergence,
    structure,
    gap_signal: gapSignal,
    weekly_trend: weeklyTrend,
    adtv_cr_20: adtvCr,
    liquidity_tier: liqTier,
    sub_scores: {
      trend: round(trendPts, 1),
      momentum: round(momPts, 1),
      volume: round(volPts, 1),
      volatility: round(vltPts, 1),
      price_action: round(paPts, 1),
    },
    indicators: {
      sma_20: sma20 ? round(sma20) : null,
      sma_50: sma50 ? round(sma50) : null,
      sma_100: sma100 ? round(sma100) : null,
      sma_200: sma200 ? round(sma200) : null,
      ema_9: round(ema9),
      ema_20: round(ema20),
      ema_50: round(ema50),
      ema_200: round(ema200),
      adx_14: round(adx, 1),
      plus_di: round(plusDI, 1),
      minus_di: round(minusDI, 1),
      supertrend: round(st.val),
      supertrend_signal: st.bullish ? "BULLISH" : "BEARISH",
      rsi_14: round(rsi, 1),
      macd_histogram: round(macdHist),
      macd_rising: macdRising,
      stoch_rsi_k: round(stochRsiK, 1),
      roc_12: round(roc12, 2),
      bb_width_pct: round(lastBBW, 1),
      bb_width_pctile: round(bbPctile, 0),
      volatility_regime: volRegime,
      atr_14: round(atr14),
      relative_volume: round(relVol, 2),
      vwap_20: round(vwap20),
      obv_trend: obvSlope >= 0 ? "ACCUMULATION" : "DISTRIBUTION",
      ad_trend: adTrend,
      high_52w: round(high52w),
      low_52w: round(low52w),
      prox_52w_high_pct: round(prox52High, 1),
      gap_pct: round(gapPct, 2),
      rs_1m: round(ex1m, 1),
      rs_3m: round(ex3m, 1),
      rs_6m: round(ex6m, 1),
    },
    positive_factors: pos.slice(0, 6),
    negative_factors: neg.slice(0, 6),
    support_levels: supports,
    resistance_levels: resistances,
    candlestick_patterns: candlesticks,
    chart_patterns: chartPatterns,
    patterns_detected: [...chartPatterns, ...candlesticks].slice(0, 8),
  };
}
