// On-Device Fundamental News & Published Financials Enricher (v3.2.0).
// Directly feeds BOTH into Fundamental Analysis & Research view:
//   1. Real company-specific Google News RSS (earnings, orders, guidance, SEBI, USFDA, debt, dividends).
//   2. Published Financial Statements via FMP Stable API (Income + Balance Sheet + Cash Flow -> OCF/PAT, FCF, Interest Coverage, YoY growth).
//   3. Alpha Vantage quarterly EPS surprise vs consensus estimates.
//   4. Optional single-call Gemini/OpenAI synthesis of real headlines + published financials.
import { LocalSettings } from "./localStore";

export interface CompanyCatalystArticle {
  headline: string;
  source: string;
  published_at: string;
  url: string;
  tag: string;
  impact: number; // negative, neutral, or positive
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
  catalyst_delta: number; // -12 .. +12 applied directly to Fundamental Score!
  articles: CompanyCatalystArticle[];
  bull_catalysts: string[];
  bear_catalysts: string[];
  published_financials: PublishedFinancialsDetail;
  nse_filing?: { period_end?: string; filing_date?: string; consolidated?: string; audited?: string; xbrl_url?: string } | null;
  llm_summary?: string | null;
  earnings_bias?: string | null;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

const CATALYST_RULES: Array<[string, string[], number]> = [
  ["Earnings Beat", ["beats estimates", "record profit", "profit jumps", "profit surges", "pat rises", "net profit up", "revenue jumps", "margin expands", "raises guidance"], 3.5],
  ["Order / Expansion", ["order win", "wins order", "bagged order", "mega deal", "capex plan", "capacity expansion", "new contract", "strategic partnership", "acquisition"], 2.5],
  ["Rating / Return", ["dividend", "buyback", "bonus issue", "rating upgrade", "upgrade", "outperform"], 2.0],
  ["Earnings Miss", ["misses estimates", "profit falls", "profit drops", "pat falls", "net loss", "loss widens", "revenue falls", "margin pressure", "cuts guidance", "guidance cut"], -3.8],
  ["Regulatory Risk", ["usfda", "form 483", "sebi order", "sebi notice", "penalty", "fine", "tax demand", "investigation", "fraud", "default", "downgrade", "downgraded"], -4.5],
  ["Governance / Debt", ["auditor resigns", "cfo resigns", "ceo resigns", "pledge", "qip", "dilution", "stake sale", "promoters sell"], -3.2],
];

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
  const bull: string[] = [];
  const bear: string[] = [];
  let delta = 0;

  try {
    const r = await fetch(`https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`, { signal: ctrl.signal });
    if (!r.ok) return { articles, delta, bull, bear };
    const xml = await r.text();
    const seen = new Set<string>();
    const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
    for (const blk of items) {
      const title = decode((blk.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
      const pub = decode((blk.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "").slice(0, 16);
      const url = decode((blk.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "");
      const src = decode((blk.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || "Google News");
      const key = title.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).slice(0, 8).join(" ");
      if (!title || seen.has(key)) continue;
      if (/share price today|stock price today|live nse:|stock price & chart|share price, stock price/i.test(title)) continue;
      seen.add(key);

      const low = title.toLowerCase();
      let tag = "General";
      let impact = 0;
      if (/\brecord\b.{0,24}\b(profit|revenue|ebitda|sales)\b/.test(low)) {
        tag = "Earnings Beat";
        impact = 3.5;
        delta += impact;
        bull.push(`${title.slice(0, 85)} (${src})`);
      } else {
        for (const [label, phrases, pts] of CATALYST_RULES) {
          if (phrases.some((p) => low.includes(p))) {
            const negated = /\b(no|not|without|avoids|cleared|resolves)\b/.test(low.slice(0, Math.max(0, low.indexOf(phrases.find((p) => low.includes(p)) || ""))));
            impact = negated ? -pts * 0.4 : pts;
            tag = label;
            delta += impact;
            if (impact > 0) bull.push(`${title.slice(0, 85)} (${src})`);
            else bear.push(`${title.slice(0, 85)} (${src})`);
            break;
          }
        }
      }
      articles.push({ headline: title, source: src, published_at: pub, url, tag, impact: r2(impact) });
      if (articles.length >= 8) break;
    }
  } catch {
  } finally {
    clearTimeout(t);
  }
  return { articles, delta: Math.max(-10, Math.min(10, r2(delta))), bull: bull.slice(0, 3), bear: bear.slice(0, 3) };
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
  if (fin.ocf_to_pat != null) delta += fin.ocf_to_pat >= 0.9 ? 2.0 : fin.ocf_to_pat < 0.5 ? -2.5 : 0;
  if (fin.eps_surprise_pct != null) delta += fin.eps_surprise_pct >= 5 ? 2.5 : fin.eps_surprise_pct <= -5 ? -3.0 : 0;

  let llmSummary: string | null = null;
  let earningsBias: string | null = null;

  if (settings.llmApiKey.trim() && settings.llmProvider !== "none" && news.articles.length > 0) {
    const prompt =
      `Review ${symbol} (${companyName}) for an Indian equity investor.\n` +
      `PUBLISHED FINANCIALS: ${JSON.stringify(fin)}\n` +
      `NEWS HEADLINES:\n${news.articles.map((a) => `- ${a.headline}`).join("\n")}\n\n` +
      'Return ONLY valid JSON: {"catalyst_delta": number (-10 to 10), "earnings_bias": "BEAT"|"INLINE"|"MISS"|"UNKNOWN", "summary": "2 concise sentences"}';
    try {
      let raw = "";
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      if (settings.llmProvider === "gemini") {
        const m = settings.llmModel || "gemini-2.0-flash";
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${encodeURIComponent(settings.llmApiKey.trim())}`, {
          method: "POST",
          signal: ctrl.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.1 } }),
        });
        if (r.ok) raw = (await r.json()).candidates?.[0]?.content?.parts?.[0]?.text || "";
      } else if (settings.llmProvider === "openai") {
        const r = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          signal: ctrl.signal,
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.llmApiKey.trim()}` },
          body: JSON.stringify({ model: settings.llmModel || "gpt-4o-mini", messages: [{ role: "user", content: prompt }], temperature: 0.1 }),
        });
        if (r.ok) raw = (await r.json()).choices?.[0]?.message?.content || "";
      }
      clearTimeout(timer);
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (typeof parsed.catalyst_delta === "number") delta = 0.5 * delta + 0.5 * Math.max(-10, Math.min(10, parsed.catalyst_delta));
        if (typeof parsed.summary === "string") llmSummary = parsed.summary;
        if (typeof parsed.earnings_bias === "string") earningsBias = parsed.earnings_bias;
      }
    } catch {}
  }

  return {
    symbol,
    fetched_at: new Date().toISOString(),
    catalyst_delta: Math.max(-12, Math.min(12, r2(delta))),
    articles: news.articles,
    bull_catalysts: news.bull,
    bear_catalysts: news.bear,
    published_financials: fin,
    llm_summary: llmSummary,
    earnings_bias: earningsBias,
  };
}
