#!/usr/bin/env python3
"""
Fundamental News & Published Financials Enricher for ArthaAI Nightly Pipeline (v3.2.2).
Precision-hardened after auditing live NIFTY 500 JSON output:
  - Strict word-boundary regex (fixes 'ban' matching 'urban'/'bank', 'fine' matching 'refined').
  - Domain-accurate Indian pharma USFDA rules (approval/VAI = bullish; observations/OAI/483 = bearish).
  - Negative/loss-first priority (prevents 'loss swells 57X; revenue jumps 43%' from firing earnings_beat).
  - Aggressive boilerplate filter (IEPF, ex-dividend, postal ballot, Forecasts, Estimates, listicles).
  - Per-category deduplication (5 headlines on the same bonus/split count ONCE, not +10 pts!).
  - Honest lexicon clamp [-5.0, +5.0]; full [-12, +12] reserved for FMP/AV statements + LLM synthesis.
"""
from __future__ import annotations

import html
import json
import math
import os
import re
import urllib.parse
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

import requests

HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; ArthaAI-Research/3.2.2)"}

NOISE_PATTERNS = re.compile(
    r"(share price today|stock price today|live nse:|stock price & chart|share price, stock price|"
    r"postal ballot|iepf|unclaimed dividend|goes ex-dividend|trades ex-dividend|ex-dividend|"
    r"record date|trading window|board meeting intimation|estimates\s*[–—-]|"
    r"forecast\s*[—–-]|price target\s*[—–-]|prediction for 20\d\d|"
    r"stock forecast|analyst predictions|results outlook|report preview|"
    r"stocks to watch|stocks to buy|could enter large-cap|esg score)",
    flags=re.I,
)

# Evaluated in priority order: bearish/caution checked BEFORE bullish to avoid false beats!
CATALYST_REGEX_RULES: List[Tuple[str, re.Pattern[str], float]] = [
    ("regulatory_risk", re.compile(
        r"\b(observations?\s+from\s+usfda|usfda\s+(observations?|warning\s+letter|import\s+alert|oai|action|refuses?|rejects?)|"
        r"form\s*483|sebi\s+(order|notice|ban|penalty|fine|bars?|probe)|"
        r"tax\s+demand|penalty|fraud|scam|default(?:s|ed|ing)?|insolvency|nclt|"
        r"downgrad(?:e|ed|es|ing))\b", re.I
    ), -3.5),
    ("earnings_miss", re.compile(
        r"\b(miss(?:es|ed)?\s+estimates?|profit\s+(falls?|drops?|slumps?|declines?|plunges?)|"
        r"pat\s+(falls?|drops?|slumps?|declines?)|net\s+loss|loss\s+(widens?|swells?|expands?|jumps?)|"
        r"revenue\s+(falls?|drops?|declines?)|margin\s+pressure|cuts?\s+guidance|guidance\s+cut|"
        r"issues?\s+underlying.{0,25}earnings|concerns?\s+over.{0,20}earnings)\b", re.I
    ), -3.2),
    ("governance_risk", re.compile(
        r"\b(auditor\s+resigns?|cfo\s+resigns?|ceo\s+resigns?|md\s+resigns?|"
        r"promoters?\s+sell\w*|stake\s+sale|pledge\s+invoked|high\s+pledge|qip|dilution)\b", re.I
    ), -2.5),
    ("regulatory_approval", re.compile(
        r"\b(final\s+usfda\s+approval|tentative\s+usfda\s+approval|usfda\s+approv(?:es|al)|"
        r"secures?\s+vai|gets?\s+vai|eir\s+from\s+usfda|zero\s+observations?|no\s+observations?)\b", re.I
    ), +2.5),
    ("earnings_beat", re.compile(
        r"\b(beat(?:s|ing)?\s+estimates?|exceed(?:s|ed)?\s+expectations?|"
        r"record\b.{0,22}\b(profit|revenue|ebitda|sales)|"
        r"(net\s+profit|pat)\s+(jumps?|surges?|rises?|soars?|doubles?)|"
        r"profit\s+(jumps?|surges?|rises?|soars?)|margins?\s+expand(?:s|ed)?|"
        r"rais(?:es|ed)\s+guidance|strong\s+q[1-4]\s+(earnings|results|profit))\b", re.I
    ), +3.0),
    ("order_growth", re.compile(
        r"\b(order\s+win|wins?\s+order|bagged?\s+order|mega\s+deal|capex\s+plan|"
        r"capacity\s+expansion|new\s+contract|buys?\s+\w+\s+firm|acquisition|acquires?)\b", re.I
    ), +2.0),
    ("capital_return", re.compile(
        r"\b(buyback|interim\s+dividend|dividend\s+declared|dividend\s+hike|special\s+dividend|"
        r"bonus\s+issue|stock\s+split|rating\s+upgrade|upgrades?\s+rating|raises?\s+target)\b", re.I
    ), +1.5),
]

