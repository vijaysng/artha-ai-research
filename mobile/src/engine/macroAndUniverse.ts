// v3.1.0 Quantitative Extensions:
// 1. Live zero-key Macro Regime Feed (^INDIAVIX, USD/INR, Brent Crude, US 10Y).
// 2. Polite batched NIFTY 500 extended universe scanner (range=1y, lean summary cache).
// 3. Static nightly GitHub Actions snapshot loader (zero-server, ₹0/mo Option 2).
// 4. Zero-hindsight Forward Paper-Trade Logger & Grader.
import { CapBucket, EXTENDED_CONSTITUENTS, ExtendedConstituent } from "../data/nifty500Seed";
import {
  ForwardPickEntry,
  saveExtScanCache,
  ScanUniverse,
} from "./localStore";
import { analyzeTechnicals, OHLCVBar } from "./technicalEngine";

const r2 = (v: number) => Math.round(v * 100) / 100;

export interface MacroRegime {
  regime: "RISK_ON" | "NEUTRAL" | "RISK_OFF" | "UNAVAILABLE";
  india_vix: number | null;
  usd_inr: number | null;
  brent_usd: number | null;
  us_10y_pct: number | null;
  risk_notes: string[];
  as_of: string;
}

export interface ExtStockSummary {
  symbol: string;
  name: string;
  sector: string;
  cap_bucket: CapBucket;
  last_price: number;
  prev_close: number;
  day_change_pct: number;
  quote_timestamp: string;
  bars_count: number;
  technical_score: number;
  relative_strength_score: number;
  weekly_trend: "BULLISH" | "BEARISH" | "NEUTRAL";
  trend_regime: string;
  adtv_cr_20: number;
  liquidity_tier: "HIGH" | "MODERATE" | "LOW";
  annualized_volatility: number;
  atr_14: number;
  rsi_14: number | null;
  adx_14: number | null;
  cross_signal: string;
  divergence: string;
  structure: string;
  support_1: number;
  resistance_1: number;
  positive_factors: string[];
  negative_factors: string[];
  entry_low: number;
  entry_high: number;
  target_1: number;
  target_2: number;
  stop_loss: number;
  upside_pct: number;
  downside_pct: number;
  risk_reward_ratio: number;
  lt_structural_score?: number;
  short_term_score?: number;
  long_term_score?: number;
  st_ic_score?: number;
  lt_ic_score?: number;
  catalyst_delta?: number;
  catalyst_conflict?: boolean;
  dist_200dma_pct?: number;
  rel_vol_20d?: number;
  max_drawdown_1y?: number;
  hold_days_min?: number;
  hold_days_max?: number;
  hold_time_stop_days?: number;
  hold_label?: string;
  hold_rationale?: string;
  lt_hold_label?: string;
  lt_hold_rationale?: string;
  fetched_at: string;
}

export interface PipelineSnapshotPayload {
  generated_at: string;
  universe_size: number;
  macro?: MacroRegime;
  ic_calibration?: Array<{
    factor: string;
    bucket?: string;
    ic_21d: number;
    ic_63d: number;
    t_stat_21d: number;
    t_stat_63d?: number;
    stat_significant?: boolean;
    weight_suggested: number;
    weight_lt_suggested?: number;
  }>;
  extended_picks?: ExtStockSummary[];
  core_scores?: Record<
    string,
    {
      ic_adj_score: number;
      st_ic_score?: number;
      lt_ic_score?: number;
      short_term_score?: number;
      long_term_score?: number;
      technical_score: number;
      lt_structural_score?: number;
      catalyst_delta?: number;
    }
  >;
  fundamental_enrichments?: Record<string, any>;
  forward_summary?: { total: number; avg_excess_pct: number; hit_rate_pct: number };
}

