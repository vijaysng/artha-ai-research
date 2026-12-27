// Institutional Fundamental Valuation (3 sector-specific models) + Live FMP/Alpha Vantage fetchers
// + Context-Aware News Sentiment Engine (50/50 aliases, negation/contrast NLP, 4 RSS feeds,
//   on-demand per-stock RSS, optional NewsAPI & single-batch LLM classification).
import { NewsItem, SECTOR_BENCHMARKS, SeedConstituent } from "../data/constituentsSeed";
import { CachedFundamentalOverride, CorporateEvents, LocalSettings } from "./localStore";

export interface FundamentalResult {
  fundamental_score: number;
  valuation_score: number;
  profitability_score: number;
  growth_score: number;
  health_score: number;
  valuation_model: string;
  fair_value_low: number;
  fair_value_mid: number;
  fair_value_high: number;
  valuation_methodology: string;
  reporting_period: string;
  source: string;
  has_fundamentals: boolean;
  is_price_scaled: boolean;
  positive_factors: string[];
  negative_factors: string[];
  metrics: Record<string, any>;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

const FIN_SECTORS = new Set(["Banking & Financial Services", "Insurance"]);
const CYCLICAL_SECTORS = new Set(["Metals & Mining", "Oil, Gas & Energy", "Cement & Construction Materials", "Power & Utilities"]);

export async function fetchLiveFundamentalOverride(
  symbol: string,
  settings: LocalSettings
): Promise<CachedFundamentalOverride | null> {
  const fetchJson = async (url: string, timeoutMs = 8000) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  };

  // 1. Financial Modeling Prep Stable API (primary live fundamentals when key set)
  if (settings.fmpApiKey.trim()) {
    const key = encodeURIComponent(settings.fmpApiKey.trim());
    const [ratiosArr, kmArr] = await Promise.all([
      fetchJson(`https://financialmodelingprep.com/stable/ratios-ttm?symbol=${symbol}.NS&apikey=${key}`),
      fetchJson(`https://financialmodelingprep.com/stable/key-metrics-ttm?symbol=${symbol}.NS&apikey=${key}`),
    ]);
    const rat = Array.isArray(ratiosArr) && ratiosArr[0] ? ratiosArr[0] : null;
    const km = Array.isArray(kmArr) && kmArr[0] ? kmArr[0] : null;
    if (rat || km) {
      const pct = (v: any) => (v != null && Number.isFinite(Number(v)) ? r2(Number(v) * (Math.abs(Number(v)) <= 2.5 ? 100 : 1)) : undefined);
      const num = (v: any) => (v != null && Number.isFinite(Number(v)) && Number(v) !== 0 ? r2(Number(v)) : undefined);
      return {
        pe: num(rat?.priceToEarningsRatioTTM ?? rat?.peRatioTTM),
        pb: num(rat?.priceToBookRatioTTM),
        roe: pct(km?.returnOnEquityTTM ?? rat?.returnOnEquityTTM),
        roce: pct(km?.returnOnInvestedCapitalTTM ?? km?.roicTTM),
        ev_ebitda: num(km?.evToEBITDATTM ?? rat?.enterpriseValueMultipleTTM),
        op_m: pct(rat?.operatingProfitMarginTTM),
        net_m: pct(rat?.netProfitMarginTTM),
        de: num(rat?.debtToEquityRatioTTM ?? rat?.debtEquityRatioTTM),
        div_y: pct(rat?.dividendYieldTTM),
        source: "LIVE_FMP",
        reporting_period: `TTM (FMP ${new Date().toISOString().slice(0, 10)})`,
        fetchedAt: new Date().toISOString(),
      };
    }
  }