STOP_NAME_WORDS = {"ltd", "limited", "india", "indian", "the", "of", "and", "company", "corp", "corporation", "industries", "holdings", "enterprises"}

def _r2(v: Optional[float]) -> Optional[float]:
    if v is None:
        return None
    try:
        fv = float(v)
        return round(fv, 2) if math.isfinite(fv) else None
    except Exception:
        return None

def _clean_text(s: str) -> str:
    s = re.sub(r"<[^>]+>", " ", s or "")
    s = html.unescape(s)
    return re.sub(r"\s+", " ", s).strip()

def _is_relevant_to_company(title: str, symbol: str, company_name: str) -> bool:
    low = title.lower()
    if re.search(rf"\b{re.escape(symbol.lower())}\b", low):
        return True
    tokens = [t for t in re.findall(r"[a-z]{3,}", company_name.lower()) if t not in STOP_NAME_WORDS]
    return any(re.search(rf"\b{re.escape(t)}", low) for t in tokens[:2]) if tokens else True

def score_headline_catalyst(title: str) -> Tuple[Optional[str], float]:
    for tag, rx, pts in CATALYST_REGEX_RULES:
        m = rx.search(title)
        if m:
            # Negation guard within 24 chars before matched phrase (only skip/damp if not already a clean approval phrase)
            before = title[max(0, m.start() - 26): m.start()].lower()
            if tag not in ("regulatory_approval",) and re.search(r"\b(no|not|without|avoids?|cleared?|resolves?)\s*$", before.strip()):
                return tag, round(-pts * 0.35, 2)
            return tag, pts
    return None, 0.0

