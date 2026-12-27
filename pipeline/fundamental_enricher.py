#!/usr/bin/env python3
"""
Fundamental News & Published Financials Enricher for ArthaAI Nightly Pipeline.
Zero fabrication, zero WAF bypasses:
  1. Company-specific Google News RSS (zero-key, reliable) -> Fundamental Catalyst Score (-10..+10).
  2. Published Financial Statements via FMP Stable API (optional FMP_API_KEY env var):
       income-statement, balance-sheet-statement, cash-flow-statement -> OCF/PAT, FCF, Interest Cov, YoY growth.
  3. Alpha Vantage quarterly EPS surprise vs estimates (optional ALPHA_VANTAGE_API_KEY env var).
  4. Optional structured LLM synthesis (GEMINI_API_KEY / OPENAI_API_KEY) on actual news + statement metrics.
  5. Best-effort official NSE quarterly filing metadata (gracefully skipped if NSE returns 403/timeout).
"""
from __future__ import annotations

import html
import json
import math
import os
import re
import time
import urllib.parse
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import requests

HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; ArthaAI-Research/3.1)"}

CATALYST_RULES = [
    ("earnings_beat", ["beats estimates", "record profit", "profit jumps", "profit surges", "pat rises", "net profit up", "strong q", "revenue jumps", "margin expands", "raises guidance"], +3.5),
    ("order_growth", ["order win", "wins order", "bagged order", "mega deal", "capex plan", "capacity expansion", "new contract", "strategic partnership", "acquisition"], +2.5),
    ("capital_return", ["dividend", "buyback", "bonus issue", "upgraded rating", "rating upgrade", "upgrade", "outperform"], +2.0),
    ("earnings_miss", ["misses estimates", "profit falls", "profit drops", "pat falls", "net loss", "loss widens", "weak q", "revenue falls", "margin pressure", "cuts guidance", "guidance cut"], -3.8),
    ("regulatory_risk", ["usfda", "form 483", "sebi order", "sebi notice", "penalty", "fine", "ban", "tax demand", "raid", "investigation", "fraud", "default", "downgrade", "downgraded"], -4.5),
    ("governance_risk", ["auditor resigns", "cfo resigns", "ceo resigns", "pledge", "qip", "dilution", "promoters sell", "stake sale", "insider"], -3.2),
]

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

def fetch_company_fundamental_news(symbol: str, company_name: str, limit: int = 8) -> Dict[str, Any]:
    clean_name = re.sub(r"\s+(Ltd\.?|Limited)$", "", company_name, flags=re.I).strip()
    q = f'"{clean_name}" OR {symbol} NSE (results OR profit OR earnings OR order OR guidance OR SEBI OR USFDA OR dividend OR debt)'
    url = f"https://news.google.com/rss/search?q={urllib.parse.quote(q)}&hl=en-IN&gl=IN&ceid=IN:en"
    articles: List[Dict[str, str]] = []
    seen = set()
    try:
        r = requests.get(url, headers=HEADERS, timeout=8)
        if r.status_code == 200 and r.text:
            root = ET.fromstring(r.content)
            for item in root.findall(".//item")[: limit * 2]:
                title = _clean_text(item.findtext("title") or "")
                pub = _clean_text(item.findtext("pubDate") or "")
                link = (item.findtext("link") or "").strip()
                src_el = item.find("source")
                source = _clean_text(src_el.text if src_el is not None and src_el.text else "Google News")
                norm = " ".join(re.findall(r"[a-z0-9]+", title.lower())[:8])
                if not title or norm in seen:
                    continue
                if re.search(r"share price today|stock price today|live nse:|stock price & chart|share price, stock price", title, flags=re.I):
                    continue
                seen.add(norm)
                articles.append({
                    "headline": title,
                    "source": source,
                    "published_at": pub[:16],
                    "url": link,
                })
                if len(articles) >= limit:
                    break
    except Exception:
        pass

    # Deterministic catalyst scoring on matched company news
    catalyst_delta = 0.0
    tags: List[str] = []
    bull_hits: List[str] = []
    bear_hits: List[str] = []
    for a in articles:
        low = a["headline"].lower()
        if re.search(r"\brecord\b.{0,24}\b(profit|revenue|ebitda|sales)\b", low):
            catalyst_delta += 3.5
            tags.append("earnings_beat")
            bull_hits.append(f"{a['headline'][:90]} ({a['source']})")
            continue
        for tag, phrases, delta in CATALYST_RULES:
            if any(p in low for p in phrases):
                # Simple negation guard
                negated = bool(re.search(r"\b(no|not|without|avoids|cleared|resolves)\b.{0,22}(" + "|".join(re.escape(p) for p in phrases[:4]) + r")", low))
                eff = -delta * 0.4 if negated else delta
                catalyst_delta += eff
                tags.append(tag)
                if eff > 0:
                    bull_hits.append(f"{a['headline'][:90]} ({a['source']})")
                else:
                    bear_hits.append(f"{a['headline'][:90]} ({a['source']})")
                break

    catalyst_delta = max(-10.0, min(10.0, round(catalyst_delta, 2)))
    return {
        "articles": articles,
        "catalyst_score_delta": catalyst_delta,
        "catalyst_tags": sorted(set(tags)),
        "bull_catalysts": bull_hits[:3],
        "bear_catalysts": bear_hits[:3],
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

    # 1. FMP Stable API: Real published quarterly/annual statements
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
                        m0 = op0 / rev0
                        m1 = op1 / rev1
                        out["op_margin_delta_bps"] = round((m0 - m1) * 10000)
        except Exception:
            pass

    # 2. Alpha Vantage EARNINGS fallback for real quarterly EPS surprise vs estimates!
    if av_key and out["eps_surprise_pct"] is None:
        try:
            r = requests.get(
                f"https://www.alphavantage.co/query?function=EARNINGS&symbol={symbol}.BSE&apikey={urllib.parse.quote(av_key)}",
                timeout=9,
            )
            if r.status_code == 200:
                j = r.json()
                q_list = j.get("quarterlyEarnings") or []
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
    """Best-effort official NSE filing date & audited/consolidated status (gracefully skips if blocked)."""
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
    # Fold published financial quality flags directly into Fundamental News/Quality delta
    if fin["ocf_to_pat"] is not None:
        catalyst_delta += 2.0 if fin["ocf_to_pat"] >= 0.9 else -2.5 if fin["ocf_to_pat"] < 0.5 else 0.0
    if fin["eps_surprise_pct"] is not None:
        catalyst_delta += 2.5 if fin["eps_surprise_pct"] >= 5 else -3.0 if fin["eps_surprise_pct"] <= -5 else 0.0
    if llm_out and isinstance(llm_out.get("catalyst_delta"), (int, float)):
        catalyst_delta = 0.5 * catalyst_delta + 0.5 * max(-10.0, min(10.0, float(llm_out["catalyst_delta"])))
    catalyst_delta = max(-12.0, min(12.0, round(catalyst_delta, 2)))

    return {
        "symbol": symbol,
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "news": news,
        "published_financials": fin,
        "nse_filing": nse_meta,
        "catalyst_delta": catalyst_delta,
        "llm_synthesis": llm_out,
    }