  // 2. Alpha Vantage OVERVIEW fallback
  if (settings.alphaVantageApiKey.trim()) {
    const key = encodeURIComponent(settings.alphaVantageApiKey.trim());
    const av = await fetchJson(`https://www.alphavantage.co/query?function=OVERVIEW&symbol=${symbol}.BSE&apikey=${key}`);
    if (av && av.Symbol && !av.Note && !av.Information) {
      const pNum = (v: any) => {
        const n = Number(v);
        return Number.isFinite(n) && n !== 0 ? r2(n) : undefined;
      };
      const pPct = (v: any) => {
        const n = Number(v);
        return Number.isFinite(n) ? r2(Math.abs(n) <= 2.5 ? n * 100 : n) : undefined;
      };
      return {
        pe: pNum(av.PERatio),
        pb: pNum(av.PriceToBookRatio),
        roe: pPct(av.ReturnOnEquityTTM),
        ev_ebitda: pNum(av.EVToEBITDA),
        op_m: pPct(av.OperatingMarginTTM),
        net_m: pPct(av.ProfitMargin),
        div_y: pPct(av.DividendYield),
        rev_g: pPct(av.QuarterlyRevenueGrowthYOY),
        pat_g: pPct(av.QuarterlyEarningsGrowthYOY),
        source: "ALPHA_VANTAGE",
        reporting_period: `TTM (AV ${av.LatestQuarter || new Date().toISOString().slice(0, 10)})`,
        fetchedAt: new Date().toISOString(),
      };
    }
  }

  return null;
}