async function fetchYahooLast(sym: string, timeoutMs = 6000): Promise<number | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5d&interval=1d`, {
      signal: ctrl.signal,
      headers: { Accept: "application/json" },
    });
    if (!r.ok) return null;
    const j = await r.json();
    const px = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
    return typeof px === "number" && Number.isFinite(px) ? r2(px) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export async function fetchMacroRegime(): Promise<MacroRegime> {
  const [vix, fx, brent, us10y] = await Promise.all([
    fetchYahooLast("^INDIAVIX"),
    fetchYahooLast("INR=X"),
    fetchYahooLast("BZ=F"),
    fetchYahooLast("^TNX"),
  ]);

  if (vix == null && fx == null && brent == null && us10y == null) {
    return {
      regime: "UNAVAILABLE",
      india_vix: null,
      usd_inr: null,
      brent_usd: null,
      us_10y_pct: null,
      risk_notes: ["Macro indicators unavailable offline."],
      as_of: new Date().toISOString().slice(0, 10),
    };
  }

  let stress = 0;
  const notes: string[] = [];
  if (vix != null) {
    if (vix >= 22) {
      stress += 2;
      notes.push(`Elevated India VIX (${vix}) — tighten stop-losses.`);
    } else if (vix >= 16) {
      stress += 1;
      notes.push(`Moderate volatility (VIX ${vix}).`);
    } else {
      notes.push(`Calm volatility regime (VIX ${vix}).`);
    }
  }
  if (brent != null && brent >= 90) {
    stress += 1;
    notes.push(`High Brent Crude ($${brent}/bbl) — margin/inflation headwind for India.`);
  }
  if (us10y != null && us10y >= 4.75) {
    stress += 1;
    notes.push(`High US 10Y yield (${us10y}%) — FII flow pressure risk.`);
  }
  if (fx != null && fx >= 90) {
    notes.push(`USD/INR at ₹${fx} — monitor importer vs IT/pharma tailwinds.`);
  }

  const regime: MacroRegime["regime"] = stress >= 3 ? "RISK_OFF" : stress === 2 ? "NEUTRAL" : "RISK_ON";
  return {
    regime,
    india_vix: vix,
    usd_inr: fx,
    brent_usd: brent,
    us_10y_pct: us10y,
    risk_notes: notes,
    as_of: new Date().toISOString().slice(0, 10),
  };
}

export function getTargetExtendedList(universe: ScanUniverse): ExtendedConstituent[] {
  if (universe === "NIFTY50") return [];
  if (universe === "NIFTY100") return EXTENDED_CONSTITUENTS.filter((c) => c.cap_bucket === "NEXT50");
  if (universe === "MIDCAP150") return EXTENDED_CONSTITUENTS.filter((c) => c.cap_bucket === "MIDCAP150");
  if (universe === "SMALLCAP250") return EXTENDED_CONSTITUENTS.filter((c) => c.cap_bucket === "SMALLCAP250");
  return EXTENDED_CONSTITUENTS; // NIFTY500 (~446 EQ extended + 50 core = 496 total)
}

async function fetchYahoo1yBars(symbol: string, timeoutMs = 6500): Promise<OHLCVBar[] | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}.NS?range=1y&interval=1d`,
      { signal: ctrl.signal, headers: { Accept: "application/json" } }
    );
    if (!r.ok) return null;
    const j = await r.json();
    const res = j?.chart?.result?.[0];
    if (!res?.timestamp || !res?.indicators?.quote?.[0]) return null;
    const ts: number[] = res.timestamp;
    const q = res.indicators.quote[0];
    const bars: OHLCVBar[] = [];
    for (let i = 0; i < ts.length; i++) {
      const c = q.close?.[i];
      if (c == null || Number.isNaN(c) || c <= 0) continue;
      const o = Number(q.open?.[i] ?? c);
      const h = Number(q.high?.[i] ?? c);
      const l = Number(q.low?.[i] ?? c);
      bars.push({
        time: new Date(ts[i] * 1000).toISOString().slice(0, 10),
        open: r2(o),
        high: r2(Math.max(o, h, c)),
        low: r2(Math.min(o, l, c)),
        close: r2(c),
        volume: Math.round(Number(q.volume?.[i] ?? 0)),
      });
    }
    return bars.length >= 40 ? bars : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export async function scanExtendedUniverse(
  universe: ScanUniverse,
  benchBars: OHLCVBar[],
  existingCache: Record<string, ExtStockSummary>,
  onProgress?: (msg: string) => void
): Promise<{ updated: Record<string, ExtStockSummary>; scanned: number }> {
  const targets = getTargetExtendedList(universe);
  if (!targets.length) return { updated: existingCache, scanned: 0 };

  const next: Record<string, ExtStockSummary> = { ...existingCache };
  let hits = 0;
  const batchSize = 12;

  for (let i = 0; i < targets.length; i += batchSize) {
    const batch = targets.slice(i, i + batchSize);
    onProgress?.(`Scanning ${universe}: ${Math.min(i + batchSize, targets.length)} / ${targets.length}...`);
    await Promise.all(
      batch.map(async (c) => {
        const bars = await fetchYahoo1yBars(c.symbol);
        if (!bars) return;
        const last = bars[bars.length - 1];
        const prev = bars[bars.length - 2] || last;
        const chgPct = prev.close > 0 ? r2(((last.close - prev.close) / prev.close) * 100) : 0;
        const ta = analyzeTechnicals(bars, benchBars);
        const atr = ta.atr_14 || last.close * 0.022;
        const sup = ta.support_levels[0] || last.close * 0.94;
        const res = ta.resistance_levels[0] || last.close * 1.07;
        const low10 = Math.min(...bars.slice(-10).map((b) => b.low));
        const sl = r2(Math.max(last.close * 0.90, last.close - 2.0 * atr, Math.min(last.close - 1.2 * atr, low10 * 0.992)));
        const riskUnit = Math.max(last.close - sl, last.close * 0.02);
        const isOverext = (ta.rsi_14 ?? 50) > 72;
        const entryLow = r2(isOverext ? last.close - 1.1 * atr : Math.max(last.close - 0.65 * atr, low10 * 1.002));
        const entryHigh = r2(isOverext ? last.close - 0.15 * atr : last.close + 0.25 * atr);
        const t1 = r2(Math.max(last.close + 2.5 * atr, last.close + 1.6 * riskUnit, res > last.close + 1.8 * atr ? res : 0));
        const t2 = r2(Math.max(t1 + 1.5 * atr, last.close + 4.0 * atr));
        const up = r2(((t1 - last.close) / Math.max(last.close, 1)) * 100);
        const dn = r2(((last.close - sl) / Math.max(last.close, 1)) * 100);
        const rr = r2(Math.max(0.1, (t1 - last.close) / riskUnit));
        const distAtr = Math.max(0.8, (t1 - last.close) / Math.max(atr, last.close * 0.005));
        const speed = ta.trend_regime === "UPTREND" && ta.weekly_trend === "BULLISH" ? 1.0 : ta.trend_regime === "UPTREND" ? 0.85 : 0.7;
        const estDays = (distAtr * 3.5) / speed + (isOverext ? 4.5 : 0);
        const hMin = Math.max(4, Math.min(30, Math.round(estDays * 0.65)));
        const hMax = Math.max(hMin + 4, Math.min(55, Math.round(estDays * 1.55)));
        const hStop = Math.max(10, Math.min(65, Math.round(hMax * 1.35)));
        const ltHoldLabel = ta.annualized_volatility <= 0.28 && ta.weekly_trend === "BULLISH" ? "18–36 mos (6–12 qtrs)" : "12–24 mos (4–8 qtrs)";

        next[c.symbol] = {
          symbol: c.symbol,
          name: c.name,
          sector: c.sector,
          cap_bucket: c.cap_bucket,
          last_price: last.close,
          prev_close: prev.close,
          day_change_pct: chgPct,
          quote_timestamp: last.time,
          bars_count: bars.length,
          technical_score: ta.technical_score,
          relative_strength_score: ta.relative_strength_score,
          weekly_trend: ta.weekly_trend,
          trend_regime: ta.trend_regime,
          adtv_cr_20: ta.adtv_cr_20,
          liquidity_tier: ta.liquidity_tier,
          annualized_volatility: ta.annualized_volatility,
          atr_14: atr,
          rsi_14: ta.rsi_14,
          adx_14: ta.adx_14,
          cross_signal: ta.cross_signal,
          divergence: ta.divergence,
          structure: ta.structure,
          support_1: sup,
          resistance_1: res,
          positive_factors: ta.positive_factors.slice(0, 4),
          negative_factors: ta.negative_factors.slice(0, 4),
          entry_low: Math.min(entryLow, entryHigh),
          entry_high: Math.max(entryLow, entryHigh),
          target_1: t1,
          target_2: t2,
          stop_loss: sl,
          upside_pct: up,
          downside_pct: dn,
          risk_reward_ratio: rr,
          hold_days_min: hMin,
          hold_days_max: hMax,
          hold_time_stop_days: hStop,
          hold_label: `${hMin}–${hMax} td (~${Math.max(1, Math.round(hMin / 5))}–${Math.max(1, Math.round(hMax / 5))} wks)`,
          hold_rationale: `${distAtr.toFixed(1)}×ATR to T1 • ${ta.trend_regime.replace(/_/g, " ")}${isOverext ? " + pullback buffer" : ""} • Time-stop ${hStop} td`,
          lt_hold_label: ltHoldLabel,
          lt_hold_rationale: `Requires FA verification & quarterly review (${Math.round(ta.annualized_volatility * 100)}% vol)`,
          fetched_at: new Date().toISOString(),
        };
        hits++;
      })
    );
    // Tiny polite pause to avoid throttling on mobile carriers
    await new Promise((res) => setTimeout(res, 60));
  }

  await saveExtScanCache(next);
  return { updated: next, scanned: hits };
}

