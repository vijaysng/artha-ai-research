// On-Device Fundamental News & Published Financials Enricher (v3.2.2).
// Precision-hardened identically to pipeline/fundamental_enricher.py:
//   - Strict word-boundary regex (fixes 'ban' inside 'urban'/'bank', 'fine' inside 'refined').
//   - Domain-accurate USFDA rules (approval/VAI = bullish; observations/OAI/483 = bearish).
//   - Bearish/caution priority (prevents 'loss swells; revenue jumps' from firing Earnings Beat).
//   - Aggressive boilerplate filtering (IEPF, ex-dividend, postal ballot, forecasts, estimates).
//   - Per-category dedup + diminishing returns + conflict damping + honest [-5, +5] lexicon clamp.
import { callGeminiApi, callOpenAiApi, callReplicateApi } from "./llmClient";
import { LocalSettings } from "./localStore";

export interface CompanyCatalystArticle {
  headline: string;
  source: string;
  published_at: string;
  url: string;
  tag: string;
  impact: number;
}

export interface PublishedFinancialsDetail {
  source: string;
  period: string | null;
  ocf_to_pat: number | null;
  fcf_cr: number | null;
  interest_coverage: number | null;
  net_debt_to_ebitda: number | null;
  rev_yoy_pct: number | null;
  pat_yoy_pct: number | null;
  op_margin_delta_bps: number | null;
  eps_surprise_pct: number | null;
  latest_quarter_reported: string | null;
  quality_flags: string[];
  red_flags: string[];
}