export function analyzeFundamentals(
  c: SeedConstituent,
  currentPrice: number,
  override?: CachedFundamentalOverride,
  events?: CorporateEvents
): FundamentalResult {
  const bench = SECTOR_BENCHMARKS[c.sector] || { pe: 25, pb: 4, roe: 15, op_margin: 18, de: 0.6, ev_ebitda: 15 };
  const isFin = FIN_SECTORS.has(c.sector);
  const isCyclical = CYCLICAL_SECTORS.has(c.sector);
  const isExchange = (c.industry || "").toLowerCase().includes("exchange") || (c.industry || "").toLowerCase().includes("market infra");

  // Fix frozen P/E & P/B bug: scale implied baseline EPS/BVPS by live spot price when live override is absent!
  const hasLiveOverride = Boolean(override && (override.pe || override.pb || override.roe));
  const baseEps = c.pe > 0 && c.ref_price > 0 ? c.ref_price / c.pe : null;
  const baseBvps = c.pb > 0 && c.ref_price > 0 ? c.ref_price / c.pb : null;
  const pe = override?.pe ?? (baseEps ? r2(currentPrice / baseEps) : c.pe);
  const pb = override?.pb ?? (baseBvps ? r2(currentPrice / baseBvps) : c.pb);
  const isPriceScaled = !override?.pe && Boolean(baseEps) && Math.abs(currentPrice - c.ref_price) / Math.max(c.ref_price, 1) > 0.005;

  const roe = override?.roe ?? c.roe;
  const roce = override?.roce ?? c.roce;
  const rev_g = override?.rev_g ?? c.rev_g;
  const pat_g = override?.pat_g ?? c.pat_g;
  const de = override?.de ?? c.de;
  const op_m = override?.op_m ?? c.op_m;
  const net_m = override?.net_m ?? c.net_m;
  const yahooDivY =
    events && events.dividends_ttm_total > 0 && currentPrice > 0
      ? r2((events.dividends_ttm_total / currentPrice) * 100)
      : undefined;
  const div_y = override?.div_y ?? yahooDivY ?? c.div_y;
  // NEVER invent EV/EBITDA as pe * 0.68! Only show real EV/EBITDA from FMP/Alpha Vantage.
  const evEbitda: number | null = override?.ev_ebitda ?? null;
  const peg = pat_g > 0 ? r2(pe / Math.max(pat_g, 5)) : null;

  const pos: string[] = [];
  const neg: string[] = [];

  // 1. Valuation Score (0..100) — sector-aware metric selection!
  let valScore = 52;
  if (isFin && !isExchange) {
    const isBank = (c.industry || "").toLowerCase().includes("bank");
    const Ke = isBank ? 12.0 : 12.8;
    const g = Math.min(7.5, Math.max(3.0, roe * 0.38));
    const justifiedPB = Math.max(0.7, Math.min(8.5, (roe - g) / Math.max(Ke - g, 2.0)));
    const pbRatio = pb / Math.max(justifiedPB, 0.5);
    if (pbRatio <= 0.85) {
      valScore += 26;
      pos.push(`Attractive P/B ${pb}x vs Justified P/B ${r2(justifiedPB)}x`);
    } else if (pbRatio <= 1.12) {
      valScore += 10;
      pos.push(`Fair P/B ${pb}x vs Justified ${r2(justifiedPB)}x`);
    } else if (pbRatio <= 1.45) {
      valScore -= 12;
      neg.push(`Rich P/B ${pb}x vs Justified ${r2(justifiedPB)}x`);
    } else {
      valScore -= 24;
      neg.push(`Expensive P/B ${pb}x vs Justified ${r2(justifiedPB)}x`);
    }
  } else if (isCyclical) {
    // Use real EV/EBITDA + P/B when available; otherwise P/B-only (never fake EV/EBITDA!)
    const relPb = pb / Math.max(bench.pb, 0.5);
    const blend = evEbitda != null ? 0.6 * (evEbitda / Math.max(bench.ev_ebitda, 1)) + 0.4 * relPb : relPb;
    const labelStr = evEbitda != null ? `EV/EBITDA ${evEbitda}x & P/B ${pb}x` : `P/B ${pb}x (sector ${bench.pb}x; EV/EBITDA N/A)`;
    if (blend <= 0.82) {
      valScore += 22;
      pos.push(`Reasonable cyclical ${labelStr}`);
    } else if (blend <= 1.12) {
      valScore += 8;
    } else {
      valScore -= 16;
      neg.push(`Stretched cyclical valuation (${labelStr})`);
    }
    if (pe < 10) neg.push("Low P/E warning: check for peak-cycle earnings");
  } else {
    const basePe = isExchange ? Math.max(bench.pe, 42) : (c.industry || "").toLowerCase().includes("quick commerce") ? Math.max(bench.pe, 85) : bench.pe;
    const relPe = pe / Math.max(basePe, 1);
    if (relPe <= 0.8) {
      valScore += 24;
      pos.push(`Attractive P/E ${pe}x vs peer ${basePe}x`);
    } else if (relPe <= 1.08) {
      valScore += 10;
      pos.push(`Fair P/E ${pe}x inline with peer (${basePe}x)`);
    } else if (relPe <= 1.45) {
      valScore -= 10;
      neg.push(`Valuation premium: P/E ${pe}x vs peer ${basePe}x`);
    } else {
      valScore -= 22;
      neg.push(`Expensive P/E ${pe}x vs peer ${basePe}x`);
    }
    if (peg && peg <= 1.5) {
      valScore += 10;
      pos.push(`Favorable PEG ${peg}x`);
    } else if (peg && peg > 3.0) valScore -= 8;
  }
  if (div_y >= 2.0) {
    valScore += 6;
    pos.push(`Dividend yield ${div_y}%${yahooDivY ? " (Yahoo TTM)" : ""}`);
  }
  valScore = Math.max(10, Math.min(98, valScore));

  // 2. Profitability Score (0..100)
  let profScore = 50;
  if (roe >= 20) {
    profScore += 22;
    pos.push(`Strong ROE (${roe}%)`);
  } else if (roe >= 15) profScore += 12;
  else if (roe < 10) {
    profScore -= 16;
    neg.push(`Muted ROE (${roe}%)`);
  }
  if (roce >= 20) profScore += 12;
  else if (roce < 10) profScore -= 8;
  if (op_m >= bench.op_margin * 1.1) profScore += 10;
  else if (op_m < bench.op_margin * 0.7) profScore -= 10;
  profScore = Math.max(10, Math.min(98, profScore));

  // 3. Growth Score (0..100)
  let growthScore = 50;
  if (rev_g >= 18) {
    growthScore += 20;
    pos.push(`Strong revenue growth (${rev_g}%)`);
  } else if (rev_g >= 10) growthScore += 10;
  else if (rev_g < 5) {
    growthScore -= 12;
    neg.push(`Slow revenue growth (${rev_g}%)`);
  }
  if (pat_g >= 20) {
    growthScore += 22;
    pos.push(`Strong PAT growth (${pat_g}%)`);
  } else if (pat_g >= 10) growthScore += 10;
  else if (pat_g < 0) {
    growthScore -= 22;
    neg.push(`Profit contraction (${pat_g}%)`);
  }
  growthScore = Math.max(10, Math.min(98, growthScore));

  // 4. Financial Health Score (0..100)
  let healthScore = 68;
  if (!isFin) {
    if (de <= 0.25) {
      healthScore += 16;
      pos.push(`Conservative balance sheet (D/E ${de}x)`);
    } else if (de <= 0.8) healthScore += 4;
    else if (de > 1.3) {
      healthScore -= 18;
      neg.push(`Elevated leverage (D/E ${de}x)`);
    }
  } else healthScore += 6;
  if (c.pledge > 5) {
    healthScore -= 14;
    neg.push(`Promoter pledging ${c.pledge}%`);
  } else if (c.pledge > 2) healthScore -= 6;
  healthScore = Math.max(10, Math.min(98, healthScore));

  const fundamental_score = r2(0.25 * valScore + 0.3 * profScore + 0.25 * growthScore + 0.2 * healthScore);

  // ---------------- 3-MODEL SECTOR-SPECIFIC FAIR VALUE RANGE (NO SPOT ANCHORING!) ----------------
  let fvMid = currentPrice;
  let valuationModel = "Peer-Adjusted P/E + PEG";
  let methodology = "";
  const clampFv = (v: number) => r2(Math.max(currentPrice * 0.45, Math.min(currentPrice * 1.9, v)));

  if (isFin && !isExchange) {
    const isBank = (c.industry || "").toLowerCase().includes("bank");
    const Ke = isBank ? 12.0 : 12.8;
    const g = Math.min(7.5, Math.max(3.0, roe * 0.38));
    const justifiedPB = Math.max(0.75, Math.min(8.0, (roe - g) / Math.max(Ke - g, 2.0)));
    const bvps = override?.pb ? currentPrice / Math.max(override.pb, 0.2) : (baseBvps ?? currentPrice / Math.max(pb, 0.2));
    fvMid = clampFv(bvps * justifiedPB);
    valuationModel = "Justified P/B (Gordon Growth)";
    methodology = `BVPS ₹${r2(bvps)} × Justified P/B ${r2(justifiedPB)}x [(ROE ${roe}%−g ${r2(g)}%)/(Ke ${Ke}%−g ${r2(g)}%)], no spot anchoring. Verify GNPA/NIM disclosures.`;
  } else if (isCyclical) {
    const bvps = override?.pb ? currentPrice / Math.max(override.pb, 0.2) : (baseBvps ?? currentPrice / Math.max(pb, 0.2));
    const pbFair = bvps * bench.pb;
    if (evEbitda != null) {
      const evImplied = currentPrice * (bench.ev_ebitda / Math.max(evEbitda, 1));
      fvMid = clampFv(0.55 * evImplied + 0.45 * pbFair);
      valuationModel = "Cyclical EV/EBITDA + P/B";
      methodology = `55% EV/EBITDA reversion (${evEbitda}x → sector ${bench.ev_ebitda}x) + 45% P/B anchor (BVPS ₹${r2(bvps)} × ${bench.pb}x), no spot anchoring.`;
    } else {
      fvMid = clampFv(pbFair);
      valuationModel = "Cyclical P/B Anchor (EV/EBITDA N/A)";
      methodology = `BVPS ₹${r2(bvps)} × sector P/B ${bench.pb}x (add FMP/AV key for real EV/EBITDA). Guards against peak-cycle low P/E traps.`;
    }
  } else {
    const indLow = (c.industry || "").toLowerCase();
    let basePe = bench.pe;
    if (isExchange) basePe = Math.max(basePe, 42);
    else if (indLow.includes("quick commerce")) basePe = Math.max(basePe, 85);
    const eps = override?.pe ? currentPrice / Math.max(override.pe, 1) : (baseEps ?? currentPrice / Math.max(pe, 1));
    const qMult = Math.max(0.75, Math.min(1.38, 0.85 + 0.01 * (profScore - 50) + 0.008 * (growthScore - 50)));
    const fairPe = basePe * qMult;
    fvMid = clampFv(eps * fairPe);
    valuationModel = "Peer-Adjusted P/E + PEG";
    methodology = `EPS ₹${r2(eps)} × Fair P/E ${r2(fairPe)}x (peer ${basePe}x × quality mult ${r2(qMult)}x, PEG ${peg ?? "N/A"}x), no spot anchoring.`;
  }

  return {
    fundamental_score,
    valuation_score: r2(valScore),
    profitability_score: r2(profScore),
    growth_score: r2(growthScore),
    health_score: r2(healthScore),
    valuation_model: valuationModel,
    fair_value_low: r2(fvMid * 0.88),
    fair_value_mid: fvMid,
    fair_value_high: r2(fvMid * 1.14),
    valuation_methodology: methodology,
    reporting_period: override?.reporting_period || (isPriceScaled ? "FY26/Q2 FY27 Base (Live-Scaled P/E & P/B)" : "FY26 / Q2 FY27 (Ref Baseline)"),
    source: override?.source || (yahooDivY ? "REF_BASELINE+YAHOO_DIV" : "REF_BASELINE"),
    has_fundamentals: true,
    is_price_scaled: !hasLiveOverride && isPriceScaled,
    positive_factors: pos.slice(0, 5),
    negative_factors: neg.slice(0, 5),
    metrics: {
      pe_ratio: pe,
      sector_median_pe: bench.pe,
      pb_ratio: pb,
      ev_ebitda: evEbitda,
      peg_ratio: peg,
      roe_pct: roe,
      roce_pct: roce,
      revenue_growth_pct: rev_g,
      net_profit_growth_pct: pat_g,
      operating_margin_pct: op_m,
      net_margin_pct: net_m,
      debt_to_equity: de,
      dividend_yield_pct: div_y,
      promoter_pledging_pct: c.pledge,
      market_cap_cr: c.market_cap_cr,
    },
  };
}

