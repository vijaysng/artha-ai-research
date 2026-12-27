// ArthaAI Standalone Research Engine v3.0 (Zero Backend Required).
// - Fetches real 2y/5y OHLCV + dividends + splits directly from Yahoo Finance Chart API.
// - Persists real bars locally via expo-file-system (NO synthetic fallback candles!).
// - Runs orthogonal TA (ADX-damped), 3-model sector FA (+ live FMP/AV overrides + Yahoo TTM div),
//   context-aware RSS sentiment (4 feeds + per-stock on-demand), alert evaluation,
//   grounded AI Analyst (+ optional direct OpenAI/Gemini), and 5Y point-in-time backtester
//   with empirical score-bucket calibration.
import {
  MASTER_CONSTITUENTS,
  NewsItem,
  SEED_INDICES,
  SEED_NEWS,
  SeedConstituent,
} from "../data/constituentsSeed";
import {
  analyzeFundamentals,
  fetchLiveFundamentalOverride,
  fetchLiveRSSNews,
  FundamentalResult,
} from "./fundamentalSentiment";
import {
  CachedBarsEntry,
  CachedFundamentalOverride,
  CorporateEvents,
  LocalAlertRule,
  LocalSettings,
  saveCachedBars,
  TriggeredAlert,
} from "./localStore";
import { analyzeTechnicals, OHLCVBar, TechnicalResult } from "./technicalEngine";

export interface StockAnalysis {
  stock: {
    symbol: string;
    name: string;
    sector: string;
    industry: string;
    in_nifty50: boolean;
    in_sensex: boolean;
    last_price: number;
    prev_close: number;
    day_change: number;
    day_change_pct: number;
    data_status: string;
    data_source: string;
    quote_timestamp: string;
  };
  bars: OHLCVBar[];
  events: CorporateEvents;
  technicals: TechnicalResult;
  fundamentals: FundamentalResult;
  sentiment_score: number;
  news: NewsItem[];
  short_term: HorizonRec;
  long_term: HorizonRec;
  report: {
    executive_summary: string;
    investment_thesis: string;
    bullish_scenario: string;
    bearish_scenario: string;
    risk_factors: string[];
    invalidation_triggers: string[];
    citations: Array<{ source: string; detail: string }>;
  };
}

export interface HorizonRec {
  horizon_category: "SHORT_TERM" | "LONG_TERM";
  horizon_detail: string;
  rank: number;
  ai_score: number;
  technical_score: number;
  fundamental_score: number;
  sentiment_score: number;
  relative_strength_score: number;
  volatility_penalty: number;
  confidence_level: string;
  conviction_score: number;
  classification: string;
  current_price: number;
  day_change_pct: number;
  entry_low: number;
  entry_high: number;
  target_1: number;
  target_2: number;
  stop_loss: number;
  fair_value_low: number;
  fair_value_mid: number;
  fair_value_high: number;
  upside_pct: number;
  downside_pct: number;
  risk_reward_ratio: number;
  risk_level: string;
  technical_justification: string;
  fundamental_context: string;
  target_methodology: string;
  key_drivers: string[];
  key_risks: string[];
  data_status: string;
  symbol: string;
  company_name: string;
  sector: string;
}

export interface StandaloneSnapshot {
  indices: Array<{
    index_symbol: "NIFTY50" | "SENSEX";
    display_name: string;
    value: number;
    prev_close: number;
    change: number;
    change_pct: number;
    day_high: number;
    day_low: number;
    market_trend: string;
    data_status: string;
    data_source: string;
    as_of: string;
  }>;
  benchBars: OHLCVBar[];
  stocks: Record<string, StockAnalysis>;
  shortTermRanked: HorizonRec[];
  longTermRanked: HorizonRec[];
  avoidList: HorizonRec[];
  news: NewsItem[];
  sectors: Array<{ sector: string; count: number; avg_change_pct: number; avg_ai_score: number }>;
  breadth: { advancers: number; decliners: number; unchanged: number; ratio: number };
  sentimentSummary: { score: number; label: string; count: number };
  overallStatus: string;
  realSyncedCount: number;
  lastUpdated: string;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const EMPTY_EVENTS: CorporateEvents = { dividends_ttm_total: 0, last_dividend: null, recent_splits: [] };

function unpackEntry(entry?: CachedBarsEntry): { bars: OHLCVBar[]; events: CorporateEvents } {
  if (!entry || !Array.isArray(entry.bars)) return { bars: [], events: EMPTY_EVENTS };
  return {
    bars: entry.bars.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume })),
    events: entry.events || EMPTY_EVENTS,
  };
}

function packEntry(bars: OHLCVBar[], events: CorporateEvents): CachedBarsEntry {
  return {
    bars: bars.map((b) => [b.time, b.open, b.high, b.low, b.close, b.volume]),
    events,
    fetchedAt: new Date().toISOString(),
  };
}