def fetch_company_fundamental_news(symbol: str, company_name: str, limit: int = 8) -> Dict[str, Any]:
    clean_name = re.sub(r"\s+(Ltd\.?|Limited)$", "", company_name, flags=re.I).strip()
    q = f'"{clean_name}" OR {symbol} NSE (results OR profit OR earnings OR order OR guidance OR SEBI OR USFDA OR dividend OR debt)'
    url = f"https://news.google.com/rss/search?q={urllib.parse.quote(q)}&hl=en-IN&gl=IN&ceid=IN:en"
    articles: List[Dict[str, Any]] = []
    seen = set()
    try:
        r = requests.get(url, headers=HEADERS, timeout=8)
        if r.status_code == 200 and r.text:
            root = ET.fromstring(r.content)
            for item in root.findall(".//item")[: limit * 4]:
                title = _clean_text(item.findtext("title") or "")
                pub = _clean_text(item.findtext("pubDate") or "")
                link = (item.findtext("link") or "").strip()
                src_el = item.find("source")
                source = _clean_text(src_el.text if src_el is not None and src_el.text else "Google News")
                norm = " ".join(re.findall(r"[a-z0-9]+", title.lower())[:8])
                if not title or norm in seen:
                    continue
                if NOISE_PATTERNS.search(title):
                    continue
                if not _is_relevant_to_company(title, symbol, company_name):
                    continue
                seen.add(norm)
                tag, impact = score_headline_catalyst(title)
                articles.append({
                    "headline": title,
                    "source": source,
                    "published_at": pub[:16],
                    "url": link,
                    "tag": tag or "General",
                    "impact": impact,
                })
                if len(articles) >= limit:
                    break
    except Exception:
        pass

    # Deduplicate by category: keep only the SINGLE strongest hit per category (stops 5x bonus/split spam!)
    cat_best: Dict[str, Tuple[float, str]] = {}
    for a in articles:
        tag = a["tag"]
        imp = float(a["impact"])
        if tag == "General" or imp == 0:
            continue
        prev = cat_best.get(tag)
        if prev is None or abs(imp) > abs(prev[0]):
            cat_best[tag] = (imp, f"{a['headline'][:90]} ({a['source']})")

    bull_cats = [(t, v) for t, v in cat_best.items() if v[0] > 0]
    bear_cats = [(t, v) for t, v in cat_best.items() if v[0] < 0]
    has_conflict = bool(bull_cats and bear_cats)

    # Diminishing returns: primary + 0.45 * secondary
    pos_sorted = sorted([v[0] for _, v in bull_cats], reverse=True)
    neg_sorted = sorted([v[0] for _, v in bear_cats])
    pos_sum = (pos_sorted[0] + 0.45 * sum(pos_sorted[1:])) if pos_sorted else 0.0
    neg_sum = (neg_sorted[0] + 0.45 * sum(neg_sorted[1:])) if neg_sorted else 0.0
    raw_delta = pos_sum + neg_sum
    if has_conflict:
        raw_delta *= 0.65

    # Honest lexicon clamp [-5.0, +5.0]
    catalyst_delta = max(-5.0, min(5.0, round(raw_delta, 2)))
    tags = sorted(cat_best.keys())
    if has_conflict:
        tags.append("mixed_catalysts")

    return {
        "articles": articles,
        "catalyst_score_delta": catalyst_delta,
        "catalyst_tags": tags,
        "has_conflict": has_conflict,
        "bull_catalysts": [v[1] for _, v in bull_cats][:3],
        "bear_catalysts": [v[1] for _, v in bear_cats][:3],
    }