// ---------------- COMPLETE 50/50 COMPANY ALIAS MAP ----------------
const ALIASES: Record<string, string[]> = {
  HDFCBANK: ["hdfc bank", "hdfcbank"],
  ICICIBANK: ["icici bank", "icicibank"],
  RELIANCE: ["reliance", "ril", "jio platforms"],
  BHARTIARTL: ["bharti airtel", "airtel"],
  LT: ["larsen & toubro", "larsen and toubro", "l&t"],
  SBIN: ["state bank of india", "sbi"],
  AXISBANK: ["axis bank", "axisbank"],
  INFY: ["infosys", "infy"],
  KOTAKBANK: ["kotak mahindra", "kotak bank"],
  "M&M": ["mahindra & mahindra", "m&m", "mahindra"],
  BAJFINANCE: ["bajaj finance"],
  ETERNAL: ["eternal", "zomato", "blinkit"],
  ITC: ["itc ltd", "itc"],
  TCS: ["tata consultancy", "tcs"],
  SUNPHARMA: ["sun pharma", "sun pharmaceutical"],
  TITAN: ["titan company", "tanishq", "titan"],
  HINDUNILVR: ["hindustan unilever", "hul"],
  BSE: ["bse ltd", "bse share", "bse stock"],
  MARUTI: ["maruti suzuki", "maruti"],
  BEL: ["bharat electronics"],
  NTPC: ["ntpc"],
  HCLTECH: ["hcl tech", "hcltech", "hcl technologies"],
  ADANIPORTS: ["adani ports"],
  ULTRACEMCO: ["ultratech cement", "ultratech"],
  HINDALCO: ["hindalco"],
  TATASTEEL: ["tata steel"],
  JSWSTEEL: ["jsw steel"],
  INDIGO: ["indigo", "interglobe aviation"],
  SHRIRAMFIN: ["shriram finance"],
  POWERGRID: ["power grid", "powergrid"],
  TECHM: ["tech mahindra"],
  GRASIM: ["grasim"],
  EICHERMOT: ["eicher motors", "royal enfield"],
  ASIANPAINT: ["asian paints"],
  "BAJAJ-AUTO": ["bajaj auto"],
  TRENT: ["trent", "zudio"],
  BAJAJFINSV: ["bajaj finserv"],
  APOLLOHOSP: ["apollo hospitals", "apollo hospital"],
  NESTLEIND: ["nestle india", "nestle"],
  COALINDIA: ["coal india"],
  CIPLA: ["cipla"],
  ONGC: ["ongc"],
  MAXHEALTH: ["max healthcare"],
  DRREDDY: ["dr reddy", "dr. reddy"],
  SBILIFE: ["sbi life"],
  ADANIENT: ["adani enterprises"],
  TATACONSUM: ["tata consumer"],
  JIOFIN: ["jio financial", "jiofin"],
  HDFCLIFE: ["hdfc life"],
  TMPV: ["tata motors passenger", "tata motors"],
};