async function fetchYahooChartWithEvents(
  ticker: string,
  range: "2y" | "5y" = "5y",
  timeoutMs = 8000
): Promise<{ bars: OHLCVBar[]; events: CorporateEvents } | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=${range}&interval=1d&events=div,splits`;
    const r = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!r.ok) return null;
    const json = await r.json();
    const res = json?.chart?.result?.[0];
    if (!res?.timestamp || !res?.indicators?.quote?.[0]) return null;

    const ts: number[] = res.timestamp;
    const q = res.indicators.quote[0];
    const adj: Array<number | null> | undefined = res.indicators.adjclose?.[0]?.adjclose;
    const ev = res.events || {};
    const splitRowsRaw = Object.values(ev.splits || {}) as Array<{ date: number; ratio?: string; numerator?: number; denominator?: number }>;
    const hasSplits = splitRowsRaw.length > 0;
    const bars: OHLCVBar[] = [];
    for (let i = 0; i < ts.length; i++) {
      const rawClose = q.close?.[i];
      if (rawClose == null || Number.isNaN(rawClose) || rawClose <= 0) continue;
      // Only adjust using adjclose when splits occurred; avoids dividend distortion on S/R & 200-DMA for high-yield PSUs
      const factor = hasSplits && adj && adj[i] != null && Number(adj[i]) > 0 ? Number(adj[i]) / Number(rawClose) : 1;
      const o = Number(q.open?.[i] ?? rawClose) * factor;
      const h = Number(q.high?.[i] ?? rawClose) * factor;
      const l = Number(q.low?.[i] ?? rawClose) * factor;
      const c = Number(rawClose) * factor;
      bars.push({
        time: new Date(ts[i] * 1000).toISOString().slice(0, 10),
        open: r2(o),
        high: r2(Math.max(o, h, c)),
        low: r2(Math.min(o, l, c)),
        close: r2(c),
        volume: Math.round(Number(q.volume?.[i] ?? 0)),
      });
    }
    if (bars.length < 30) return null;

    if (hasSplits) {
      const lastRaw = Number(q.close?.[ts.length - 1] ?? bars[bars.length - 1].close);
      const normFactor = lastRaw > 0 && bars[bars.length - 1].close > 0 ? lastRaw / bars[bars.length - 1].close : 1;
      if (Math.abs(normFactor - 1) > 0.002 && Math.abs(normFactor - 1) < 2.0) {
        for (const b of bars) {
          b.open = r2(b.open * normFactor);
          b.high = r2(b.high * normFactor);
          b.low = r2(b.low * normFactor);
          b.close = r2(b.close * normFactor);
        }
      }
    }

    // Parse Dividends (last 365 days TTM) & Splits
    const oneYearAgo = Date.now() / 1000 - 366 * 86400;
    const divRows = Object.values(ev.dividends || {}) as Array<{ date: number; amount: number }>;
    divRows.sort((a, b) => a.date - b.date);
    const ttmDiv = divRows.filter((d) => d.date >= oneYearAgo).reduce((s, d) => s + Number(d.amount || 0), 0);
    const lastDiv = divRows.length ? divRows[divRows.length - 1] : null;

    const splitRows = Object.values(ev.splits || {}) as Array<{ date: number; ratio?: string; numerator?: number; denominator?: number }>;
    splitRows.sort((a, b) => b.date - a.date);
    const recentSplits = splitRows.slice(0, 3).map((sp) => ({
      date: new Date(sp.date * 1000).toISOString().slice(0, 10),
      ratio: sp.ratio || `${sp.numerator || 1}:${sp.denominator || 1}`,
    }));

    return {
      bars,
      events: {
        dividends_ttm_total: r2(ttmDiv),
        last_dividend: lastDiv ? { date: new Date(lastDiv.date * 1000).toISOString().slice(0, 10), amount: r2(Number(lastDiv.amount || 0)) } : null,
        recent_splits: recentSplits,
      },
    };
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function classify(
  aiScore: number,
  tScore: number,
  fScore: number,
  horizon: "SHORT_TERM" | "LONG_TERM",
  rrRatio: number,
  barsCount: number,
  isSideways: boolean
): { cls: string; conf: string } {
  if (barsCount < 35) return { cls: "Insufficient Data", conf: "Low" };
  const spread = Math.abs(tScore - fScore);
  const conf = spread <= 18 && !isSideways ? "High" : spread <= 28 ? "Medium" : "Low";
  if (horizon === "SHORT_TERM") {
    if (aiScore >= 68 && tScore >= 62 && rrRatio >= 1.5 && !isSideways) return { cls: "Strong Buy Candidate", conf };
    if (aiScore >= 59 && tScore >= 54) return { cls: "Buy Candidate", conf };
    if (aiScore >= 50) return { cls: "Watchlist", conf };
    if (aiScore >= 41) return { cls: "Hold / Neutral", conf };
    return { cls: "Avoid", conf };
  }
  if (aiScore >= 68 && fScore >= 65) return { cls: "Strong Buy Candidate", conf };
  if (aiScore >= 59 && fScore >= 56) return { cls: "Buy Candidate", conf };
  if (aiScore >= 50) return { cls: "Watchlist", conf };
  if (aiScore >= 41) return { cls: "Hold / Neutral", conf };
  return { cls: "Avoid", conf };
}

function buildStockAnalysis(
  c: SeedConstituent,
  bars: OHLCVBar[],
  events: CorporateEvents,
  benchBars: OHLCVBar[],
  news: NewsItem[],
  weights: LocalSettings["weights"],
  fundOverride: CachedFundamentalOverride | undefined,
  dataStatus: string,
  dataSource: string
): StockAnalysis {
  const hasRealBars = bars.length >= 35;
  const lastPrice = hasRealBars ? r2(bars[bars.length - 1].close) : c.ref_price;
  const prevClose = hasRealBars && bars.length >= 2 ? r2(bars[bars.length - 2].close) : c.prev_close;
  const dayChg = r2(lastPrice - prevClose);
  const dayChgPct = prevClose > 0 ? r2((dayChg / prevClose) * 100) : c.day_change_pct;
  const quoteTs = hasRealBars ? bars[bars.length - 1].time : c.ref_date;

  const tech = analyzeTechnicals(bars, benchBars);
  const fund = analyzeFundamentals(c, lastPrice, fundOverride, events);
  const isSideways = tech.trend_regime === "SIDEWAYS_CHOP";

  const stockNews = news.filter((a) => a.symbol === c.symbol);
  let wSum = 0;
  let wTot = 0;
  for (const a of news) {
    const w = a.symbol === c.symbol ? 1.0 : a.category === "macro" || a.category === "fii_dii" ? 0.14 : 0;
    if (w > 0) {
      wSum += a.sentiment_numeric * w;
      wTot += w;
    }
  }
  const sentScore = r2(wTot > 0 ? Math.max(10, Math.min(95, 52 + (wSum / wTot) * 42)) : 52);

  const wSumRaw = Math.max(0.01, weights.technical + weights.fundamental + weights.sentiment + weights.relative_strength);
  const wT0 = weights.technical / wSumRaw;
  const wF0 = weights.fundamental / wSumRaw;
  const wS0 = weights.sentiment / wSumRaw;
  const wR0 = weights.relative_strength / wSumRaw;

  const evalHz = (horizon: "SHORT_TERM" | "LONG_TERM"): HorizonRec => {
    const wt = horizon === "SHORT_TERM" ? wT0 * 1.25 : wT0 * 0.6;
    const wf = horizon === "SHORT_TERM" ? wF0 * 0.65 : wF0 * 1.45;
    const ws = horizon === "SHORT_TERM" ? wS0 * 1.05 : wS0 * 0.85;
    const wr = horizon === "SHORT_TERM" ? wR0 * 1.35 : wR0 * 0.9;
    const raw =
      (tech.technical_score * wt +
        fund.fundamental_score * wf +
        sentScore * ws +
        tech.relative_strength_score * wr) / (wt + wf + ws + wr);
    const volPen = tech.annualized_volatility > 0.35 ? Math.min(10, (tech.annualized_volatility - 0.35) * 35) : 0;
    const aiScore = r2(Math.max(0, Math.min(100, raw - volPen)));

    const atr = tech.atr_14 || lastPrice * 0.018;
    const sup = tech.support_levels[0] || lastPrice * 0.95;
    const res = tech.resistance_levels[0] || lastPrice * 1.06;

    const entryLow = horizon === "SHORT_TERM" ? r2(Math.max(lastPrice - 0.65 * atr, sup * 1.005)) : r2(Math.min(lastPrice * 0.96, fund.fair_value_low * 1.02));
    const entryHigh = horizon === "SHORT_TERM" ? r2(lastPrice + 0.25 * atr) : r2(lastPrice * 1.02);
    const stopLoss = horizon === "SHORT_TERM" ? r2(Math.max(Math.min(sup * 0.985, lastPrice - 1.6 * atr), lastPrice * 0.88)) : r2(lastPrice * 0.82);
    const target1 = horizon === "SHORT_TERM" ? r2(Math.max(res, lastPrice + 2.0 * atr)) : fund.fair_value_mid;
    const target2 = horizon === "SHORT_TERM" ? r2(Math.max(target1 + 1.5 * atr, lastPrice + 3.4 * atr)) : fund.fair_value_high;
    const upside = r2(((target1 - lastPrice) / Math.max(lastPrice, 1)) * 100);
    const downside = r2(((lastPrice - stopLoss) / Math.max(lastPrice, 1)) * 100);
    const rr = r2(Math.max(0.1, (target1 - lastPrice) / Math.max(lastPrice - stopLoss, lastPrice * 0.02)));
    const { cls, conf } = classify(aiScore, tech.technical_score, fund.fundamental_score, horizon, rr, bars.length, isSideways);

    return {
      horizon_category: horizon,
      horizon_detail: horizon === "SHORT_TERM" ? (tech.technical_score >= 60 ? "1–4 weeks" : "1–3 months") : (fund.fundamental_score >= 68 ? "1–3 years" : "6–12 months"),
      rank: 0,
      ai_score: aiScore,
      technical_score: tech.technical_score,
      fundamental_score: fund.fundamental_score,
      sentiment_score: sentScore,
      relative_strength_score: tech.relative_strength_score,
      volatility_penalty: r2(volPen),
      confidence_level: conf,
      conviction_score: r2(
        Math.max(
          15,
          Math.min(
            95,
            0.5 * aiScore +
              0.2 * (hasRealBars ? (tech.liquidity_tier === "LOW" ? 52 : 82) : 35) +
              0.15 * (fund.is_price_scaled ? 60 : fund.has_fundamentals ? 85 : 30) +
              0.15 * Math.max(0, 100 - Math.abs(tech.technical_score - fund.fundamental_score) * 2.1)
          )
        )
      ),
      classification: cls,
      current_price: lastPrice,
      day_change_pct: dayChgPct,
      entry_low: Math.min(entryLow, entryHigh),
      entry_high: Math.max(entryLow, entryHigh),
      target_1: target1,
      target_2: target2,
      stop_loss: stopLoss,
      fair_value_low: fund.fair_value_low,
      fair_value_mid: fund.fair_value_mid,
      fair_value_high: fund.fair_value_high,
      upside_pct: upside,
      downside_pct: downside,
      risk_reward_ratio: rr,
      risk_level: tech.annualized_volatility >= 0.34 ? "High" : tech.annualized_volatility <= 0.2 ? "Low" : "Moderate",
      technical_justification: (tech.technical_score >= 50 ? tech.positive_factors : tech.negative_factors).slice(0, 3).join("; ") || tech.trend_regime,
      fundamental_context: (fund.fundamental_score >= 50 ? fund.positive_factors : fund.negative_factors).slice(0, 3).join("; ") || `${fund.valuation_model}`,
      target_methodology: horizon === "SHORT_TERM" ? `ATR(14) ₹${atr} & pivot S/R sizing (1.6×ATR stop, 2×/3.4×ATR targets).` : fund.valuation_methodology,
      key_drivers: [...tech.positive_factors.slice(0, 2), ...fund.positive_factors.slice(0, 2)],
      key_risks: [...tech.negative_factors.slice(0, 2), ...fund.negative_factors.slice(0, 2)],
      data_status: dataStatus,
      symbol: c.symbol,
      company_name: c.name,
      sector: c.sector,
    };
  };

  const st = evalHz("SHORT_TERM");
  const lt = evalHz("LONG_TERM");
  const citations = [
    { source: dataSource, detail: `${dataStatus} • ${quoteTs} (${bars.length} real bars)` },
    { source: `FA: ${fund.source}`, detail: `${fund.valuation_model} • ${fund.reporting_period}` },
    ...stockNews.slice(0, 2).map((a) => ({ source: a.source, detail: `${a.headline.slice(0, 58)} (${a.sentiment_label})` })),
  ];

  return {
    stock: {
      symbol: c.symbol,
      name: c.name,
      sector: c.sector,
      industry: c.industry,
      in_nifty50: c.in_nifty50,
      in_sensex: c.in_sensex,
      last_price: lastPrice,
      prev_close: prevClose,
      day_change: dayChg,
      day_change_pct: dayChgPct,
      data_status: dataStatus,
      data_source: dataSource,
      quote_timestamp: quoteTs,
    },
    bars,
    events,
    technicals: tech,
    fundamentals: fund,
    sentiment_score: sentScore,
    news: stockNews,
    short_term: st,
    long_term: lt,
    report: {
      executive_summary: `${c.name} (${c.symbol}) trades at ₹${lastPrice.toLocaleString("en-IN")} (${dayChgPct >= 0 ? "+" : ""}${dayChgPct}%, ${dataStatus}). Short-Term: ${st.classification} (${st.ai_score}/100, Conf: ${st.confidence_level}). Long-Term: ${lt.classification} (${lt.ai_score}/100, ${fund.valuation_model}). Composite scores reflect factor alignment — not profit probabilities.`,
      investment_thesis: `Fundamental ${fund.fundamental_score}/100 (${fund.source}): P/E ${fund.metrics.pe_ratio}x, P/B ${fund.metrics.pb_ratio}x, EV/EBITDA ${fund.metrics.ev_ebitda}x, ROE ${fund.metrics.roe_pct}%, Rev +${fund.metrics.revenue_growth_pct}%, PAT +${fund.metrics.net_profit_growth_pct}%. Technical ${tech.technical_score}/100 (${tech.trend_regime.replace(/_/g, " ")}, ADX ${tech.adx_14 ?? "—"}, RSI ${tech.rsi_14 ?? "—"}, Cross: ${tech.cross_signal}). Fair value band ₹${fund.fair_value_low}–₹${fund.fair_value_high}.`,
      bullish_scenario: `Bullish path toward ₹${st.target_2} (swing) / ₹${lt.fair_value_high} (long-term): ${[...tech.positive_factors.slice(0, 2), ...fund.positive_factors.slice(0, 2)].join("; ") || "Continued earnings execution."}`,
      bearish_scenario: `Bearish risk below ₹${st.stop_loss}: ${[...tech.negative_factors.slice(0, 2), ...fund.negative_factors.slice(0, 2)].join("; ") || "Valuation compression or broad NIFTY risk-off."}`,
      risk_factors: [...new Set([...st.key_risks, ...lt.key_risks])].slice(0, 5),
      invalidation_triggers: [
        `Daily close below stop-loss ₹${st.stop_loss}`,
        "Deterioration in quarterly ROE/earnings growth vs sector",
        "Shift in NIFTY 50 regime to risk-off / FII heavy outflows",
      ],
      citations,
    },
  };
}

function finalizeSnapshot(
  indices: StandaloneSnapshot["indices"],
  benchBars: OHLCVBar[],
  stocks: Record<string, StockAnalysis>,
  news: NewsItem[],
  overallStatus: string,
  realSyncedCount: number
): StandaloneSnapshot {
  const all = Object.values(stocks);
  const stList = all.map((x) => ({ ...x.short_term })).sort((a, b) => b.ai_score - a.ai_score);
  stList.forEach((r, i) => {
    r.rank = i + 1;
    stocks[r.symbol].short_term.rank = i + 1;
  });
  const ltList = all.map((x) => ({ ...x.long_term })).sort((a, b) => b.ai_score - a.ai_score);
  ltList.forEach((r, i) => {
    r.rank = i + 1;
    stocks[r.symbol].long_term.rank = i + 1;
  });
  const avoidList = [...stList].sort((a, b) => a.ai_score - b.ai_score).slice(0, 6);

  let adv = 0;
  let dec = 0;
  let unc = 0;
  const secMap: Record<string, { chgSum: number; aiSum: number; count: number }> = {};
  for (const s of all) {
    if (s.stock.day_change_pct > 0.05) adv++;
    else if (s.stock.day_change_pct < -0.05) dec++;
    else unc++;
    const k = s.stock.sector;
    if (!secMap[k]) secMap[k] = { chgSum: 0, aiSum: 0, count: 0 };
    secMap[k].chgSum += s.stock.day_change_pct;
    secMap[k].aiSum += s.short_term.ai_score;
    secMap[k].count++;
  }
  const sectors = Object.entries(secMap)
    .map(([sector, v]) => ({
      sector,
      count: v.count,
      avg_change_pct: r2(v.chgSum / v.count),
      avg_ai_score: r2(v.aiSum / v.count),
    }))
    .sort((a, b) => b.avg_ai_score - a.avg_ai_score);

  const avgSent = news.length ? news.reduce((s, a) => s + a.sentiment_numeric, 0) / news.length : 0;
  const sentSc = r2(Math.max(5, Math.min(95, 50 + avgSent * 42)));
  const sentLbl = sentSc >= 62 ? "Bullish" : sentSc >= 54 ? "Mildly Bullish" : sentSc >= 46 ? "Neutral" : sentSc >= 38 ? "Cautious" : "Bearish";

  return {
    indices,
    benchBars,
    stocks,
    shortTermRanked: stList,
    longTermRanked: ltList,
    avoidList,
    news,
    sectors,
    breadth: { advancers: adv, decliners: dec, unchanged: unc, ratio: r2(adv / Math.max(1, dec)) },
    sentimentSummary: { score: sentSc, label: sentLbl, count: news.length },
    overallStatus,
    realSyncedCount,
    lastUpdated: new Date().toISOString(),
  };
}

// Instant launch using persisted real bars (if previously synced) or honest empty-bars SNAPSHOT (zero fake candles!)
export function buildInstantSnapshot(
  weights: LocalSettings["weights"],
  barsCache: Record<string, CachedBarsEntry> = {},
  fundCache: Record<string, CachedFundamentalOverride> = {}
): StandaloneSnapshot {
  const nPack = unpackEntry(barsCache["^NSEI"]);
  const sPack = unpackEntry(barsCache["^BSESN"]);
  const nSeed = SEED_INDICES.NIFTY50;
  const sSeed = SEED_INDICES.SENSEX;

  const mkIndex = (
    sym: "NIFTY50" | "SENSEX",
    name: string,
    bars: OHLCVBar[],
    seed: typeof nSeed
  ) => {
    if (bars.length >= 2) {
      const last = bars[bars.length - 1];
      const prev = bars[bars.length - 2];
      const chg = r2(last.close - prev.close);
      const sma50 = bars.slice(-50).reduce((s, b) => s + b.close, 0) / Math.min(50, bars.length);
      return {
        index_symbol: sym,
        display_name: name,
        value: last.close,
        prev_close: prev.close,
        change: chg,
        change_pct: r2((chg / prev.close) * 100),
        day_high: last.high,
        day_low: last.low,
        market_trend: last.close > sma50 ? "BULLISH" : "CAUTION",
        data_status: "EOD_CACHED",
        data_source: "yahoo_finance",
        as_of: last.time,
      };
    }
    return {
      index_symbol: sym,
      display_name: name,
      value: seed.value,
      prev_close: seed.prev_close,
      change: seed.change,
      change_pct: seed.change_pct,
      day_high: seed.day_high,
      day_low: seed.day_low,
      market_trend: "SNAPSHOT",
      data_status: "SNAPSHOT",
      data_source: "bundled_ref",
      as_of: seed.as_of,
    };
  };

  const indices = [
    mkIndex("NIFTY50", "NIFTY 50", nPack.bars, nSeed),
    mkIndex("SENSEX", "BSE SENSEX", sPack.bars, sSeed),
  ];

  const stocks: Record<string, StockAnalysis> = {};
  let realCount = 0;
  for (const c of MASTER_CONSTITUENTS) {
    const { bars, events } = unpackEntry(barsCache[c.symbol]);
    const hasReal = bars.length >= 35;
    if (hasReal) realCount++;
    stocks[c.symbol] = buildStockAnalysis(
      c,
      bars,
      events,
      nPack.bars,
      SEED_NEWS,
      weights,
      fundCache[c.symbol],
      hasReal ? "EOD_CACHED" : "AWAITING_SYNC",
      hasReal ? "yahoo_finance" : "bundled_ref"
    );
  }
  const overall = realCount >= 35 ? "EOD_CACHED" : realCount > 0 ? "PARTIAL" : "SNAPSHOT";
  return finalizeSnapshot(indices, nPack.bars, stocks, SEED_NEWS, overall, realCount);
}

// Refresh 5Y/2Y real OHLCV + div/splits + 4 RSS feeds and persist bars locally via expo-file-system
export async function refreshLiveSnapshot(
  current: StandaloneSnapshot,
  settings: LocalSettings,
  barsCache: Record<string, CachedBarsEntry>,
  fundCache: Record<string, CachedFundamentalOverride>,
  onProgress?: (msg: string) => void
): Promise<{ snapshot: StandaloneSnapshot; updatedBarsCache: Record<string, CachedBarsEntry> }> {
  let news = current.news;
  if (settings.enableRss) {
    onProgress?.("Fetching 4 Indian finance RSS feeds...");
    const liveNews = await fetchLiveRSSNews(settings);
    if (liveNews.length >= 5) news = liveNews;
  }

  const nextCache: Record<string, CachedBarsEntry> = { ...barsCache };
  let benchBars = current.benchBars;
  const indices = current.indices.map((x) => ({ ...x }));
  const stocks: Record<string, StockAnalysis> = { ...current.stocks };
  let liveHits = 0;

  if (settings.enableYahoo) {
    const rng = settings.historyRange || "5y";
    onProgress?.(`Syncing NIFTY 50 & SENSEX (${rng} + dividends/splits)...`);
    const [nRes, sRes] = await Promise.all([
      fetchYahooChartWithEvents("^NSEI", rng),
      fetchYahooChartWithEvents("^BSESN", rng),
    ]);
    if (nRes) {
      nextCache["^NSEI"] = packEntry(nRes.bars, nRes.events);
      benchBars = nRes.bars;
      const last = nRes.bars[nRes.bars.length - 1];
      const prev = nRes.bars[nRes.bars.length - 2] || last;
      const chg = r2(last.close - prev.close);
      const sma50 = nRes.bars.slice(-50).reduce((s, b) => s + b.close, 0) / Math.min(50, nRes.bars.length);
      indices[0] = {
        index_symbol: "NIFTY50",
        display_name: "NIFTY 50",
        value: last.close,
        prev_close: prev.close,
        change: chg,
        change_pct: r2((chg / prev.close) * 100),
        day_high: last.high,
        day_low: last.low,
        market_trend: last.close > sma50 ? "BULLISH" : "CAUTION",
        data_status: "EOD_LIVE",
        data_source: "yahoo_finance",
        as_of: last.time,
      };
    }
    if (sRes) {
      nextCache["^BSESN"] = packEntry(sRes.bars, sRes.events);
      const last = sRes.bars[sRes.bars.length - 1];
      const prev = sRes.bars[sRes.bars.length - 2] || last;
      const chg = r2(last.close - prev.close);
      const sma50 = sRes.bars.slice(-50).reduce((s, b) => s + b.close, 0) / Math.min(50, sRes.bars.length);
      indices[1] = {
        index_symbol: "SENSEX",
        display_name: "BSE SENSEX",
        value: last.close,
        prev_close: prev.close,
        change: chg,
        change_pct: r2((chg / prev.close) * 100),
        day_high: last.high,
        day_low: last.low,
        market_trend: last.close > sma50 ? "BULLISH" : "CAUTION",
        data_status: "EOD_LIVE",
        data_source: "yahoo_finance",
        as_of: last.time,
      };
    }

    for (let i = 0; i < MASTER_CONSTITUENTS.length; i += 8) {
      const batch = MASTER_CONSTITUENTS.slice(i, i + 8);
      onProgress?.(`Syncing ${rng} real bars ${i + 1}–${Math.min(i + 8, 50)} / 50...`);
      await Promise.all(
        batch.map(async (c) => {
          const res = await fetchYahooChartWithEvents(`${c.symbol}.NS`, rng, 8000);
          if (res) {
            liveHits++;
            nextCache[c.symbol] = packEntry(res.bars, res.events);
            stocks[c.symbol] = buildStockAnalysis(c, res.bars, res.events, benchBars, news, settings.weights, fundCache[c.symbol], "EOD_LIVE", "yahoo_finance");
          } else {
            const existing = stocks[c.symbol];
            stocks[c.symbol] = buildStockAnalysis(c, existing.bars, existing.events, benchBars, news, settings.weights, fundCache[c.symbol], existing.stock.data_status, existing.stock.data_source);
          }
        })
      );
    }
    // Persist real bars locally so charts & 5Y backtest survive app restarts offline
    await saveCachedBars(nextCache);
  } else {
    for (const c of MASTER_CONSTITUENTS) {
      const existing = stocks[c.symbol];
      stocks[c.symbol] = buildStockAnalysis(c, existing.bars, existing.events, benchBars, news, settings.weights, fundCache[c.symbol], existing.stock.data_status, existing.stock.data_source);
    }
  }

  const realCount = Object.values(stocks).filter((s) => s.bars.length >= 35).length;
  const overall = liveHits >= 35 ? "EOD_LIVE" : realCount >= 35 ? "EOD_CACHED" : realCount > 0 ? "PARTIAL" : "SNAPSHOT";
  return {
    snapshot: finalizeSnapshot(indices, benchBars, stocks, news, overall, realCount),
    updatedBarsCache: nextCache,
  };
}

// Fetch live fundamentals (FMP Stable / Alpha Vantage) for top N symbols (default 15 to respect free-tier quotas)
export async function syncLiveFundamentals(
  settings: LocalSettings,
  existing: Record<string, CachedFundamentalOverride>,
  limit = 15,
  onProgress?: (msg: string) => void
): Promise<{ updated: Record<string, CachedFundamentalOverride>; hits: number }> {
  const next = { ...existing };
  let hits = 0;
  const syms = MASTER_CONSTITUENTS.slice(0, limit).map((c) => c.symbol);
  for (let i = 0; i < syms.length; i++) {
    const sym = syms[i];
    onProgress?.(`Fundamentals ${i + 1}/${syms.length}: ${sym}...`);
    const ov = await fetchLiveFundamentalOverride(sym, settings);
    if (ov) {
      next[sym] = ov;
      hits++;
    }
  }
  return { updated: next, hits };
}

// Evaluate all user Alert Rules on-device automatically after sync
export function evaluateAlerts(snap: StandaloneSnapshot, rules: LocalAlertRule[]): TriggeredAlert[] {
  const now = new Date().toISOString().slice(0, 16).replace("T", " ");
  const out: TriggeredAlert[] = [];
  for (const r of rules) {
    const st = snap.stocks[r.symbol];
    if (!st || st.bars.length < 35) continue;
    const px = st.stock.last_price;
    const s200 = st.technicals.indicators.sma_200;
    const rsi = st.technicals.rsi_14;
    let msg = "";
    if (r.alert_type === "PRICE_ABOVE" && r.threshold_value && px >= r.threshold_value) {
      msg = `${r.symbol} crossed above ₹${r.threshold_value} (now ₹${px}).`;
    } else if (r.alert_type === "PRICE_BELOW" && r.threshold_value && px <= r.threshold_value) {
      msg = `${r.symbol} dropped below ₹${r.threshold_value} (now ₹${px}).`;
    } else if (r.alert_type === "BREAKOUT_200DMA" && s200 && px >= s200 && ((px - s200) / s200) <= 0.04) {
      msg = `${r.symbol} near/above 200-DMA ₹${s200} (now ₹${px}).`;
    } else if (r.alert_type === "GOLDEN_CROSS" && st.technicals.cross_signal === "GOLDEN_CROSS") {
      msg = `${r.symbol} flashed a Golden Cross (SMA 50 > SMA 200).`;
    } else if (r.alert_type === "RSI_OVERBOUGHT" && rsi != null && rsi >= (r.threshold_value || 70)) {
      msg = `${r.symbol} RSI(14) overbought at ${rsi}.`;
    } else if (r.alert_type === "RSI_OVERSOLD" && rsi != null && rsi <= (r.threshold_value || 35)) {
      msg = `${r.symbol} RSI(14) oversold at ${rsi}.`;
    }
    if (msg) {
      out.push({ id: `${r.id}-${st.stock.quote_timestamp}`, ruleId: r.id, symbol: r.symbol, alert_type: r.alert_type, message: msg, triggered_at: now });
    }
  }
  return out;
}

// Upgraded 5-Year Point-in-Time Backtester with Empirical Score Calibration
export interface BacktestResult {
  ready: boolean;
  years_covered: number;
  universe_size: number;
  total_trades: number;
  hit_rate_pct: number;
  avg_1w_pct: number | null;
  avg_1m_pct: number | null;
  avg_3m_pct: number | null;
  avg_1y_pct: number | null;
  strategy_return_pct: number;
  benchmark_return_pct: number;
  alpha_pct: number;
  max_drawdown_pct: number;
  sharpe_est: number | null;
  t_stat_est: number | null;
  calibration: Array<{ bucket: string; count: number; win_rate_pct: number; avg_ret_pct: number }>;
  equity_curve: Array<{ date: string; strategy: number; benchmark: number }>;
  trades: Array<{ symbol: string; date: string; score: number; entry: number; ret_pct: number; outcome: string }>;
}

function lastIdxOnOrBefore(bars: OHLCVBar[], targetDate: string): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time <= targetDate) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export function runOnDeviceBacktest(snap: StandaloneSnapshot, costBps = 25): BacktestResult {
  const realStocks = Object.values(snap.stocks).filter((s) => s.bars.length >= 160);
  const bench = snap.benchBars;
  if (realStocks.length < 10 || bench.length < 160) {
    return {
      ready: false,
      years_covered: 0,
      universe_size: realStocks.length,
      total_trades: 0,
      hit_rate_pct: 0,
      avg_1w_pct: null,
      avg_1m_pct: null,
      avg_3m_pct: null,
      avg_1y_pct: null,
      strategy_return_pct: 0,
      benchmark_return_pct: 0,
      alpha_pct: 0,
      max_drawdown_pct: 0,
      sharpe_est: null,
      t_stat_est: null,
      calibration: [],
      equity_curve: [],
      trades: [],
    };
  }

  const dragPct = (costBps * 2) / 100;
  const step = 21;
  const hold = 21;
  const startIdx = Math.min(200, Math.floor(bench.length * 0.25));

  let eq = 100;
  let bEq = 100;
  let peak = 100;
  let maxDd = 0;
  const periodRets: number[] = [];
  const excessRets: number[] = [];
  const curve: BacktestResult["equity_curve"] = [{ date: bench[startIdx]?.time || "", strategy: 100, benchmark: 100 }];
  const trades: BacktestResult["trades"] = [];
  const all1w: number[] = [];
  const all1m: number[] = [];
  const all3m: number[] = [];
  const all1y: number[] = [];
  const bucketMap: Record<string, { rets: number[] }> = {
    "<45": { rets: [] },
    "45–55": { rets: [] },
    "55–65": { rets: [] },
    "65+": { rets: [] },
  };

  for (let idx = startIdx; idx < bench.length - hold - 1; idx += step) {
    const sigDate = bench[idx].time;
    const benchSlice = bench.slice(0, idx + 1);
    const cands: Array<{ sc: number; sym: string; entry: number; exit: number; r1w?: number; r3m?: number; r1y?: number }> = [];

    for (const s of realStocks) {
      const sBars = s.bars;
      // STRICTLY <= sigDate (fixes off-by-one future-bar leakage on holidays/suspensions!)
      const endPos = lastIdxOnOrBefore(sBars, sigDate);
      if (endPos < 65 || endPos + hold >= sBars.length) continue;
      const slice = sBars.slice(0, endPos + 1);
      const ta = analyzeTechnicals(slice, benchSlice);
      const sc = 0.72 * ta.technical_score + 0.28 * ta.relative_strength_score;
      const entry = slice[slice.length - 1].close;
      const exit = sBars[endPos + hold].close;
      const net = r2(((exit - entry) / entry) * 100 - dragPct);
      const bk = sc < 45 ? "<45" : sc < 55 ? "45–55" : sc < 65 ? "55–65" : "65+";
      bucketMap[bk].rets.push(net);

      cands.push({
        sc,
        sym: s.stock.symbol,
        entry,
        exit,
        r1w: endPos + 5 < sBars.length ? ((sBars[endPos + 5].close - entry) / entry) * 100 - dragPct : undefined,
        r3m: endPos + 63 < sBars.length ? ((sBars[endPos + 63].close - entry) / entry) * 100 - dragPct : undefined,
        r1y: endPos + 252 < sBars.length ? ((sBars[endPos + 252].close - entry) / entry) * 100 - dragPct : undefined,
      });
    }

    cands.sort((a, b) => b.sc - a.sc);
    const picked = cands.slice(0, 5);
    if (!picked.length) continue;

    const batchRets: number[] = [];
    for (const p of picked) {
      const net = r2(((p.exit - p.entry) / p.entry) * 100 - dragPct);
      batchRets.push(net);
      all1m.push(net);
      if (p.r1w !== undefined) all1w.push(p.r1w);
      if (p.r3m !== undefined) all3m.push(p.r3m);
      if (p.r1y !== undefined) all1y.push(p.r1y);
      trades.push({
        symbol: p.sym,
        date: sigDate,
        score: r2(p.sc),
        entry: p.entry,
        ret_pct: net,
        outcome: net > 0.2 ? "WIN" : net < -0.2 ? "LOSS" : "FLAT",
      });
    }
    const avgRet = batchRets.reduce((s, x) => s + x, 0) / batchRets.length;
    periodRets.push(avgRet);
    const bRet = ((bench[idx + hold].close - bench[idx].close) / bench[idx].close) * 100;
    excessRets.push(avgRet - bRet);
    eq *= 1 + avgRet / 100;
    bEq *= 1 + bRet / 100;
    peak = Math.max(peak, eq);
    maxDd = Math.min(maxDd, ((eq - peak) / peak) * 100);
    curve.push({ date: bench[idx + hold].time, strategy: r2(eq), benchmark: r2(bEq) });
  }

  const avg = (arr: number[]) => (arr.length ? r2(arr.reduce((s, x) => s + x, 0) / arr.length) : null);
  let sharpe: number | null = null;
  let tStat: number | null = null;
  if (periodRets.length >= 4) {
    const mu = periodRets.reduce((s, x) => s + x, 0) / periodRets.length;
    const sd = Math.sqrt(periodRets.reduce((s, x) => s + (x - mu) ** 2, 0) / periodRets.length);
    if (sd > 1e-6) sharpe = r2((mu / sd) * Math.sqrt(252 / hold));
    const emu = excessRets.reduce((s, x) => s + x, 0) / excessRets.length;
    const esd = Math.sqrt(excessRets.reduce((s, x) => s + (x - emu) ** 2, 0) / excessRets.length);
    if (esd > 1e-6) tStat = r2((emu / esd) * Math.sqrt(excessRets.length));
  }

  const calibration = Object.entries(bucketMap).map(([bucket, v]) => ({
    bucket,
    count: v.rets.length,
    win_rate_pct: v.rets.length ? r2((v.rets.filter((x) => x > 0).length / v.rets.length) * 100) : 0,
    avg_ret_pct: v.rets.length ? r2(v.rets.reduce((s, x) => s + x, 0) / v.rets.length) : 0,
  }));

  const wins = trades.filter((t) => t.ret_pct > 0).length;
  const sCum = r2(eq - 100);
  const bCum = r2(bEq - 100);
  return {
    ready: true,
    years_covered: r2((bench.length - startIdx) / 252),
    universe_size: realStocks.length,
    total_trades: trades.length,
    hit_rate_pct: trades.length ? r2((wins / trades.length) * 100) : 0,
    avg_1w_pct: avg(all1w),
    avg_1m_pct: avg(all1m),
    avg_3m_pct: avg(all3m),
    avg_1y_pct: avg(all1y),
    strategy_return_pct: sCum,
    benchmark_return_pct: bCum,
    alpha_pct: r2(sCum - bCum),
    max_drawdown_pct: r2(Math.abs(maxDd)),
    sharpe_est: sharpe,
    t_stat_est: tStat,
    calibration,
    equity_curve: curve,
    trades: trades.reverse().slice(0, 40),
  };
}

// Grounded AI Research Analyst (deterministic local facts + optional direct OpenAI / Gemini phrasing)
export async function answerOnDevice(
  question: string,
  snap: StandaloneSnapshot,
  settings: LocalSettings
): Promise<{ answer: string; citations: string[]; mode: string }> {
  const qLow = question.toLowerCase();
  const matched = MASTER_CONSTITUENTS.filter((c) => {
    const nm = c.name.toLowerCase().replace(" ltd.", "").trim();
    const first = nm.split(" ")[0];
    return qLow.includes(c.symbol.toLowerCase()) || (first.length > 4 && qLow.includes(first));
  }).slice(0, 2);

  let grounded = "";
  const citations: string[] = [];

  if (qLow.includes("compare") && matched.length >= 2) {
    const a = snap.stocks[matched[0].symbol];
    const b = snap.stocks[matched[1].symbol];
    grounded =
      `Long-Term Comparison: ${a.stock.symbol} vs ${b.stock.symbol}\n\n` +
      `• ${a.stock.name}: ₹${a.stock.last_price} | LT ${a.long_term.ai_score}/100 (${a.long_term.classification}) | Model: ${a.fundamentals.valuation_model} | FV ₹${a.long_term.fair_value_mid} (${a.long_term.upside_pct}%)\n` +
      `• ${b.stock.name}: ₹${b.stock.last_price} | LT ${b.long_term.ai_score}/100 (${b.long_term.classification}) | Model: ${b.fundamentals.valuation_model} | FV ₹${b.long_term.fair_value_mid} (${b.long_term.upside_pct}%)\n\n` +
      `Takeaway: ${a.long_term.ai_score >= b.long_term.ai_score ? a.stock.symbol : b.stock.symbol} ranks higher on current weighted multi-factor metrics.`;
    citations.push(`${a.stock.symbol} (${a.fundamentals.source})`, `${b.stock.symbol} (${b.fundamentals.source})`);
  } else if (qLow.includes("short-term") || qLow.includes("short term") || qLow.includes("best") || qLow.includes("today")) {
    const top5 = snap.shortTermRanked.slice(0, 5);
    grounded =
      "Top 5 Short-Term Opportunities:\n\n" +
      top5.map((r, i) => `${i + 1}. ${r.symbol} — ₹${r.current_price} | ${r.ai_score}/100 (${r.classification}, Conf: ${r.confidence_level})\n   Entry ₹${r.entry_low}–₹${r.entry_high} | T1 ₹${r.target_1} | SL ₹${r.stop_loss} | R:R ${r.risk_reward_ratio}x`).join("\n");
    top5.forEach((r) => citations.push(`${r.symbol} (${r.data_status})`));
  } else if (qLow.includes("200") && (qLow.includes("dma") || qLow.includes("breakout"))) {
    const near = Object.values(snap.stocks)
      .map((s) => {
        const s200 = s.technicals.indicators.sma_200;
        if (!s200) return null;
        const d = r2(((s.stock.last_price - s200) / s200) * 100);
        return Math.abs(d) <= 4 ? { sym: s.stock.symbol, px: s.stock.last_price, s200, d } : null;
      })
      .filter(Boolean) as Array<{ sym: string; px: number; s200: number; d: number }>;
    grounded = near.length
      ? "Stocks Near 200-DMA (±4%):\n\n" + near.slice(0, 8).map((x) => `• ${x.sym}: ₹${x.px} vs 200-DMA ₹${x.s200} (${x.d >= 0 ? "+" : ""}${x.d}%)`).join("\n")
      : "Sync real Yahoo Finance bars first (or no constituents within ±4% of 200-DMA).";
    citations.push(`TA Engine (${snap.overallStatus})`);
  } else if (qLow.includes("golden cross") || qLow.includes("divergence")) {
    const hits = Object.values(snap.stocks).filter(
      (s) => s.technicals.cross_signal === "GOLDEN_CROSS" || s.technicals.divergence === "BULLISH_DIVERGENCE"
    );
    grounded = hits.length
      ? "Active Reversal / Cross Signals:\n\n" + hits.map((s) => `• ${s.stock.symbol}: Cross=${s.technicals.cross_signal} | Div=${s.technicals.divergence} | RSI=${s.technicals.rsi_14}`).join("\n")
      : "No recent Golden Cross or bullish RSI divergence detected right now.";
    citations.push(`TA Engine (${snap.realSyncedCount}/50 real)`);
  } else if (qLow.includes("earnings") || qLow.includes("profit growth")) {
    const top = Object.values(snap.stocks)
      .sort((a, b) => (b.fundamentals.metrics.net_profit_growth_pct || 0) - (a.fundamentals.metrics.net_profit_growth_pct || 0))
      .slice(0, 5);
    grounded =
      "Strongest Profit Growth Constituents:\n\n" +
      top.map((s, i) => `${i + 1}. ${s.stock.symbol}: PAT +${s.fundamentals.metrics.net_profit_growth_pct}% | Rev +${s.fundamentals.metrics.revenue_growth_pct}% | ${s.fundamentals.source}`).join("\n");
    citations.push("Fundamental Engine");
  } else if (matched.length >= 1) {
    const s = snap.stocks[matched[0].symbol];
    grounded =
      `${s.stock.name} (${s.stock.symbol}) — ₹${s.stock.last_price} (${s.stock.day_change_pct >= 0 ? "+" : ""}${s.stock.day_change_pct}%)\n\n` +
      `• Short-Term: ${s.short_term.classification} (${s.short_term.ai_score}/100) | T1 ₹${s.short_term.target_1} | SL ₹${s.short_term.stop_loss}\n` +
      `• Long-Term: ${s.long_term.classification} (${s.long_term.ai_score}/100) | ${s.fundamentals.valuation_model} FV ₹${s.long_term.fair_value_low}–₹${s.long_term.fair_value_high}\n` +
      `• TA Regime: ${s.technicals.trend_regime} (ADX ${s.technicals.adx_14 ?? "—"}, Cross: ${s.technicals.cross_signal}, Div: ${s.technicals.divergence})\n` +
      `• Risks: ${s.short_term.key_risks.slice(0, 2).join("; ") || "Broad market risk"}`;
    citations.push(`${s.stock.symbol} (${s.stock.data_status})`, s.fundamentals.source);
  } else {
    const top = snap.longTermRanked.slice(0, 3);
    grounded =
      "Top 3 Long-Term Research Leaders:\n\n" +
      top.map((r) => `• ${r.symbol} (${r.ai_score}/100, ${r.classification}) — ₹${r.current_price} | FV ₹${r.fair_value_mid}`).join("\n") +
      "\n\nTry: \"Golden Cross or divergence signals\", \"Compare Reliance and Bharti Airtel\", or \"Top 5 short-term opportunities\".";
    citations.push(`Standalone Engine v3 (${snap.overallStatus})`);
  }

  if (settings.llmApiKey.trim() && settings.llmProvider !== "none") {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 14000);
      const sys = "You are ArthaAI, a disciplined Indian equity research analyst. ONLY cite numbers present in GROUNDED DATA. Never guarantee returns.";
      if (settings.llmProvider === "openai") {
        const r = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          signal: ctrl.signal,
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.llmApiKey.trim()}` },
          body: JSON.stringify({ model: settings.llmModel || "gpt-4o-mini", messages: [{ role: "system", content: sys }, { role: "user", content: `GROUNDED DATA:\n${grounded}\n\nQUESTION: ${question}` }], temperature: 0.2, max_tokens: 450 }),
        });
        clearTimeout(timer);
        if (r.ok) {
          const txt = (await r.json()).choices?.[0]?.message?.content;
          if (txt) return { answer: txt, citations, mode: "openai_direct" };
        }
      } else if (settings.llmProvider === "gemini") {
        const m = settings.llmModel || "gemini-2.0-flash";
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${encodeURIComponent(settings.llmApiKey.trim())}`, {
          method: "POST",
          signal: ctrl.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ system_instruction: { parts: [{ text: sys }] }, contents: [{ parts: [{ text: `GROUNDED DATA:\n${grounded}\n\nQUESTION: ${question}` }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 500 } }),
        });
        clearTimeout(timer);
        if (r.ok) {
          const txt = (await r.json()).candidates?.[0]?.content?.parts?.[0]?.text;
          if (txt) return { answer: txt, citations, mode: "gemini_direct" };
        }
      }
    } catch {}
  }

  return { answer: grounded, citations, mode: "standalone_v3_grounded" };
}

// ---------------- UNIVERSAL NSE / BSE STOCK SEARCH (Any Indian Listed Equity) ----------------
export interface SearchHit {
  symbol: string;       // e.g. "MCLEODRUSS" or "MCLEODRUSS.BO"
  yahooTicker: string;  // e.g. "MCLEODRUSS.NS"
  name: string;
  exchange: string;     // "NSE" | "BSE"
  inUniverse: boolean;
}

export async function searchAnyIndianStock(query: string): Promise<SearchHit[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5500);
  try {
    const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0`;
    const r = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!r.ok) return [];
    const j = await r.json();
    const seen = new Set<string>();
    const hits: SearchHit[] = [];
    for (const item of j.quotes || []) {
      const tk: string = item.symbol || "";
      if (!tk.endsWith(".NS") && !tk.endsWith(".BO")) continue;
      if (item.quoteType && item.quoteType !== "EQUITY" && item.quoteType !== "ETF") continue;
      const base = tk.replace(/\.(NS|BO)$/i, "").toUpperCase();
      // Prefer .NS when both NSE and BSE exist for the same company
      if (seen.has(base) && tk.endsWith(".BO")) continue;
      seen.add(base);
      const inUniv = MASTER_CONSTITUENTS.some((c) => c.symbol === base);
      hits.push({
        symbol: base,
        yahooTicker: tk,
        name: item.longname || item.shortname || base,
        exchange: tk.endsWith(".NS") ? "NSE" : "BSE",
        inUniverse: inUniv,
      });
    }
    return hits.slice(0, 8);
  } catch {
    return [];
  } finally {
    clearTimeout(t);
  }
}

