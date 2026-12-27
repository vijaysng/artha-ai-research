#!/usr/bin/env python3
"""
ArthaAI Nightly Quantitative Pipeline (Zero-Server, ₹0/month via GitHub Actions).
- Fetches official NIFTY 50/NEXT 50/MIDCAP 150/SMALLCAP 250 constituents (niftyindices.com).
- Fetches live macro regime (^INDIAVIX, USD/INR, Brent Crude, US 10Y) & 2y-5y OHLCV from Yahoo Finance.
- Computes cross-sectional factors + weekly trend + 20d ADTV (INR Cr) across all ~496 EQ stocks.
- Runs NON-OVERLAPPING Spearman Rank IC calibration (21d & 63d forward returns) with t-statistics.
- Drops noise factors (|t| < 0.75) and outputs IC-weighted percentile scores (0-100).
- Maintains a zero-hindsight forward paper-trade ledger (data/forward_ledger.json).
- Emits data/snapshot.json for instant (<1s) download by the ArthaAI Android APK.
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
import requests
from scipy.stats import spearmanr

from fundamental_enricher import batch_apply_llm_synthesis, enrich_symbol

HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; ArthaAI-Quant/3.1)"}
ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"

INDEX_URLS = [
    ("NIFTY50", "https://www.niftyindices.com/IndexConstituent/ind_nifty50list.csv"),
    ("NEXT50", "https://www.niftyindices.com/IndexConstituent/ind_niftynext50list.csv"),
    ("MIDCAP150", "https://www.niftyindices.com/IndexConstituent/ind_niftymidcap150list.csv"),
    ("SMALLCAP250", "https://www.niftyindices.com/IndexConstituent/ind_niftysmallcap250list.csv"),
]

SECTOR_MAP = {
    "Financial Services": "Banking & Financial Services",
    "Information Technology": "Information Technology",
    "Oil Gas & Consumable Fuels": "Oil, Gas & Energy",
    "Fast Moving Consumer Goods": "FMCG",
    "Automobile and Auto Components": "Automobile",
    "Healthcare": "Healthcare & Pharma",
    "Construction Materials": "Cement & Construction Materials",
    "Power": "Power & Utilities",
    "Consumer Durables": "Consumer Durables & Retail",
    "Capital Goods": "Capital Goods & Engineering",
    "Construction": "Infrastructure & Engineering",
    "Realty": "Real Estate",
    "Services": "Logistics & Services",
    "Media Entertainment & Publication": "Media & Entertainment",
}

def r2(v: float) -> float:
    return round(float(v), 2) if v is not None and math.isfinite(float(v)) else 0.0

def fetch_constituents() -> List[Dict[str, str]]:
    out: List[Dict[str, str]] = []
    seen = set()
    for bucket, url in INDEX_URLS:
        r = requests.get(url, headers=HEADERS, timeout=15)
        r.raise_for_status()
        reader = csv.DictReader(io.StringIO(r.content.decode("utf-8-sig")))
        for row in reader:
            sym = row["Symbol"].strip().upper()
            if sym in seen or row.get("Series", "EQ").strip() != "EQ":
                continue
            seen.add(sym)
            ind = row["Industry"].strip()
            out.append({
                "symbol": sym,
                "name": row["Company Name"].strip(),
                "sector": SECTOR_MAP.get(ind, ind),
                "cap_bucket": bucket,
                "isin": row.get("ISIN Code", "").strip(),
            })
    return out

def fetch_yahoo_df(ticker: str, rng: str = "5y") -> Optional[pd.DataFrame]:
    try:
        r = requests.get(
            f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}?range={rng}&interval=1d",
            headers=HEADERS,
            timeout=10,
        )
        if r.status_code != 200:
            return None
        res = r.json().get("chart", {}).get("result", [None])[0]
        if not res or "timestamp" not in res:
            return None
        q = res["indicators"]["quote"][0]
        dates = [datetime.fromtimestamp(t, tz=timezone.utc).strftime("%Y-%m-%d") for t in res["timestamp"]]
        df = pd.DataFrame({
            "date": dates,
            "open": q.get("open"),
            "high": q.get("high"),
            "low": q.get("low"),
            "close": q.get("close"),
            "volume": q.get("volume"),
        }).dropna(subset=["close"])
        df = df[df["close"] > 0].drop_duplicates(subset=["date"], keep="last").reset_index(drop=True)
        df["volume"] = df["volume"].fillna(0.0)
        return df if len(df) >= 120 else None
    except Exception:
        return None

def fetch_macro() -> Dict[str, Any]:
    def last_px(sym: str) -> Optional[float]:
        try:
            r = requests.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}?range=5d&interval=1d", headers=HEADERS, timeout=8)
            if r.status_code != 200:
                return None
            px = r.json()["chart"]["result"][0]["meta"].get("regularMarketPrice")
            return r2(px) if px is not None else None
        except Exception:
            return None

    vix = last_px("^INDIAVIX")
    fx = last_px("INR=X")
    brent = last_px("BZ=F")
    us10y = last_px("^TNX")
    stress = 0
    notes: List[str] = []
    if vix is not None:
        if vix >= 22:
            stress += 2
            notes.append(f"Elevated India VIX ({vix}) — tighten stop-losses.")
        elif vix >= 16:
            stress += 1
            notes.append(f"Moderate volatility (VIX {vix}).")
        else:
            notes.append(f"Calm volatility regime (VIX {vix}).")
    if brent is not None and brent >= 90:
        stress += 1
        notes.append(f"High Brent Crude (${brent}/bbl) — margin/inflation headwind.")
    if us10y is not None and us10y >= 4.75:
        stress += 1
        notes.append(f"High US 10Y yield ({us10y}%) — FII flow pressure risk.")
    if fx is not None and fx >= 90:
        notes.append(f"USD/INR at ₹{fx} — monitor importer vs IT/pharma tailwinds.")
    regime = "RISK_OFF" if stress >= 3 else "NEUTRAL" if stress == 2 else "RISK_ON"
    return {
        "regime": regime,
        "india_vix": vix,
        "usd_inr": fx,
        "brent_usd": brent,
        "us_10y_pct": us10y,
        "risk_notes": notes,
        "as_of": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
    }

def compute_rsi_series(close: pd.Series, period: int = 14) -> pd.Series:
    delta = close.diff()
    gain = delta.clip(lower=0).ewm(alpha=1 / period, adjust=False).mean()
    loss = (-delta.clip(upper=0)).ewm(alpha=1 / period, adjust=False).mean()
    rs = gain / loss.replace(0, np.nan)
    return (100 - 100 / (1 + rs)).fillna(50.0)

def compute_features(df: pd.DataFrame) -> pd.DataFrame:
    c = df["close"]
    v = df["volume"]
    out = pd.DataFrame(index=df.index)
    out["date"] = df["date"]
    out["close"] = c
    out["ret_1m"] = c.pct_change(21)
    out["ret_3m"] = c.pct_change(63)
    out["mom_6m_skip1m"] = c.shift(21) / c.shift(126) - 1.0
    sma20 = c.rolling(20).mean()
    sma50 = c.rolling(50).mean()
    sma200 = c.rolling(200).mean()
    out["sma50_ratio"] = c / sma50 - 1.0
    out["sma200_ratio"] = c / sma200 - 1.0
    out["rsi_14"] = compute_rsi_series(c, 14)
    out["vol_60d"] = c.pct_change().rolling(60).std() * math.sqrt(252)
    out["low_vol"] = -out["vol_60d"]
    out["prox_52w_high"] = c / df["high"].rolling(252, min_periods=120).max() - 1.0
    out["rel_vol_20d"] = v / v.rolling(20).mean().replace(0, np.nan)
    out["fwd_21d"] = c.shift(-21) / c - 1.0
    out["fwd_63d"] = c.shift(-63) / c - 1.0
    out["sma20"] = sma20
    out["sma50"] = sma50
    out["sma200"] = sma200
    return out

FACTORS = ["ret_1m", "ret_3m", "mom_6m_skip1m", "sma50_ratio", "sma200_ratio", "rsi_14", "low_vol", "prox_52w_high", "rel_vol_20d"]

def calibrate_ic(panel: pd.DataFrame) -> Tuple[List[Dict[str, Any]], Dict[str, float]]:
    dates = sorted(panel["date"].unique())
    # STRICTLY non-overlapping 21-trading-day sample dates for clean t-stats
    sample_dates_21 = dates[205:-25:21]
    sample_dates_63 = dates[205:-65:63]

    ic_rows: List[Dict[str, Any]] = []
    raw_weights: Dict[str, float] = {}

    for fac in FACTORS:
        ics_21: List[float] = []
        for d in sample_dates_21:
            sub = panel[panel["date"] == d][[fac, "fwd_21d"]].dropna()
            if len(sub) >= 80:
                corr, _ = spearmanr(sub[fac], sub["fwd_21d"])
                if math.isfinite(corr):
                    ics_21.append(float(corr))
        ics_63: List[float] = []
        for d in sample_dates_63:
            sub = panel[panel["date"] == d][[fac, "fwd_63d"]].dropna()
            if len(sub) >= 80:
                corr, _ = spearmanr(sub[fac], sub["fwd_63d"])
                if math.isfinite(corr):
                    ics_63.append(float(corr))

        m21 = float(np.mean(ics_21)) if ics_21 else 0.0
        s21 = float(np.std(ics_21, ddof=1)) if len(ics_21) > 2 else 1.0
        t21 = m21 / (s21 / math.sqrt(len(ics_21))) if s21 > 1e-6 and ics_21 else 0.0
        m63 = float(np.mean(ics_63)) if ics_63 else 0.0
        pos_rate = float(np.mean([x > 0 for x in ics_21])) * 100 if ics_21 else 0.0

        # Keep only statistically informative factors (|t| >= 0.75) with sign awareness
        signed_strength = abs(m21) if abs(t21) >= 0.75 else 0.0
        raw_weights[fac] = math.copysign(signed_strength, m21) if signed_strength > 0 else 0.0

        ic_rows.append({
            "factor": fac,
            "ic_21d": round(m21, 4),
            "ic_63d": round(m63, 4),
            "t_stat_21d": round(t21, 2),
            "samples_21d": len(ics_21),
            "positive_pct": round(pos_rate, 1),
            "active": signed_strength > 0,
            "weight_suggested": 0.0,
        })

    tot_abs = sum(abs(v) for v in raw_weights.values())
    norm_weights: Dict[str, float] = {}
    for row in ic_rows:
        f = row["factor"]
        w = (raw_weights[f] / tot_abs) if tot_abs > 1e-9 else 0.0
        norm_weights[f] = round(w, 4)
        row["weight_suggested"] = round(abs(w), 4)
    ic_rows.sort(key=lambda x: abs(x["t_stat_21d"]), reverse=True)
    return ic_rows, norm_weights

def summarize_stock(meta: Dict[str, str], df: pd.DataFrame, bench_df: pd.DataFrame) -> Dict[str, Any]:
    last = df.iloc[-1]
    prev = df.iloc[-2]
    px = float(last["close"])
    ppx = float(prev["close"])
    chg_pct = ((px - ppx) / ppx) * 100 if ppx > 0 else 0.0

    # 20d ADTV (INR Cr)
    tail20 = df.tail(20)
    adtv_cr = float((tail20["close"] * tail20["volume"]).mean() / 1e7)
    liq = "HIGH" if adtv_cr >= 25 else "MODERATE" if adtv_cr >= 5 else "LOW"

    # Weekly trend (10W vs 20W SMA)
    tmp = df.copy()
    tmp["dt"] = pd.to_datetime(tmp["date"])
    wk = tmp.set_index("dt")["close"].resample("W-FRI").last().dropna()
    wk_trend = "NEUTRAL"
    if len(wk) >= 22:
        ws10 = float(wk.tail(10).mean())
        ws20 = float(wk.tail(20).mean())
        if float(wk.iloc[-1]) > ws10 > ws20:
            wk_trend = "BULLISH"
        elif float(wk.iloc[-1]) < ws10 < ws20:
            wk_trend = "BEARISH"

    # ATR(14)
    tr = pd.concat([
        df["high"] - df["low"],
        (df["high"] - df["close"].shift(1)).abs(),
        (df["low"] - df["close"].shift(1)).abs(),
    ], axis=1).max(axis=1)
    atr14 = float(tr.ewm(alpha=1 / 14, adjust=False).mean().iloc[-1])
    rsi14 = float(compute_rsi_series(df["close"], 14).iloc[-1])
    ann_vol = float(df["close"].pct_change().tail(60).std() * math.sqrt(252))

    # Relative strength vs NIFTY 50
    def ret_n(s: pd.Series, n: int) -> float:
        return ((float(s.iloc[-1]) - float(s.iloc[max(0, len(s) - 1 - n)])) / max(float(s.iloc[max(0, len(s) - 1 - n)]), 1e-6)) * 100

    ex1 = ret_n(df["close"], 21) - ret_n(bench_df["close"], 21)
    ex3 = ret_n(df["close"], 63) - ret_n(bench_df["close"], 63)
    ex6 = ret_n(df["close"], 126) - ret_n(bench_df["close"], 126)
    rs_score = max(5.0, min(98.0, 50.0 + (0.35 * ex1 + 0.4 * ex3 + 0.25 * ex6) * 2.2))

    sma200 = float(df["close"].tail(200).mean()) if len(df) >= 200 else px
    sma50 = float(df["close"].tail(50).mean()) if len(df) >= 50 else px
    trend_regime = "UPTREND" if px > sma50 > sma200 else "DOWNTREND" if px < sma50 < sma200 else "SIDEWAYS"

    sup = float(df["low"].tail(40).min())
    res = float(df["high"].tail(40).max())
    sl = max(min(sup * 0.985, px - 1.6 * atr14), px * 0.87)
    t1 = max(res, px + 2.0 * atr14)
    t2 = max(t1 + 1.5 * atr14, px + 3.4 * atr14)
    rr = max(0.1, (t1 - px) / max(px - sl, px * 0.02))

    # Base TA score (aligned with mobile v3.1 range)
    ta_base = 50.0
    ta_base += 10 if px > sma200 else -10
    ta_base += 6 if px > sma50 else -6
    ta_base += 6 if wk_trend == "BULLISH" else -6 if wk_trend == "BEARISH" else 0
    ta_base += 5 if 50 <= rsi14 <= 68 else -5 if rsi14 < 40 or rsi14 > 76 else 0
    ta_base = max(10.0, min(95.0, ta_base))

    return {
        "symbol": meta["symbol"],
        "name": meta["name"],
        "sector": meta["sector"],
        "cap_bucket": meta["cap_bucket"],
        "last_price": r2(px),
        "prev_close": r2(ppx),
        "day_change_pct": r2(chg_pct),
        "quote_timestamp": str(last["date"]),
        "bars_count": int(len(df)),
        "technical_score": r2(ta_base),
        "relative_strength_score": r2(rs_score),
        "weekly_trend": wk_trend,
        "trend_regime": trend_regime,
        "adtv_cr_20": r2(adtv_cr),
        "liquidity_tier": liq,
        "annualized_volatility": round(ann_vol, 4),
        "atr_14": r2(atr14),
        "rsi_14": r2(rsi14),
        "adx_14": None,
        "cross_signal": "BULLISH_ALIGNMENT" if sma50 > sma200 else "BEARISH_ALIGNMENT",
        "divergence": "NONE",
        "structure": trend_regime,
        "support_1": r2(sup),
        "resistance_1": r2(res),
        "positive_factors": [f for f in [
            f"Above 200-DMA (₹{r2(sma200)})" if px > sma200 else "",
            "Weekly trend bullish" if wk_trend == "BULLISH" else "",
            f"RS(3M) {r2(ex3):+}% vs NIFTY" if ex3 > 3 else "",
        ] if f],
        "negative_factors": [f for f in [
            f"Below 200-DMA (₹{r2(sma200)})" if px < sma200 else "",
            f"Low liquidity (₹{r2(adtv_cr)} Cr/d)" if liq == "LOW" else "",
        ] if f],
        "entry_low": r2(max(px - 0.65 * atr14, sup * 1.005)),
        "entry_high": r2(px + 0.25 * atr14),
        "target_1": r2(t1),
        "target_2": r2(t2),
        "stop_loss": r2(sl),
        "upside_pct": r2(((t1 - px) / max(px, 1)) * 100),
        "downside_pct": r2(((px - sl) / max(px, 1)) * 100),
        "risk_reward_ratio": r2(rr),
        "fetched_at": datetime.now(timezone.utc).isoformat(),
    }

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--range", default="5y", choices=["2y", "5y"])
    parser.add_argument("--workers", type=int, default=12)
    parser.add_argument("--enrich", type=int, default=0, help="Number of top picks to enrich with company news + published financials")
    args = parser.parse_args()

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    print("Fetching official NIFTY 500 constituent lists...")
    universe = fetch_constituents()
    print(f"Loaded {len(universe)} unique EQ constituents.")

    print("Fetching macro regime & NIFTY 50 benchmark...")
    macro = fetch_macro()
    bench_df = fetch_yahoo_df("^NSEI", args.range)
    if bench_df is None:
        raise RuntimeError("Failed to fetch ^NSEI benchmark from Yahoo Finance.")

    print(f"Downloading {args.range} OHLCV for {len(universe)} stocks ({args.workers} workers)...")
    frames: Dict[str, pd.DataFrame] = {}
    meta_map = {u["symbol"]: u for u in universe}
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = {pool.submit(fetch_yahoo_df, f"{u['symbol']}.NS", args.range): u["symbol"] for u in universe}
        for fut in as_completed(futs):
            sym = futs[fut]
            df = fut.result()
            if df is not None:
                frames[sym] = df

    print(f"Fetched {len(frames)}/{len(universe)} stocks in {time.time() - t0:.1f}s.")

    # Compute factor panel for IC calibration
    panel_parts: List[pd.DataFrame] = []
    latest_rows: List[Dict[str, Any]] = []
    summaries: Dict[str, Dict[str, Any]] = {}

    for sym, df in frames.items():
        feat = compute_features(df)
        feat["symbol"] = sym
        panel_parts.append(feat[["date", "symbol", *FACTORS, "fwd_21d", "fwd_63d"]])
        latest = feat.iloc[-1].to_dict()
        latest["symbol"] = sym
        latest_rows.append(latest)
        summaries[sym] = summarize_stock(meta_map[sym], df, bench_df)

    panel = pd.concat(panel_parts, ignore_index=True)
    print(f"Running non-overlapping Rank IC calibration on {len(panel):,} stock-days...")
    ic_rows, norm_weights = calibrate_ic(panel)

    # Cross-sectional percentile IC-weighted composite score (0-100)
    latest_df = pd.DataFrame(latest_rows).set_index("symbol")
    composite = pd.Series(0.0, index=latest_df.index)
    for fac, w in norm_weights.items():
        if w == 0:
            continue
        pct_rank = latest_df[fac].rank(pct=True).fillna(0.5)
        composite += (pct_rank if w > 0 else 1.0 - pct_rank) * abs(w)
    ic_scores = (composite * 100.0).clip(0, 100).round(2)

    core_scores: Dict[str, Dict[str, float]] = {}
    extended_picks: List[Dict[str, Any]] = []
    for sym, s in summaries.items():
        sc = float(ic_scores.get(sym, s["technical_score"]))
        core_scores[sym] = {"ic_adj_score": sc, "technical_score": s["technical_score"]}
        if s["cap_bucket"] != "NIFTY50":
            extended_picks.append(s)

    # Update forward paper-trade ledger (strictly zero-hindsight!)
    ledger_path = DATA_DIR / "forward_ledger.json"
    ledger: List[Dict[str, Any]] = []
    if ledger_path.exists():
        try:
            ledger = json.loads(ledger_path.read_text())
        except Exception:
            ledger = []

    today = str(bench_df.iloc[-1]["date"])
    nifty_now = float(bench_df.iloc[-1]["close"])
    if not any(x.get("date") == today for x in ledger):
        ranked_all = sorted(summaries.values(), key=lambda x: ic_scores.get(x["symbol"], 0), reverse=True)
        for pick in ranked_all[:10]:
            if pick["liquidity_tier"] == "LOW":
                continue
            ledger.insert(0, {
                "date": today,
                "symbol": pick["symbol"],
                "cap_bucket": pick["cap_bucket"],
                "ic_score": float(ic_scores.get(pick["symbol"], 0)),
                "entry_price": pick["last_price"],
                "nifty_entry": r2(nifty_now),
                "target_1": pick["target_1"],
                "stop_loss": pick["stop_loss"],
            })
        ledger = ledger[:500]
    ledger_path.write_text(json.dumps(ledger, indent=2))

    # Grade existing forward picks
    excess_list = []
    for row in ledger:
        cur = summaries.get(row["symbol"], {}).get("last_price")
        if cur and row["entry_price"] > 0 and row["nifty_entry"] > 0:
            s_ret = ((cur - row["entry_price"]) / row["entry_price"]) * 100
            b_ret = ((nifty_now - row["nifty_entry"]) / row["nifty_entry"]) * 100
            excess_list.append(s_ret - b_ret)

    # Optional Fundamental Enrichment: company-specific catalyst news + published financial statements + NSE metadata
    fundamental_enrichments: Dict[str, Any] = {}
    if args.enrich > 0:
        top_syms = list(ic_scores.sort_values(ascending=False).head(args.enrich).index)
        print(f"Enriching top {len(top_syms)} picks with company news & published financials...")
        nse_sess = requests.Session()
        nse_sess.headers.update({
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
            "Accept": "application/json, text/plain, */*",
        })
        try:
            nse_sess.get("https://www.nseindia.com", timeout=6)
        except Exception:
            nse_sess = None
        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = {pool.submit(enrich_symbol, sym, meta_map[sym]["name"], nse_sess): sym for sym in top_syms}
            for fut in as_completed(futs):
                sym = futs[fut]
                try:
                    fundamental_enrichments[sym] = fut.result()
                except Exception:
                    pass
        print(f"Enriched {len(fundamental_enrichments)}/{len(top_syms)} stocks.")
        llm_status = batch_apply_llm_synthesis(fundamental_enrichments, batch_size=12)
        if llm_status["providers"]:
            print(f"LLM synthesis: providers={llm_status['providers']} | batches={llm_status['batches']} | synthesized={llm_status['stocks_synthesized']}")
    else:
        llm_status = {"providers": [], "batches": 0, "stocks_synthesized": 0}

    generated_at = datetime.now(timezone.utc).isoformat()
    snapshot = {
        "generated_at": generated_at,
        "data_date": today,
        "universe_size": len(summaries),
        "macro": macro,
        "ic_calibration": ic_rows,
        "core_scores": core_scores,
        "extended_picks": extended_picks,
        "fundamental_enrichments": fundamental_enrichments,
        "llm_status": llm_status,
        "forward_summary": {
            "total": len(ledger),
            "avg_excess_pct": r2(np.mean(excess_list)) if excess_list else 0.0,
            "hit_rate_pct": r2(np.mean([x > 0 for x in excess_list]) * 100) if excess_list else 0.0,
        },
    }
    (DATA_DIR / "snapshot.json").write_text(json.dumps(snapshot, separators=(",", ":")))
    (DATA_DIR / "ic_report.json").write_text(json.dumps({
        "generated_at": generated_at,
        "universe_size": len(summaries),
        "range": args.range,
        "ic_calibration": ic_rows,
        "macro": macro,
    }, indent=2))

    print("\n=== EMPIRICAL RANK IC REPORT (NIFTY 500, Non-Overlapping 21D) ===")
    for row in ic_rows:
        flag = "ACTIVE" if row["active"] else "DROPPED"
        print(f"  {row['factor']:15s} | IC21={row['ic_21d']:+.4f} | IC63={row['ic_63d']:+.4f} | t={row['t_stat_21d']:+5.2f} | pos={row['positive_pct']:4.1f}% | w={row['weight_suggested']:.2f} | {flag}")
    print(f"\nTop 10 IC-Calibrated Picks ({today}, Regime={macro['regime']}):")
    for i, sym in enumerate(ic_scores.sort_values(ascending=False).head(10).index, 1):
        s = summaries[sym]
        print(f"  #{i:2d} {sym:12s} [{s['cap_bucket']:11s}] ₹{s['last_price']:8.2f} | IC-Score {ic_scores[sym]:5.1f} | Wk={s['weekly_trend']:7s} | ADTV ₹{s['adtv_cr_20']:6.1f}Cr")
    print(f"\nWrote data/snapshot.json ({(DATA_DIR / 'snapshot.json').stat().st_size / 1024:.1f} KB) in {time.time() - t0:.1f}s.")

if __name__ == "__main__":
    main()