// ---------------- CONTEXT-AWARE SENTIMENT NLP (Negation + Contrast + Optional LLM Batch) ----------------
const SPOS = ["record profit", "surges", "beats estimates", "upgrade", "blockbuster", "all-time high", "order win", "mega deal", "rate cut", "fii buying", "strong growth", "raises guidance", "dividend hike", "outperform"];
const POS = ["rally", "gains", "rises", "positive", "bullish", "buy", "growth", "expansion", "robust", "strong", "higher", "boost", "inflows", "wins", "rebound", "resilient", "upside", "beats", "jump", "jumps"];
const NEG = ["falls", "drops", "slips", "weak", "bearish", "sell", "slowdown", "margin pressure", "downgrade", "concern", "risk", "miss", "misses", "outflows", "dip", "decline", "pressure", "cut target", "headwind", "slump"];
const SNEG = ["plunge", "crash", "fraud", "default", "ban", "regulatory action", "heavy selling", "loss widens", "penalty", "scam", "collapses", "pledge invoked", "misses estimates badly"];
const NEGATIONS = new Set(["not", "no", "never", "neither", "nor", "without", "unlikely", "easing", "eases", "avoids", "avoid", "despite"]);

function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .trim();
}

function isNegated(textLow: string, matchIdx: number): boolean {
  const before = textLow.slice(Math.max(0, matchIdx - 28), matchIdx).split(/\s+/).filter(Boolean).slice(-3);
  return before.some((tok) => NEGATIONS.has(tok.replace(/[^a-z]/g, "")));
}