export async function analyzeCustomStock(
  hit: SearchHit,
  benchBars: OHLCVBar[],
  settings: LocalSettings,
  existingFund?: CachedFundamentalOverride
): Promise<StockAnalysis | null> {
  const chart = await fetchYahooChartWithEvents(hit.yahooTicker, settings.historyRange || "5y", 9000);
  if (!chart) return null;

  const { bars, events } = chart;
  const lastPrice = r2(bars[bars.length - 1].close);
  const prevClose = r2(bars.length >= 2 ? bars[bars.length - 2].close : lastPrice);
  const dayChg = r2(lastPrice - prevClose);
  const dayChgPct = prevClose > 0 ? r2((dayChg / prevClose) * 100) : 0;
  const tech = analyzeTechnicals(bars, benchBars);

  // Fetch live fundamentals if user provided FMP or Alpha Vantage key (never fabricate ratios!)
  let fundOv = existingFund;
  if (!fundOv && (settings.fmpApiKey.trim() || settings.alphaVantageApiKey.trim())) {
    fundOv = (await fetchLiveFundamentalOverride(hit.symbol, settings)) || undefined;
  }

  const yahooDivY = events.dividends_ttm_total > 0 && lastPrice > 0 ? r2((events.dividends_ttm_total / lastPrice) * 100) : 0;
  const hasFundData = Boolean(fundOv);

  const syntheticFund: FundamentalResult = hasFundData && fundOv
    ? analyzeFundamentals(
        {
          symbol: hit.symbol,
          name: hit.name,
          sector: "Diversified",
          industry: "Equity",
          isin: "",
          bse_code: "",
          in_nifty50: false,
          in_sensex: false,
          nifty_weight: 0,
          sensex_weight: null,
          ref_price: lastPrice,
          prev_close: prevClose,
          day_change: dayChg,
          day_change_pct: dayChgPct,
          ref_date: bars[bars.length - 1].time,
          market_cap_cr: 0,
          pe: fundOv.pe || 20,
          pb: fundOv.pb || 2,
          roe: fundOv.roe || 12,
          roce: fundOv.roce || 12,
          rev_g: fundOv.rev_g || 0,
          pat_g: fundOv.pat_g || 0,
          de: fundOv.de || 0.5,
          op_m: fundOv.op_m || 12,
          net_m: fundOv.net_m || 6,
          div_y: fundOv.div_y ?? yahooDivY,
          pledge: 0,
        },
        lastPrice,
        fundOv,
        events
      )
    : {
        fundamental_score: 50,
        valuation_score: 50,
        profitability_score: 50,
        growth_score: 50,
        health_score: 50,
        valuation_model: "Unavailable (Add FMP/AV Key)",
        fair_value_low: r2(lastPrice * 0.9),
        fair_value_mid: lastPrice,
        fair_value_high: r2(lastPrice * 1.1),
        valuation_methodology: "Non-index stock: fundamental ratios are not fabricated. Add an FMP or Alpha Vantage key in API Keys to load live ratios.",
        reporting_period: "Not loaded",
        source: yahooDivY > 0 ? "YAHOO_DIV_ONLY" : "UNAVAILABLE",
        has_fundamentals: false,
        is_price_scaled: false,
        positive_factors: yahooDivY > 0 ? [`TTM Dividend Yield ${yahooDivY}% (Yahoo)`] : [],
        negative_factors: ["Outside NIFTY 50/SENSEX baseline; add FMP/AV key for fundamentals."],
        metrics: {
          pe_ratio: null,
          pb_ratio: null,
          ev_ebitda: null,
          roe_pct: null,
          roce_pct: null,
          revenue_growth_pct: null,
          net_profit_growth_pct: null,
          debt_to_equity: null,
          dividend_yield_pct: yahooDivY,
        },
      };

  const atr = tech.atr_14 || lastPrice * 0.025;
  const sup = tech.support_levels[0] || lastPrice * 0.93;
  const res = tech.resistance_levels[0] || lastPrice * 1.07;
  const stopLoss = r2(Math.max(Math.min(sup * 0.985, lastPrice - 1.6 * atr), lastPrice * 0.85));
  const target1 = r2(Math.max(res, lastPrice + 2.0 * atr));
  const target2 = r2(Math.max(target1 + 1.5 * atr, lastPrice + 3.4 * atr));
  const rr = r2(Math.max(0.1, (target1 - lastPrice) / Math.max(lastPrice - stopLoss, lastPrice * 0.02)));
  const isSideways = tech.trend_regime === "SIDEWAYS_CHOP";
  const stScore = hasFundData ? r2(0.55 * tech.technical_score + 0.25 * syntheticFund.fundamental_score + 0.2 * tech.relative_strength_score) : tech.technical_score;
  const stCls = bars.length < 35 ? "Insufficient Data" : stScore >= 66 && !isSideways ? "Buy Candidate" : stScore >= 50 ? "Watchlist" : stScore >= 40 ? "Hold / Neutral" : "Avoid";

  const makeRec = (hz: "SHORT_TERM" | "LONG_TERM"): HorizonRec => ({
    horizon_category: hz,
    horizon_detail: hz === "SHORT_TERM" ? "1–4 weeks" : "6–12 months",
    rank: 0,
    ai_score: hz === "SHORT_TERM" ? stScore : hasFundData ? r2(0.45 * tech.technical_score + 0.55 * syntheticFund.fundamental_score) : tech.technical_score,
    technical_score: tech.technical_score,
    fundamental_score: syntheticFund.fundamental_score,
    sentiment_score: 52,
    relative_strength_score: tech.relative_strength_score,
    volatility_penalty: 0,
    confidence_level: hasFundData ? "Medium" : "Low",
    conviction_score: hasFundData ? 62 : 45,
    classification: hz === "LONG_TERM" && !hasFundData ? "Insufficient Data" : stCls,
    current_price: lastPrice,
    day_change_pct: dayChgPct,
    entry_low: r2(Math.max(lastPrice - 0.65 * atr, sup * 1.005)),
    entry_high: r2(lastPrice + 0.25 * atr),
    target_1: hz === "SHORT_TERM" ? target1 : syntheticFund.fair_value_mid,
    target_2: hz === "SHORT_TERM" ? target2 : syntheticFund.fair_value_high,
    stop_loss: hz === "SHORT_TERM" ? stopLoss : r2(lastPrice * 0.8),
    fair_value_low: syntheticFund.fair_value_low,
    fair_value_mid: syntheticFund.fair_value_mid,
    fair_value_high: syntheticFund.fair_value_high,
    upside_pct: r2(((target1 - lastPrice) / Math.max(lastPrice, 1)) * 100),
    downside_pct: r2(((lastPrice - stopLoss) / Math.max(lastPrice, 1)) * 100),
    risk_reward_ratio: rr,
    risk_level: tech.annualized_volatility >= 0.34 ? "High" : "Moderate",
    technical_justification: (tech.technical_score >= 50 ? tech.positive_factors : tech.negative_factors).slice(0, 3).join("; ") || tech.trend_regime,
    fundamental_context: syntheticFund.valuation_model,
    target_methodology: `ATR(14) ₹${atr} & S/R pivot levels (${hit.exchange} custom lookup).`,
    key_drivers: tech.positive_factors.slice(0, 3),
    key_risks: [...tech.negative_factors.slice(0, 2), ...(!hasFundData ? ["Small/mid-cap outside index: liquidity & missing fundamentals risk."] : [])],
    data_status: "EOD_LIVE",
    symbol: hit.symbol,
    company_name: hit.name,
    sector: `${hit.exchange} Listed`,
  });

  const stRec = makeRec("SHORT_TERM");
  const ltRec = makeRec("LONG_TERM");

  return {
    stock: {
      symbol: hit.symbol,
      name: hit.name,
      sector: `${hit.exchange} Listed (Custom)`,
      industry: "On-Demand Lookup",
      in_nifty50: false,
      in_sensex: false,
      last_price: lastPrice,
      prev_close: prevClose,
      day_change: dayChg,
      day_change_pct: dayChgPct,
      data_status: "EOD_LIVE",
      data_source: `yahoo_finance (${hit.yahooTicker})`,
      quote_timestamp: bars[bars.length - 1].time,
    },
    bars,
    events,
    technicals: tech,
    fundamentals: syntheticFund,
    sentiment_score: 52,
    news: [],
    short_term: stRec,
    long_term: ltRec,
    report: {
      executive_summary: `${hit.name} (${hit.yahooTicker}) trades at ₹${lastPrice.toLocaleString("en-IN")} (${dayChgPct >= 0 ? "+" : ""}${dayChgPct}%, real Yahoo Finance EOD data, ${bars.length} bars). Technical score: ${tech.technical_score}/100 (${tech.trend_regime}). ${hasFundData ? `Fundamental: ${syntheticFund.fundamental_score}/100 (${syntheticFund.source}).` : "Fundamentals unavailable without FMP/Alpha Vantage key (shown as Insufficient Data for Long-Term)."}`,
      investment_thesis: `Custom ${hit.exchange} stock analyzed on-demand. ADX ${tech.adx_14 ?? "—"}, RSI ${tech.rsi_14 ?? "—"}, Cross: ${tech.cross_signal}, Structure: ${tech.structure}.`,
      bullish_scenario: `Technical upside toward ₹${target2}: ${tech.positive_factors.slice(0, 3).join("; ") || "Breakout above resistance."}`,
      bearish_scenario: `Downside risk below ₹${stopLoss}: ${tech.negative_factors.slice(0, 3).join("; ") || "Low liquidity or broad sell-off."}`,
      risk_factors: [...stRec.key_risks, "Mid/small-cap stocks can have wider spreads and sharper drawdowns than NIFTY 50 constituents."],
      invalidation_triggers: [`Daily close below stop-loss ₹${stopLoss}`, "Earnings/governance surprises"],
      citations: [
        { source: `Yahoo Finance (${hit.yahooTicker})`, detail: `${bars.length} real daily bars` },
        { source: `Fundamentals`, detail: syntheticFund.source },
      ],
    },
  };
}