def fetch_published_financials(symbol: str, fmp_key: str = "", av_key: str = "") -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "source": "UNAVAILABLE",
        "period": None,
        "ocf_to_pat": None,
        "fcf_cr": None,
        "interest_coverage": None,
        "net_debt_to_ebitda": None,
        "rev_yoy_pct": None,
        "pat_yoy_pct": None,
        "op_margin_delta_bps": None,
        "eps_surprise_pct": None,
        "latest_quarter_reported": None,
        "quality_flags": [],
        "red_flags": [],
    }

    if fmp_key:
        try:
            k = urllib.parse.quote(fmp_key)
            base = "https://financialmodelingprep.com/stable"
            inc_r = requests.get(f"{base}/income-statement?symbol={symbol}.NS&period=annual&limit=2&apikey={k}", timeout=9)
            cf_r = requests.get(f"{base}/cash-flow-statement?symbol={symbol}.NS&period=annual&limit=2&apikey={k}", timeout=9)
            bs_r = requests.get(f"{base}/balance-sheet-statement?symbol={symbol}.NS&period=annual&limit=2&apikey={k}", timeout=9)
            inc = inc_r.json() if inc_r.status_code == 200 else []
            cf = cf_r.json() if cf_r.status_code == 200 else []
            bs = bs_r.json() if bs_r.status_code == 200 else []
            if isinstance(inc, list) and len(inc) >= 1:
                i0 = inc[0]
                i1 = inc[1] if len(inc) >= 2 else None
                c0 = cf[0] if isinstance(cf, list) and len(cf) >= 1 else {}
                b0 = bs[0] if isinstance(bs, list) and len(bs) >= 1 else {}

                rev0 = float(i0.get("revenue") or 0)
                pat0 = float(i0.get("netIncome") or 0)
                op0 = float(i0.get("operatingIncome") or 0)
                ebitda0 = float(i0.get("ebitda") or 0)
                int_exp = abs(float(i0.get("interestExpense") or 0))
                ocf0 = float(c0.get("operatingCashFlow") or 0)
                fcf0 = float(c0.get("freeCashFlow") or 0)
                net_debt = float(b0.get("netDebt") or 0)

                out["source"] = "FMP_STATEMENTS"
                out["period"] = i0.get("date") or i0.get("fiscalYear")
                out["fcf_cr"] = _r2(fcf0 / 1e7) if fcf0 else None
                if pat0 > 0 and ocf0 != 0:
                    ratio = ocf0 / pat0
                    out["ocf_to_pat"] = _r2(ratio)
                    if ratio >= 0.9:
                        out["quality_flags"].append(f"Strong cash conversion (OCF/PAT {ratio:.2f}x)")
                    elif ratio < 0.5:
                        out["red_flags"].append(f"Weak cash conversion (OCF/PAT {ratio:.2f}x — verify receivables)")
                if fcf0 > 0:
                    out["quality_flags"].append(f"Positive FCF (₹{fcf0/1e7:.0f} Cr)")
                elif fcf0 < 0:
                    out["red_flags"].append(f"Negative Free Cash Flow (₹{fcf0/1e7:.0f} Cr)")
                if int_exp > 0 and op0 != 0:
                    ic = op0 / int_exp
                    out["interest_coverage"] = _r2(ic)
                    if ic < 2.5:
                        out["red_flags"].append(f"Low interest coverage ({ic:.1f}x)")
                if ebitda0 > 0:
                    nd_e = net_debt / ebitda0
                    out["net_debt_to_ebitda"] = _r2(nd_e)
                    if nd_e > 3.5:
                        out["red_flags"].append(f"High leverage (Net Debt/EBITDA {nd_e:.1f}x)")
                if i1:
                    rev1 = float(i1.get("revenue") or 0)
                    pat1 = float(i1.get("netIncome") or 0)
                    op1 = float(i1.get("operatingIncome") or 0)
                    if rev1 > 0:
                        out["rev_yoy_pct"] = _r2(((rev0 - rev1) / rev1) * 100)
                    if pat1 > 0:
                        out["pat_yoy_pct"] = _r2(((pat0 - pat1) / pat1) * 100)
                    if rev0 > 0 and rev1 > 0:
                        out["op_margin_delta_bps"] = round((op0 / rev0 - op1 / rev1) * 10000)
        except Exception:
            pass

    if av_key and out["eps_surprise_pct"] is None:
        try:
            r = requests.get(
                f"https://www.alphavantage.co/query?function=EARNINGS&symbol={symbol}.BSE&apikey={urllib.parse.quote(av_key)}",
                timeout=9,
            )
            if r.status_code == 200:
                q_list = r.json().get("quarterlyEarnings") or []
                if q_list:
                    latest_q = q_list[0]
                    out["latest_quarter_reported"] = latest_q.get("reportedDate") or latest_q.get("fiscalDateEnding")
                    surp = latest_q.get("surprisePercentage")
                    if surp not in (None, "None", ""):
                        sp = float(surp)
                        out["eps_surprise_pct"] = _r2(sp)
                        if out["source"] == "UNAVAILABLE":
                            out["source"] = "ALPHA_VANTAGE_EARNINGS"
                        if sp >= 5:
                            out["quality_flags"].append(f"Quarterly EPS beat (+{sp:.1f}% vs est.)")
                        elif sp <= -5:
                            out["red_flags"].append(f"Quarterly EPS miss ({sp:.1f}% vs est.)")
        except Exception:
            pass

    return out