function scoreClause(clause: string): { score: number; hits: string[] } {
  const low = clause.toLowerCase();
  let sc = 0;
  const hits: string[] = [];

  const scan = (phrases: string[], delta: number, wordBound: boolean) => {
    for (const p of phrases) {
      const idx = wordBound ? low.search(new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`)) : low.indexOf(p);
      if (idx === -1) continue;
      const neg = isNegated(low, idx);
      const adj = neg ? -delta * 0.55 : delta;
      sc += adj;
      if (hits.length < 3) hits.push(`${neg ? "~" : delta > 0 ? "+" : "-"}${p}`);
    }
  };
  scan(SPOS, 0.55, false);
  scan(POS, 0.22, true);
  scan(SNEG, -0.55, false);
  scan(NEG, -0.22, true);
  return { score: sc, hits };
}

export function classifyHeadline(text: string): { label: string; numeric: number; confidence: number; explanation: string } {
  // Contrast clause handling: "profit rises 20% BUT misses estimates" -> weight post-contrast clause higher
  const contrastParts = text.split(/\b(?:but|however|yet|though|although)\b/i);
  let totalScore = 0;
  let allHits: string[] = [];
  if (contrastParts.length >= 2) {
    const pre = scoreClause(contrastParts[0]);
    const post = scoreClause(contrastParts.slice(1).join(" "));
    totalScore = pre.score * 0.6 + post.score * 1.65;
    allHits = [...pre.hits.slice(0, 1), ...post.hits.slice(0, 2)];
  } else {
    const res = scoreClause(text);
    totalScore = res.score;
    allHits = res.hits;
  }

  const sc = Math.max(-1, Math.min(1, r2(totalScore)));
  const label =
    sc >= 0.45 ? "Strongly Positive" :
    sc >= 0.14 ? "Positive" :
    sc <= -0.45 ? "Strongly Negative" :
    sc <= -0.14 ? "Negative" : "Neutral";
  return {
    label,
    numeric: sc,
    confidence: r2(Math.min(0.92, 0.5 + Math.abs(sc) * 0.4)),
    explanation: allHits.length ? `Context NLP: ${allHits.join(", ")}` : "Neutral market headline",
  };
}

function matchSymbol(text: string): string | null {
  const low = text.toLowerCase();
  for (const [sym, list] of Object.entries(ALIASES)) {
    for (const a of list) {
      if (a.length <= 4) {
        if (new RegExp(`\\b${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(low)) return sym;
      } else if (low.includes(a)) return sym;
    }
  }
  return null;
}