// ---------------- APPLES-TO-APPLES MULTI-CAP PICKS MERGER (Up to 500 Stocks + Pinned Custom) ----------------
export interface UnifiedPickRow {
  symbol: string;
  company_name: string;
  sector: string;
  cap_bucket: "NIFTY50" | "NEXT50" | "MIDCAP150" | "SMALLCAP250" | "CUSTOM";
  has_fundamentals: boolean;
  is_custom: boolean;
  current_price: number;
  day_change_pct: number;
  ai_score: number;
  technical_score: number;
  fundamental_score: number | null;
  sentiment_score: number;
  relative_strength_score: number;
  volatility_penalty: number;
  weekly_trend: "BULLISH" | "BEARISH" | "NEUTRAL";
  adtv_cr_20: number;
  liquidity_tier: "HIGH" | "MODERATE" | "LOW";
  classification: string;
  confidence_level: string;
  target_1: number;
  fair_value_mid: number | null;
  upside_pct: number;
  risk_reward_ratio: number;
  stop_loss: number;
}

export function buildMergedPicks(
  snap: StandaloneSnapshot,
  extCache: Record<string, import("./macroAndUniverse").ExtStockSummary>,
  customStocks: Record<string, StockAnalysis>,
  pinnedSymbols: Set<string>,
  universe: import("./localStore").ScanUniverse,
  horizon: "SHORT_TERM" | "LONG_TERM",
  faVerifiedOnly: boolean,
  icAdjMap?: Record<string, { ic_adj_score: number; technical_score: number }>
): UnifiedPickRow[] {
  const rows: UnifiedPickRow[] = [];
  const fairStMode = universe !== "NIFTY50" && horizon === "SHORT_TERM";
  const includeCore50 = universe === "NIFTY50" || universe === "NIFTY100" || universe === "NIFTY500";

  // Helper for apples-to-apples momentum/TA score when comparing NIFTY 50 vs Mid/Small caps without FA
  const computeFairSt = (ta: number, rs: number, sent: number, annVol: number, liqTier: string) => {
    const raw = 0.72 * ta + 0.22 * rs + 0.06 * sent;
    const vPen = annVol > 0.35 ? Math.min(10, (annVol - 0.35) * 35) : 0;
    const lPen = liqTier === "LOW" ? 5 : 0;
    return { score: r2(Math.max(0, Math.min(100, raw - vPen - lPen))), vPen: r2(vPen + lPen) };
  };

  const clsFromScore = (sc: number, ta: number, rr: number, isSideways: boolean, hasFa: boolean) => {
    if (horizon === "LONG_TERM" && !hasFa) return sc >= 66 ? "TA Watch (No FA)" : sc >= 50 ? "Watchlist" : "Avoid";
    if (sc >= 68 && ta >= 62 && rr >= 1.4 && !isSideways) return "Strong Buy Candidate";
    if (sc >= 59 && ta >= 54) return "Buy Candidate";
    if (sc >= 50) return "Watchlist";
    if (sc >= 41) return "Hold / Neutral";
    return "Avoid";
  };

  // 1. Core 50 stocks
  if (includeCore50) {
    for (const st of Object.values(snap.stocks)) {
      const rec = horizon === "SHORT_TERM" ? st.short_term : st.long_term;
      const fair = fairStMode
        ? computeFairSt(st.technicals.technical_score, st.technicals.relative_strength_score, st.sentiment_score, st.technicals.annualized_volatility, st.technicals.liquidity_tier)
        : null;
      const icScore = icAdjMap?.[st.stock.symbol]?.ic_adj_score;
      const finalScore = fair ? (icScore != null ? r2(0.55 * fair.score + 0.45 * icScore) : fair.score) : rec.ai_score;
      rows.push({
        symbol: st.stock.symbol,
        company_name: st.stock.name,
        sector: st.stock.sector,
        cap_bucket: "NIFTY50",
        has_fundamentals: st.fundamentals.has_fundamentals,
        is_custom: false,
        current_price: st.stock.last_price,
        day_change_pct: st.stock.day_change_pct,
        ai_score: finalScore,
        technical_score: st.technicals.technical_score,
        fundamental_score: st.fundamentals.fundamental_score,
        sentiment_score: st.sentiment_score,
        relative_strength_score: st.technicals.relative_strength_score,
        volatility_penalty: fair ? fair.vPen : rec.volatility_penalty,
        weekly_trend: st.technicals.weekly_trend,
        adtv_cr_20: st.technicals.adtv_cr_20,
        liquidity_tier: st.technicals.liquidity_tier,
        classification: fair
          ? clsFromScore(finalScore, st.technicals.technical_score, rec.risk_reward_ratio, st.technicals.trend_regime === "SIDEWAYS_CHOP", true)
          : rec.classification,
        confidence_level: rec.confidence_level,
        target_1: rec.target_1,
        fair_value_mid: rec.fair_value_mid,
        upside_pct: rec.upside_pct,
        risk_reward_ratio: rec.risk_reward_ratio,
        stop_loss: rec.stop_loss,
      });
    }
  }

  // 2. Extended universe (NEXT50 / MIDCAP150 / SMALLCAP250 / NIFTY500)
  const allowExtBucket = (bk: string) => {
    if (universe === "NIFTY50") return false;
    if (universe === "NIFTY100") return bk === "NEXT50";
    if (universe === "MIDCAP150") return bk === "MIDCAP150";
    if (universe === "SMALLCAP250") return bk === "SMALLCAP250";
    return true;
  };
  for (const ex of Object.values(extCache)) {
    if (!allowExtBucket(ex.cap_bucket)) continue;
    if (snap.stocks[ex.symbol]) continue;
    if (horizon === "LONG_TERM" && faVerifiedOnly) continue;
    const { score, vPen } = computeFairSt(ex.technical_score, ex.relative_strength_score, 50, ex.annualized_volatility, ex.liquidity_tier);
    const icScore = icAdjMap?.[ex.symbol]?.ic_adj_score;
    const finalScore = icScore != null ? r2(0.55 * score + 0.45 * icScore) : score;
    rows.push({
      symbol: ex.symbol,
      company_name: ex.name,
      sector: ex.sector,
      cap_bucket: ex.cap_bucket,
      has_fundamentals: false,
      is_custom: true,
      current_price: ex.last_price,
      day_change_pct: ex.day_change_pct,
      ai_score: finalScore,
      technical_score: ex.technical_score,
      fundamental_score: null,
      sentiment_score: 50,
      relative_strength_score: ex.relative_strength_score,
      volatility_penalty: vPen,
      weekly_trend: ex.weekly_trend,
      adtv_cr_20: ex.adtv_cr_20,
      liquidity_tier: ex.liquidity_tier,
      classification: clsFromScore(finalScore, ex.technical_score, ex.risk_reward_ratio, ex.trend_regime === "SIDEWAYS_CHOP", false),
      confidence_level: ex.liquidity_tier === "LOW" ? "Low" : "Medium",
      target_1: ex.target_1,
      fair_value_mid: null,
      upside_pct: ex.upside_pct,
      risk_reward_ratio: ex.risk_reward_ratio,
      stop_loss: ex.stop_loss,
    });
  }

  // 3. Pinned Custom Stocks (e.g. MCLEODRUSS)
  for (const sym of pinnedSymbols) {
    const cs = customStocks[sym];
    if (!cs || snap.stocks[sym] || extCache[sym]) continue;
    if (horizon === "LONG_TERM" && faVerifiedOnly && !cs.fundamentals.has_fundamentals) continue;
    const { score, vPen } = computeFairSt(cs.technicals.technical_score, cs.technicals.relative_strength_score, 50, cs.technicals.annualized_volatility, cs.technicals.liquidity_tier);
    rows.push({
      symbol: cs.stock.symbol,
      company_name: cs.stock.name,
      sector: cs.stock.sector,
      cap_bucket: "CUSTOM",
      has_fundamentals: cs.fundamentals.has_fundamentals,
      is_custom: true,
      current_price: cs.stock.last_price,
      day_change_pct: cs.stock.day_change_pct,
      ai_score: cs.fundamentals.has_fundamentals && horizon === "LONG_TERM" ? cs.long_term.ai_score : score,
      technical_score: cs.technicals.technical_score,
      fundamental_score: cs.fundamentals.has_fundamentals ? cs.fundamentals.fundamental_score : null,
      sentiment_score: 50,
      relative_strength_score: cs.technicals.relative_strength_score,
      volatility_penalty: vPen,
      weekly_trend: cs.technicals.weekly_trend,
      adtv_cr_20: cs.technicals.adtv_cr_20,
      liquidity_tier: cs.technicals.liquidity_tier,
      classification: cs.short_term.classification,
      confidence_level: cs.short_term.confidence_level,
      target_1: cs.short_term.target_1,
      fair_value_mid: cs.fundamentals.has_fundamentals ? cs.long_term.fair_value_mid : null,
      upside_pct: cs.short_term.upside_pct,
      risk_reward_ratio: cs.short_term.risk_reward_ratio,
      stop_loss: cs.short_term.stop_loss,
    });
  }

  return rows.sort((a, b) => b.ai_score - a.ai_score);
}