export interface FundamentalEnrichment {
  symbol: string;
  fetched_at: string;
  catalyst_delta: number;
  articles: CompanyCatalystArticle[];
  bull_catalysts: string[];
  bear_catalysts: string[];
  published_financials: PublishedFinancialsDetail;
  nse_filing?: { period_end?: string; filing_date?: string; consolidated?: string; audited?: string; xbrl_url?: string } | null;
  llm_summary?: string | null;
  earnings_bias?: string | null;
  llm_providers?: string[];
  provider_agreement?: string | null;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

const NOISE_RX =
  /(share price today|stock price today|live nse:|stock price & chart|share price, stock price|postal ballot|iepf|unclaimed dividend|goes ex-dividend|trades ex-dividend|ex-dividend|record date|trading window|board meeting intimation|estimates\s*[–—-]|forecast\s*[—–-]|price target\s*[—–-]|prediction for 20\d\d|stock forecast|analyst predictions|results outlook|report preview|stocks to watch|stocks to buy|could enter large-cap|esg score)/i;

// Priority order: bearish/caution checked BEFORE bullish!
const CATALYST_RX_RULES: Array<[string, RegExp, number]> = [
  ["Regulatory Risk", /\b(observations?\s+from\s+usfda|usfda\s+(observations?|warning\s+letter|import\s+alert|oai|action|refuses?|rejects?)|form\s*483|sebi\s+(order|notice|ban|penalty|fine|bars?|probe)|tax\s+demand|penalty|fraud|scam|default(?:s|ed|ing)?|insolvency|nclt|downgrad(?:e|ed|es|ing))\b/i, -3.5],
  ["Earnings Miss", /\b(miss(?:es|ed)?\s+estimates?|profit\s+(falls?|drops?|slumps?|declines?|plunges?)|pat\s+(falls?|drops?|slumps?|declines?)|net\s+loss|loss\s+(widens?|swells?|expands?|jumps?)|revenue\s+(falls?|drops?|declines?)|margin\s+pressure|cuts?\s+guidance|guidance\s+cut|issues?\s+underlying.{0,25}earnings|concerns?\s+over.{0,20}earnings)\b/i, -3.2],
  ["Governance / Debt", /\b(auditor\s+resigns?|cfo\s+resigns?|ceo\s+resigns?|md\s+resigns?|promoters?\s+sell\w*|stake\s+sale|pledge\s+invoked|high\s+pledge|qip|dilution)\b/i, -2.5],
  ["USFDA Approval", /\b(final\s+usfda\s+approval|tentative\s+usfda\s+approval|usfda\s+approv(?:es|al)|secures?\s+vai|gets?\s+vai|eir\s+from\s+usfda|zero\s+observations?|no\s+observations?)\b/i, 2.5],
  ["Earnings Beat", /\b(beat(?:s|ing)?\s+estimates?|exceed(?:s|ed)?\s+expectations?|record\b.{0,22}\b(profit|revenue|ebitda|sales)|(net\s+profit|pat)\s+(jumps?|surges?|rises?|soars?|doubles?)|profit\s+(jumps?|surges?|rises?|soars?)|margins?\s+expand(?:s|ed)?|rais(?:es|ed)\s+guidance|strong\s+q[1-4]\s+(earnings|results|profit))\b/i, 3.0],
  ["Order / Expansion", /\b(order\s+win|wins?\s+order|bagged?\s+order|mega\s+deal|capex\s+plan|capacity\s+expansion|new\s+contract|buys?\s+\w+\s+firm|acquisition|acquires?)\b/i, 2.0],
  ["Capital Return", /\b(buyback|interim\s+dividend|dividend\s+declared|dividend\s+hike|special\s+dividend|bonus\s+issue|stock\s+split|rating\s+upgrade|upgrades?\s+rating|raises?\s+target)\b/i, 1.5],
];

const STOP_WORDS = new Set(["ltd", "limited", "india", "indian", "the", "of", "and", "company", "corp", "corporation", "industries", "holdings", "enterprises"]);

function decode(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function isRelevant(title: string, symbol: string, companyName: string): boolean {
  const low = title.toLowerCase();
  if (new RegExp(`\\b${symbol.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(low)) return true;
  const tokens = (companyName.toLowerCase().match(/[a-z]{3,}/g) || []).filter((t) => !STOP_WORDS.has(t)).slice(0, 2);
  return tokens.length === 0 ? true : tokens.some((t) => new RegExp(`\\b${t}`).test(low));
}

async function getJson(url: string, ms = 8500): Promise<any | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export async function fetchCompanyCatalystNews(symbol: string, companyName: string): Promise<{
  articles: CompanyCatalystArticle[];
  delta: number;
  bull: string[];
  bear: string[];
}> {
  const cleanName = companyName.replace(/\s+(Ltd\.?|Limited)$/i, "").trim();
  const q = encodeURIComponent(`"${cleanName}" OR ${symbol} NSE (results OR profit OR earnings OR order OR guidance OR SEBI OR USFDA OR dividend OR debt)`);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 7500);
  const articles: CompanyCatalystArticle[] = [];
  const catBest: Record<string, { imp: number; text: string }> = {};

  try {
    const r = await fetch(`https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`, { signal: ctrl.signal });
    if (!r.ok) return { articles, delta: 0, bull: [], bear: [] };
    const xml = await r.text();
    const seen = new Set<string>();
    const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
    for (const blk of items) {
      const title = decode((blk.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
      const pub = decode((blk.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "").slice(0, 16);
      const url = decode((blk.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "");
      const src = decode((blk.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || "Google News");
      const key = title.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).slice(0, 8).join(" ");
      if (!title || seen.has(key) || NOISE_RX.test(title) || !isRelevant(title, symbol, companyName)) continue;
      seen.add(key);

      let tag = "General";
      let impact = 0;
      for (const [label, rx, pts] of CATALYST_RX_RULES) {
        const m = title.match(rx);
        if (m && m.index != null) {
          const before = title.slice(Math.max(0, m.index - 26), m.index).trim().toLowerCase();
          const negated = label !== "USFDA Approval" && /\b(no|not|without|avoids?|cleared?|resolves?)$/.test(before);
          tag = label;
          impact = negated ? r2(-pts * 0.35) : pts;
          break;
        }
      }
      if (tag !== "General" && impact !== 0) {
        if (!catBest[tag] || Math.abs(impact) > Math.abs(catBest[tag].imp)) {
          catBest[tag] = { imp: impact, text: `${title.slice(0, 85)} (${src})` };
        }
      }
      articles.push({ headline: title, source: src, published_at: pub, url, tag, impact });
      if (articles.length >= 8) break;
    }
  } catch {
  } finally {
    clearTimeout(t);
  }

  const bulls = Object.values(catBest).filter((v) => v.imp > 0);
  const bears = Object.values(catBest).filter((v) => v.imp < 0);
  const posSorted = bulls.map((v) => v.imp).sort((a, b) => b - a);
  const negSorted = bears.map((v) => v.imp).sort((a, b) => a - b);
  const posSum = posSorted.length ? posSorted[0] + 0.45 * posSorted.slice(1).reduce((s, x) => s + x, 0) : 0;
  const negSum = negSorted.length ? negSorted[0] + 0.45 * negSorted.slice(1).reduce((s, x) => s + x, 0) : 0;
  let delta = posSum + negSum;
  if (bulls.length && bears.length) delta *= 0.65;

  return {
    articles,
    delta: Math.max(-5, Math.min(5, r2(delta))),
    bull: bulls.map((v) => v.text).slice(0, 3),
    bear: bears.map((v) => v.text).slice(0, 3),
  };
}

export async function fetchPublishedFinancialsOnDevice(symbol: string, settings: LocalSettings): Promise<PublishedFinancialsDetail> {
  const out: PublishedFinancialsDetail = {
    source: "UNAVAILABLE",
    period: null,
    ocf_to_pat: null,
    fcf_cr: null,
    interest_coverage: null,
    net_debt_to_ebitda: null,
    rev_yoy_pct: null,
    pat_yoy_pct: null,
    op_margin_delta_bps: null,
    eps_surprise_pct: null,
    latest_quarter_reported: null,
    quality_flags: [],
    red_flags: [],
  };

  if (settings.fmpApiKey.trim()) {
    const k = encodeURIComponent(settings.fmpApiKey.trim());
    const base = "https://financialmodelingprep.com/stable";
    const [inc, cf, bs] = await Promise.all([
      getJson(`${base}/income-statement?symbol=${symbol}.NS&period=annual&limit=2&apikey=${k}`),
      getJson(`${base}/cash-flow-statement?symbol=${symbol}.NS&period=annual&limit=2&apikey=${k}`),
      getJson(`${base}/balance-sheet-statement?symbol=${symbol}.NS&period=annual&limit=2&apikey=${k}`),
    ]);
    if (Array.isArray(inc) && inc[0]) {
      const i0 = inc[0];
      const i1 = inc[1] || null;
      const c0 = Array.isArray(cf) && cf[0] ? cf[0] : {};
      const b0 = Array.isArray(bs) && bs[0] ? bs[0] : {};

      const rev0 = Number(i0.revenue || 0);
      const pat0 = Number(i0.netIncome || 0);
      const op0 = Number(i0.operatingIncome || 0);
      const ebitda0 = Number(i0.ebitda || 0);
      const intExp = Math.abs(Number(i0.interestExpense || 0));
      const ocf0 = Number(c0.operatingCashFlow || 0);
      const fcf0 = Number(c0.freeCashFlow || 0);
      const netDebt = Number(b0.netDebt || 0);

      out.source = "FMP_STATEMENTS";
      out.period = String(i0.date || i0.fiscalYear || "");
      out.fcf_cr = fcf0 ? r2(fcf0 / 1e7) : null;
      if (pat0 > 0 && ocf0 !== 0) {
        const ratio = ocf0 / pat0;
        out.ocf_to_pat = r2(ratio);
        if (ratio >= 0.9) out.quality_flags.push(`Strong cash conversion (OCF/PAT ${r2(ratio)}x)`);
        else if (ratio < 0.5) out.red_flags.push(`Weak cash conversion (OCF/PAT ${r2(ratio)}x)`);
      }
      if (fcf0 > 0) out.quality_flags.push(`Positive FCF (₹${Math.round(fcf0 / 1e7)} Cr)`);
      else if (fcf0 < 0) out.red_flags.push(`Negative FCF (₹${Math.round(fcf0 / 1e7)} Cr)`);
      if (intExp > 0 && op0 !== 0) {
        const ic = op0 / intExp;
        out.interest_coverage = r2(ic);
        if (ic < 2.5) out.red_flags.push(`Low interest coverage (${r2(ic)}x)`);
      }
      if (ebitda0 > 0) {
        const nde = netDebt / ebitda0;
        out.net_debt_to_ebitda = r2(nde);
        if (nde > 3.5) out.red_flags.push(`High leverage (Net Debt/EBITDA ${r2(nde)}x)`);
      }
      if (i1) {
        const rev1 = Number(i1.revenue || 0);
        const pat1 = Number(i1.netIncome || 0);
        const op1 = Number(i1.operatingIncome || 0);
        if (rev1 > 0) out.rev_yoy_pct = r2(((rev0 - rev1) / rev1) * 100);
        if (pat1 > 0) out.pat_yoy_pct = r2(((pat0 - pat1) / pat1) * 100);
        if (rev0 > 0 && rev1 > 0) out.op_margin_delta_bps = Math.round((op0 / rev0 - op1 / rev1) * 10000);
      }
    }
  }

  if (settings.alphaVantageApiKey.trim() && out.eps_surprise_pct == null) {
    const av = await getJson(`https://www.alphavantage.co/query?function=EARNINGS&symbol=${symbol}.BSE&apikey=${encodeURIComponent(settings.alphaVantageApiKey.trim())}`);
    const q0 = av?.quarterlyEarnings?.[0];
    if (q0) {
      out.latest_quarter_reported = q0.reportedDate || q0.fiscalDateEnding || null;
      const sp = Number(q0.surprisePercentage);
      if (Number.isFinite(sp)) {
        out.eps_surprise_pct = r2(sp);
        if (out.source === "UNAVAILABLE") out.source = "ALPHA_VANTAGE_EARNINGS";
        if (sp >= 5) out.quality_flags.push(`Quarterly EPS beat (+${r2(sp)}% vs est.)`);
        else if (sp <= -5) out.red_flags.push(`Quarterly EPS miss (${r2(sp)}% vs est.)`);
      }
    }
  }

  return out;
}

export async function enrichStockFundamentals(
  symbol: string,
  companyName: string,
  settings: LocalSettings
): Promise<FundamentalEnrichment> {
  const [news, fin] = await Promise.all([
    fetchCompanyCatalystNews(symbol, companyName),
    fetchPublishedFinancialsOnDevice(symbol, settings),
  ]);

  let delta = news.delta;
  const hasFinOrLlm = Boolean(fin.source !== "UNAVAILABLE" || (settings.llmApiKey.trim() && settings.llmProvider !== "none"));
  if (fin.ocf_to_pat != null) delta += fin.ocf_to_pat >= 0.9 ? 2.0 : fin.ocf_to_pat < 0.5 ? -2.5 : 0;
  if (fin.eps_surprise_pct != null) delta += fin.eps_surprise_pct >= 5 ? 2.5 : fin.eps_surprise_pct <= -5 ? -3.0 : 0;

  let llmSummary: string | null = null;
  let earningsBias: string | null = null;
  const llmProviders: string[] = [];
  let providerAgreement: string | null = null;

  const hasGem = Boolean(settings.llmApiKey.trim() && settings.llmProvider === "gemini");
  const hasOai = Boolean(settings.llmApiKey.trim() && settings.llmProvider === "openai");
  const hasRep = Boolean(settings.replicateApiToken.trim() || (settings.llmProvider === "replicate" && settings.llmApiKey.trim()));
  const hasAnyLlm = hasGem || hasOai || hasRep;

  if (hasAnyLlm && news.articles.length > 0) {
    const sys = "You are a disciplined Indian equity research analyst. Return ONLY valid JSON.";
    const prompt =
      `Review ${symbol} (${companyName}).\n` +
      `PUBLISHED FINANCIALS: ${JSON.stringify(fin)}\n` +
      `NEWS HEADLINES:\n${news.articles.map((a) => `- ${a.headline}`).join("\n")}\n\n` +
      'Return ONLY valid JSON: {"catalyst_delta": number (-10 to 10), "earnings_bias": "BEAT"|"INLINE"|"MISS"|"UNKNOWN", "summary": "2 concise sentences"}';

    const parseJson = (raw: string | null) => {
      if (!raw) return null;
      try {
        const m = raw.match(/\{[\s\S]*\}/);
        return m ? JSON.parse(m[0]) : null;
      } catch {
        return null;
      }
    };

    const repTok = settings.replicateApiToken.trim() || settings.llmApiKey.trim();
    const repModel = settings.replicateModel.trim() || (settings.llmModel.includes("/") ? settings.llmModel : "meta/meta-llama-3-70b-instruct");

    const [p1Raw, p2Raw] = await Promise.all([
      hasGem
        ? callGeminiApi(sys, prompt, settings.llmApiKey, settings.llmModel, true)
        : hasOai
        ? callOpenAiApi(sys, prompt, settings.llmApiKey, settings.llmModel)
        : Promise.resolve(null),
      hasRep ? callReplicateApi(sys, prompt, repTok, repModel) : Promise.resolve(null),
    ]);

    const p1 = parseJson(p1Raw);
    const p2 = parseJson(p2Raw);
    const deltas: number[] = [];

    if (p1) {
      llmProviders.push(hasGem ? "gemini" : "openai");
      if (typeof p1.catalyst_delta === "number") deltas.push(Math.max(-10, Math.min(10, p1.catalyst_delta)));
      if (typeof p1.summary === "string") llmSummary = p1.summary;
      if (typeof p1.earnings_bias === "string") earningsBias = p1.earnings_bias;
    }
    if (p2) {
      llmProviders.push("replicate");
      if (typeof p2.catalyst_delta === "number") deltas.push(Math.max(-10, Math.min(10, p2.catalyst_delta)));
      if (!llmSummary && typeof p2.summary === "string") llmSummary = p2.summary;
      if (!earningsBias && typeof p2.earnings_bias === "string") earningsBias = p2.earnings_bias;
    }

    if (deltas.length === 2) {
      const diff = Math.abs(deltas[0] - deltas[1]);
      providerAgreement = diff <= 2.5 ? "AGREE" : diff <= 5.0 ? "MIXED" : "DISAGREE";
    }
    if (deltas.length > 0) {
      const llmAvg = deltas.reduce((s, x) => s + x, 0) / deltas.length;
      delta = 0.35 * delta + 0.65 * llmAvg;
    }
  }

  const clamp = hasFinOrLlm || llmProviders.length > 0 ? 12 : 5;
  return {
    symbol,
    fetched_at: new Date().toISOString(),
    catalyst_delta: Math.max(-clamp, Math.min(clamp, r2(delta))),
    articles: news.articles,
    bull_catalysts: news.bull,
    bear_catalysts: news.bear,
    published_financials: fin,
    llm_summary: llmSummary,
    earnings_bias: earningsBias,
    llm_providers: llmProviders,
    provider_agreement: providerAgreement,
  };
}