function parseRssXml(xml: string, sourceName: string, seen: Set<string>, forceSymbol?: string): NewsItem[] {
  const out: NewsItem[] = [];
  const norm = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).filter((w) => w.length > 2).slice(0, 8).join(" ");
  const items = xml.match(/<item[\s\S]*?<\/item>/gi) || [];
  for (let i = 0; i < Math.min(18, items.length); i++) {
    const block = items[i];
    const titleM = block.match(/<title>([\s\S]*?)<\/title>/i);
    const linkM = block.match(/<link>([\s\S]*?)<\/link>/i);
    const pubM = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    const title = titleM ? decodeEntities(titleM[1]) : "";
    if (!title) continue;
    const key = norm(title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const cls = classifyHeadline(title);
    let pubIso = new Date().toISOString().slice(0, 10);
    if (pubM) {
      const dt = new Date(pubM[1]);
      if (!Number.isNaN(dt.getTime())) pubIso = dt.toISOString().slice(0, 10);
    }
    out.push({
      id: `${sourceName}-${i}-${key.slice(0, 8)}`,
      symbol: forceSymbol ?? matchSymbol(title),
      sector: null,
      headline: title,
      summary: "",
      source: sourceName,
      url: linkM ? decodeEntities(linkM[1]) : "",
      published_at: pubIso,
      sentiment_label: cls.label,
      sentiment_numeric: cls.numeric,
      confidence: cls.confidence,
      explanation: cls.explanation,
      category: /rbi|rate|inflation|gdp|fed/i.test(title) ? "macro" : /fii|dii/i.test(title) ? "fii_dii" : /q[1-4]|profit|earnings|results/i.test(title) ? "earnings" : "market",
      data_status: "DELAYED",
    });
  }
  return out;
}

async function fetchText(url: string, ms = 6500): Promise<string> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    return r.ok ? await r.text() : "";
  } catch {
    return "";
  } finally {
    clearTimeout(t);
  }
}