def synthesize_with_llm(
    symbol: str,
    news_headlines: List[str],
    fin_summary: Dict[str, Any],
    gemini_key: str = "",
    openai_key: str = "",
) -> Optional[Dict[str, Any]]:
    if not news_headlines or (not gemini_key and not openai_key):
        return None
    prompt = (
        f"You are an Indian equity research analyst reviewing {symbol}.\n"
        f"PUBLISHED FINANCIAL METRICS: {json.dumps(fin_summary)}\n"
        f"RECENT COMPANY NEWS:\n" + "\n".join(f"- {h}" for h in news_headlines[:8]) + "\n\n"
        "Return ONLY valid JSON with keys: "
        '{"catalyst_delta": float (-10 to +10), "earnings_bias": "BEAT"|"INLINE"|"MISS"|"UNKNOWN", '
        '"summary": "2 concise sentences synthesizing news + published financials", '
        '"red_flags": ["..."], "growth_drivers": ["..."]}'
    )
    try:
        raw = ""
        if gemini_key:
            r = requests.post(
                f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key={urllib.parse.quote(gemini_key)}",
                json={"contents": [{"parts": [{"text": prompt}]}], "generationConfig": {"temperature": 0.1}},
                timeout=14,
            )
            if r.status_code == 200:
                raw = r.json()["candidates"][0]["content"]["parts"][0]["text"]
        elif openai_key:
            r = requests.post(
                "https://api.openai.com/v1/chat/completions",
                headers={"Authorization": f"Bearer {openai_key}"},
                json={"model": "gpt-4o-mini", "messages": [{"role": "user", "content": prompt}], "temperature": 0.1},
                timeout=14,
            )
            if r.status_code == 200:
                raw = r.json()["choices"][0]["message"]["content"]
        m = re.search(r"\{[\s\S]*\}", raw)
        if m:
            parsed = json.loads(m.group(0))
            if isinstance(parsed, dict):
                return parsed
    except Exception:
        pass
    return None

def try_nse_filing_metadata(session: requests.Session, symbol: str) -> Optional[Dict[str, str]]:
    try:
        r = session.get(
            f"https://www.nseindia.com/api/corporates-financial-results?index=equities&symbol={symbol}&period=Quarterly",
            timeout=6,
        )
        if r.status_code != 200:
            return None
        rows = r.json()
        if not isinstance(rows, list) or not rows:
            return None
        cons = [x for x in rows if x.get("consolidated") == "Consolidated"]
        pick = (cons or rows)[0]
        return {
            "period_end": str(pick.get("toDate") or ""),
            "filing_date": str(pick.get("filingDate") or ""),
            "consolidated": str(pick.get("consolidated") or ""),
            "audited": str(pick.get("audited") or ""),
            "xbrl_url": str(pick.get("xbrl") or ""),
        }
    except Exception:
        return None

def enrich_symbol(symbol: str, name: str, nse_session: Optional[requests.Session] = None) -> Dict[str, Any]:
    fmp_key = os.getenv("FMP_API_KEY", "").strip()
    av_key = os.getenv("ALPHA_VANTAGE_API_KEY", "").strip()
    gem_key = os.getenv("GEMINI_API_KEY", "").strip()
    oai_key = os.getenv("OPENAI_API_KEY", "").strip()

    news = fetch_company_fundamental_news(symbol, name, limit=8)
    fin = fetch_published_financials(symbol, fmp_key=fmp_key, av_key=av_key)
    nse_meta = try_nse_filing_metadata(nse_session, symbol) if nse_session else None

    llm_out = synthesize_with_llm(
        symbol,
        [a["headline"] for a in news["articles"]],
        fin,
        gemini_key=gem_key,
        openai_key=oai_key,
    )

    catalyst_delta = news["catalyst_score_delta"]
    has_fin_or_llm = bool(llm_out or fin["source"] != "UNAVAILABLE")
    if fin["ocf_to_pat"] is not None:
        catalyst_delta += 2.0 if fin["ocf_to_pat"] >= 0.9 else -2.5 if fin["ocf_to_pat"] < 0.5 else 0.0
    if fin["eps_surprise_pct"] is not None:
        catalyst_delta += 2.5 if fin["eps_surprise_pct"] >= 5 else -3.0 if fin["eps_surprise_pct"] <= -5 else 0.0
    if llm_out and isinstance(llm_out.get("catalyst_delta"), (int, float)):
        catalyst_delta = 0.35 * catalyst_delta + 0.65 * max(-10.0, min(10.0, float(llm_out["catalyst_delta"])))
    clamp = 12.0 if has_fin_or_llm else 5.0
    catalyst_delta = max(-clamp, min(clamp, round(catalyst_delta, 2)))

    return {
        "symbol": symbol,
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "news": news,
        "published_financials": fin,
        "nse_filing": nse_meta,
        "catalyst_delta": catalyst_delta,
        "llm_synthesis": llm_out,
    }