export async function fetchPipelineSnapshot(url: string, timeoutMs = 9000): Promise<PipelineSnapshotPayload | null> {
  const clean = url.trim();
  if (!clean.startsWith("http")) return null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(clean, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || !j.generated_at) return null;
    return j as PipelineSnapshotPayload;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export function appendDailyForwardPicks(
  existing: ForwardPickEntry[],
  topST: Array<{ symbol: string; cap_bucket?: string; ai_score: number; classification: string; current_price: number; target_1: number; stop_loss: number }>,
  topLT: Array<{ symbol: string; cap_bucket?: string; ai_score: number; classification: string; current_price: number; target_1: number; stop_loss: number }>,
  niftyNow: number,
  dateStr: string
): ForwardPickEntry[] {
  if (!niftyNow || niftyNow <= 0) return existing;
  const alreadyToday = existing.some((e) => e.date === dateStr);
  if (alreadyToday) return existing;

  const newEntries: ForwardPickEntry[] = [];
  for (const p of topST.slice(0, 5)) {
    newEntries.push({
      id: `ST-${dateStr}-${p.symbol}`,
      date: dateStr,
      symbol: p.symbol,
      cap_bucket: p.cap_bucket || "NIFTY50",
      horizon: "SHORT_TERM",
      score: p.ai_score,
      classification: p.classification,
      entry_price: p.current_price,
      nifty_entry: niftyNow,
      target_1: p.target_1,
      stop_loss: p.stop_loss,
    });
  }
  for (const p of topLT.slice(0, 5)) {
    newEntries.push({
      id: `LT-${dateStr}-${p.symbol}`,
      date: dateStr,
      symbol: p.symbol,
      cap_bucket: p.cap_bucket || "NIFTY50",
      horizon: "LONG_TERM",
      score: p.ai_score,
      classification: p.classification,
      entry_price: p.current_price,
      nifty_entry: niftyNow,
      target_1: p.target_1,
      stop_loss: p.stop_loss,
    });
  }
  return [...newEntries, ...existing].slice(0, 300);
}