// Optional single-batch LLM classification of headlines (1 cheap API call per sync)
async function refineSentimentWithLLM(items: NewsItem[], settings: LocalSettings): Promise<NewsItem[]> {
  if (!settings.useLlmSentiment || !settings.llmApiKey.trim() || settings.llmProvider === "none" || items.length === 0) {
    return items;
  }
  const top = items.slice(0, 18);
  const prompt =
    "Classify each Indian stock market headline as JSON array of objects: " +
    '[{"i":0,"s":0.5,"l":"Positive"}] where s is float [-1,1] and l is one of ' +
    '"Strongly Positive","Positive","Neutral","Negative","Strongly Negative". Return ONLY valid JSON.\n' +
    top.map((n, i) => `${i}: ${n.headline}`).join("\n");

  try {
    let raw = "";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    if (settings.llmProvider === "openai") {
      const r = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        signal: ctrl.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.llmApiKey.trim()}` },
        body: JSON.stringify({ model: settings.llmModel || "gpt-4o-mini", messages: [{ role: "user", content: prompt }], temperature: 0 }),
      });
      if (r.ok) raw = (await r.json()).choices?.[0]?.message?.content || "";
    } else if (settings.llmProvider === "gemini") {
      const m = settings.llmModel || "gemini-2.0-flash";
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${encodeURIComponent(settings.llmApiKey.trim())}`, {
        method: "POST",
        signal: ctrl.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0 } }),
      });
      if (r.ok) raw = (await r.json()).candidates?.[0]?.content?.parts?.[0]?.text || "";
    }
    clearTimeout(timer);
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        for (const row of parsed) {
          if (typeof row.i === "number" && top[row.i] && typeof row.s === "number") {
            top[row.i].sentiment_numeric = r2(Math.max(-1, Math.min(1, row.s)));
            if (typeof row.l === "string") top[row.i].sentiment_label = row.l;
            top[row.i].explanation = `LLM (${settings.llmProvider}) contextual classification`;
            top[row.i].confidence = 0.88;
          }
        }
      }
    }
  } catch {}
  return items;
}

export async function fetchLiveRSSNews(settings: LocalSettings): Promise<NewsItem[]> {
  const seen = new Set<string>();
  const feeds = [
    { name: "ET Markets", url: "https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms" },
    { name: "ET Stocks", url: "https://economictimes.indiatimes.com/markets/stocks/rssfeeds/2146842.cms" },
    { name: "Livemint", url: "https://www.livemint.com/rss/markets" },
    { name: "Google News", url: "https://news.google.com/rss/search?q=NIFTY+50+SENSEX+RBI+FII+DII+India+stocks&hl=en-IN&gl=IN&ceid=IN:en" },
  ];

  const results = await Promise.all(feeds.map((f) => fetchText(f.url, 6500)));
  let out: NewsItem[] = [];
  feeds.forEach((f, idx) => {
    if (results[idx]) out.push(...parseRssXml(results[idx], f.name, seen));
  });

  if (settings.newsApiKey.trim()) {
    const txt = await fetchText(
      `https://newsapi.org/v2/everything?q=NIFTY%2050%20OR%20SENSEX&language=en&sortBy=publishedAt&pageSize=12&apiKey=${encodeURIComponent(settings.newsApiKey.trim())}`,
      7000
    );
    if (txt) {
      try {
        const j = JSON.parse(txt);
        const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).filter((w) => w.length > 2).slice(0, 8).join(" ");
        for (const a of j.articles || []) {
          const title = decodeEntities(a.title || "");
          const key = norm(title);
          if (!title || title === "[Removed]" || seen.has(key)) continue;
          seen.add(key);
          const cls = classifyHeadline(`${title}. ${a.description || ""}`);
          out.push({
            id: `newsapi-${key.slice(0, 10)}`,
            symbol: matchSymbol(title),
            sector: null,
            headline: title,
            summary: decodeEntities(a.description || "").slice(0, 200),
            source: a.source?.name || "NewsAPI",
            url: a.url || "",
            published_at: String(a.publishedAt || "").slice(0, 10),
            sentiment_label: cls.label,
            sentiment_numeric: cls.numeric,
            confidence: cls.confidence,
            explanation: cls.explanation,
            category: "market",
            data_status: "DELAYED",
          });
        }
      } catch {}
    }
  }

  out = await refineSentimentWithLLM(out, settings);
  return out;
}

// On-demand per-stock live Google News RSS (gives every single stock fresh company-specific headlines!)
export async function fetchPerStockNews(symbol: string, companyName: string): Promise<NewsItem[]> {
  const q = encodeURIComponent(`${companyName.replace(" Ltd.", "")} ${symbol} NSE stock`);
  const xml = await fetchText(`https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`, 6500);
  if (!xml) return [];
  return parseRssXml(xml, "Google News", new Set<string>(), symbol).slice(0, 8);
}
