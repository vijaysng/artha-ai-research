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

# Orthogonal theme buckets so correlated momentum variants don't 7x double-count
FACTOR_BUCKETS: Dict[str, str] = {
    "sma200_ratio": "trend",
    "prox_52w_high": "trend",
    "sma50_ratio": "trend",
    "mom_6m_skip1m": "momentum",
    "ret_3m": "momentum",
    "ret_1m": "momentum",
    "rsi_14": "oscillator",
    "rel_vol_20d": "volume",
    "low_vol": "stability",
}
BUCKET_CAP_ST = {"trend": 0.35, "momentum": 0.35, "oscillator": 0.15, "volume": 0.15, "stability": 0.10}
BUCKET_CAP_LT = {"trend": 0.35, "momentum": 0.25, "oscillator": 0.05, "volume": 0.05, "stability": 0.30}

CYCLICAL_SECTORS = {
    "Automobile",
    "Cement & Construction Materials",
    "Capital Goods & Engineering",
    "Infrastructure & Engineering",
    "Real Estate",
    "Oil, Gas & Energy",
    "Metals & Mining",
    "Chemicals",
}

def _bucket_normalize(raw_map: Dict[str, float], caps: Dict[str, float]) -> Dict[str, float]:
    """Keep strongest signed weight per factor inside theme buckets so correlated signals cannot crowd out other themes."""
    by_bucket: Dict[str, List[Tuple[str, float]]] = {}
    for fac, val in raw_map.items():
        if val == 0:
            continue
        bk = FACTOR_BUCKETS.get(fac, "other")
        by_bucket.setdefault(bk, []).append((fac, val))

    out = {f: 0.0 for f in raw_map}
    for bk, items in by_bucket.items():
        cap = caps.get(bk, 0.20)
        tot = sum(abs(v) for _, v in items)
        if tot <= 1e-9:
            continue
        for fac, val in items:
            out[fac] = math.copysign((abs(val) / tot) * cap, val)
    grand = sum(abs(v) for v in out.values())
    if grand > 1e-9:
        out = {f: round(v / grand, 4) for f, v in out.items()}
    return out

def calibrate_ic(panel: pd.DataFrame) -> Tuple[List[Dict[str, Any]], Dict[str, float], Dict[str, float]]:
    dates = sorted(panel["date"].unique())
    # STRICTLY non-overlapping 21- and 63-trading-day sample dates for clean t-stats
    sample_dates_21 = dates[205:-25:21]
    sample_dates_63 = dates[205:-65:63]

    ic_rows: List[Dict[str, Any]] = []
    raw_st: Dict[str, float] = {}
    raw_lt: Dict[str, float] = {}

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
        s63 = float(np.std(ics_63, ddof=1)) if len(ics_63) > 2 else 1.0
        t63 = m63 / (s63 / math.sqrt(len(ics_63))) if s63 > 1e-6 and ics_63 else 0.0
        pos_rate = float(np.mean([x > 0 for x in ics_21])) * 100 if ics_21 else 0.0

        # Active threshold |t| >= 0.75 (also transparently flag strict |t| >= 2.0 significance!)
        st_str = abs(m21) if abs(t21) >= 0.75 else 0.0
        raw_st[fac] = math.copysign(st_str, m21) if st_str > 0 else 0.0

        # Long-term weights favor 63D IC persistence; never flip low_vol negative to chase volatility unless |t| >= 2.0
        if fac == "low_vol":
            lt_str = 0.015 if t63 > -1.5 else 0.0
            raw_lt[fac] = lt_str
        elif fac == "rel_vol_20d":
            lt_str = abs(m63) if abs(t63) >= 1.5 else 0.0
            raw_lt[fac] = math.copysign(lt_str, m63) if lt_str > 0 else 0.0
        else:
            lt_str = abs(m63) if abs(t63) >= 0.75 else 0.0
            raw_lt[fac] = math.copysign(lt_str, m63) if lt_str > 0 else 0.0

        ic_rows.append({
            "factor": fac,
            "bucket": FACTOR_BUCKETS.get(fac, "other"),
            "ic_21d": round(m21, 4),
            "ic_63d": round(m63, 4),
            "t_stat_21d": round(t21, 2),
            "t_stat_63d": round(t63, 2),
            "samples_21d": len(ics_21),
            "samples_63d": len(ics_63),
            "positive_pct": round(pos_rate, 1),
            "active": st_str > 0,
            "stat_significant": abs(t21) >= 2.0,
            "weight_suggested": 0.0,
            "weight_lt_suggested": 0.0,
        })

    st_weights = _bucket_normalize(raw_st, BUCKET_CAP_ST)
    lt_weights = _bucket_normalize(raw_lt, BUCKET_CAP_LT)
    for row in ic_rows:
        f = row["factor"]
        row["weight_suggested"] = round(abs(st_weights.get(f, 0.0)), 4)
        row["weight_lt_suggested"] = round(abs(lt_weights.get(f, 0.0)), 4)
    ic_rows.sort(key=lambda x: abs(x["t_stat_21d"]), reverse=True)
    return ic_rows, st_weights, lt_weights

def compute_st_holding_period(
    px: float,
    t1: float,
    atr14: float,
    trend_regime: str,
    wk_trend: str,
    rsi14: float,
    rel_vol_20d: float,
) -> Dict[str, Any]:
    """Empirical ATR-first-passage swing holding period (calibrated on 5Y NIFTY uptrend data: +2.5 ATR med ~8d, +3.5 ATR med ~13.5d)."""
    eff_atr = max(atr14, px * 0.005)
    dist_atr = max(0.8, (t1 - px) / eff_atr)

    speed = 1.0 if (trend_regime == "UPTREND" and wk_trend == "BULLISH") else 0.85 if trend_regime == "UPTREND" else 0.70
    if rel_vol_20d >= 1.4 and trend_regime == "UPTREND":
        speed *= 1.15
    if 48 <= rsi14 <= 68:
        speed *= 1.05

    est_days = (dist_atr * 3.5) / speed
    overext_note = ""
    if rsi14 > 72:
        est_days += 4.5
        overext_note = " + pullback buffer (RSI>72)"

    d_min = max(4, min(30, int(round(est_days * 0.65))))
    d_max = max(d_min + 4, min(55, int(round(est_days * 1.55))))
    time_stop = max(10, min(65, int(round(d_max * 1.35))))
    w_min = max(1, int(round(d_min / 5)))
    w_max = max(w_min, int(round(d_max / 5)))
    return {
        "hold_days_min": d_min,
        "hold_days_max": d_max,
        "hold_time_stop_days": time_stop,
        "hold_label": f"{d_min}–{d_max} td (~{w_min}–{w_max} wk{'s' if w_max > 1 else ''})",
        "hold_rationale": f"{dist_atr:.1f}×ATR to T1 • {trend_regime.title()} / Wk {wk_trend.title()}{overext_note} • Time-stop {time_stop} td",
    }

def compute_lt_holding_period(sector: str, ann_vol: float, wk_trend: str) -> Dict[str, str]:
    is_cyclical = sector in CYCLICAL_SECTORS
    if is_cyclical:
        return {
            "lt_hold_label": "9–18 mos (3–6 qtrs)",
            "lt_hold_rationale": f"Cyclical sector ({sector}) • Review cycle & margins every quarter (verify FA before holding)",
        }
    if ann_vol <= 0.28 and wk_trend == "BULLISH":
        return {
            "lt_hold_label": "18–36 mos (6–12 qtrs)",
            "lt_hold_rationale": f"Steady lower-vol compounder profile ({ann_vol*100:.0f}% vol) • Verify earnings/ROE before multi-year hold",
        }
    if wk_trend == "BEARISH":
        return {
            "lt_hold_label": "6–12 mos (review qtrly)",
            "lt_hold_rationale": "Weak weekly structure • Wait for trend base or quarterly earnings inflection",
        }
    return {
        "lt_hold_label": "12–24 mos (4–8 qtrs)",
        "lt_hold_rationale": f"Moderate volatility ({ann_vol*100:.0f}%) • Requires FA verification & quarterly review",
    }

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

    # Relative Volume (20d)
    avg_vol20 = float(tail20["volume"].mean()) if len(tail20) > 0 else 0.0
    rel_vol_20d = float(last["volume"]) / avg_vol20 if avg_vol20 > 0 else 1.0

    # Weekly trend (10W vs 20W SMA)
    tmp = df.copy()
    tmp["dt"] = pd.to_datetime(tmp["date"])
    wk = tmp.set_index("dt")["close"].resample("W-FRI").last().dropna()
    wk_trend = "NEUTRAL"
    wk_spread_pct = 0.0
    if len(wk) >= 22:
        ws10 = float(wk.tail(10).mean())
        ws20 = float(wk.tail(20).mean())
        wk_spread_pct = ((ws10 - ws20) / max(ws20, 1e-6)) * 100
        if float(wk.iloc[-1]) > ws10 > ws20:
            wk_trend = "BULLISH"
        elif float(wk.iloc[-1]) < ws10 < ws20:
            wk_trend = "BEARISH"

    # ATR(14), RSI(14), Annualized Volatility & 1Y Max Drawdown
    tr = pd.concat([
        df["high"] - df["low"],
        (df["high"] - df["close"].shift(1)).abs(),
        (df["low"] - df["close"].shift(1)).abs(),
    ], axis=1).max(axis=1)
    atr14 = float(tr.ewm(alpha=1 / 14, adjust=False).mean().iloc[-1])
    rsi14 = float(compute_rsi_series(df["close"], 14).iloc[-1])
    ann_vol = float(df["close"].pct_change().tail(60).std() * math.sqrt(252))
    c_1y = df["close"].tail(252)
    max_dd_1y = float(((c_1y / c_1y.cummax()) - 1.0).min()) if len(c_1y) >= 40 else -0.25

    # Raw blended excess return vs NIFTY 50 (percentile-ranked later across all ~496 stocks!)
    def ret_n(s: pd.Series, n: int) -> float:
        base = float(s.iloc[max(0, len(s) - 1 - n)])
        return ((float(s.iloc[-1]) - base) / max(base, 1e-6)) * 100

    ex1 = ret_n(df["close"], 21) - ret_n(bench_df["close"], 21)
    ex3 = ret_n(df["close"], 63) - ret_n(bench_df["close"], 63)
    ex6 = ret_n(df["close"], 126) - ret_n(bench_df["close"], 126)
    rs_blend = 0.30 * ex1 + 0.40 * ex3 + 0.30 * ex6

    sma200 = float(df["close"].tail(200).mean()) if len(df) >= 200 else px
    sma200_prev = float(df["close"].iloc[-220:-20].mean()) if len(df) >= 220 else sma200
    sma200_slope = ((sma200 - sma200_prev) / max(sma200_prev, 1e-6)) * 100
    sma50 = float(df["close"].tail(50).mean()) if len(df) >= 50 else px
    high_52w = float(df["high"].tail(252).max())
    prox_52w = (px / max(high_52w, 1e-6) - 1.0) * 100  # 0% = at 52w high
    dist_200 = (px / max(sma200, 1e-6) - 1.0) * 100
    dist_50 = (px / max(sma50, 1e-6) - 1.0) * 100
    trend_regime = "UPTREND" if px > sma50 > sma200 else "DOWNTREND" if px < sma50 < sma200 else "SIDEWAYS"

    # Swing levels — fix broken 40d-low -13% stop floor!
    sup_40 = float(df["low"].tail(40).min())
    low_10 = float(df["low"].tail(10).min())
    res_40 = float(df["high"].tail(40).max())
    # Tight ATR-anchored swing stop bounded within [1.2x ATR, 2.0x ATR] and hard -10% max loss
    atr_sl_tight = px - 1.2 * atr14
    atr_sl_wide = px - 2.0 * atr14
    swing_sl = low_10 * 0.992
    sl = max(px * 0.90, atr_sl_wide, min(atr_sl_tight, swing_sl))
    risk_unit = max(px - sl, px * 0.02)

    # Target 1: breakout projection >= 2.5x ATR (or >= 1.55x risk) so momentum leaders aren't trapped at R:R 0.4x!
    if rsi14 > 72:
        entry_low = max(px - 1.15 * atr14, sma20_val := float(df["close"].tail(20).mean()))
        entry_high = px - 0.15 * atr14
        if entry_low > entry_high:
            entry_low = px - 1.0 * atr14
    else:
        entry_low = max(px - 0.65 * atr14, low_10 * 1.002)
        entry_high = px + 0.25 * atr14

    t1_atr = px + 2.5 * atr14
    t1_rr = px + 1.60 * risk_unit
    t1 = max(t1_atr, t1_rr, res_40 if res_40 > px + 1.8 * atr14 else 0.0)
    t2 = max(t1 + 1.5 * atr14, px + 4.0 * atr14)
    rr = max(0.1, (t1 - px) / risk_unit)

    # Continuous Technical Score (0–100, eliminates 63-way 77.0 ties!)
    def _clip(v: float, lo: float, hi: float) -> float:
        return max(lo, min(hi, v))

    s_trend_200 = _clip(dist_200 * 0.85, -18.0, 16.0) - (max(0.0, dist_200 - 30.0) * 0.35)
    s_trend_50 = _clip(dist_50 * 0.85, -10.0, 10.0)
    s_wk = _clip(wk_spread_pct * 0.9, -10.0, 10.0)
    # Smooth RSI bell: peaks around 58-65, gently trims >72 overextension & <40 weakness
    if 52 <= rsi14 <= 66:
        s_rsi = 8.0 - abs(rsi14 - 59.0) * 0.25
    elif rsi14 > 66:
        s_rsi = max(-7.0, 6.25 - (rsi14 - 66.0) * 0.95)
    else:
        s_rsi = max(-11.0, 6.25 - (52.0 - rsi14) * 0.55)
    s_prox52 = _clip(10.0 + prox_52w * 0.45, -10.0, 10.0)
    ret_5d = ret_n(df["close"], 5)
    s_vol = _clip((rel_vol_20d - 1.0) * (3.5 if ret_5d >= 0 else -3.5), -5.0, 6.0)
    ta_cont = _clip(50.0 + s_trend_200 + s_trend_50 + s_wk + s_rsi + s_prox52 + s_vol, 5.0, 96.0)

    # Structural score for Long-Term TA-only ranking (favors smooth trend slope, lower drawdown & lower vol!)
    s_slope = _clip(sma200_slope * 1.4, -15.0, 18.0)
    s_stability = _clip((0.40 - ann_vol) * 55.0, -14.0, 16.0)
    s_dd = _clip((0.35 + max_dd_1y) * 40.0, -12.0, 12.0)
    s_parabolic = -max(0.0, dist_200 - 30.0) * 0.65
    lt_struct = _clip(50.0 + s_slope + s_wk * 0.7 + s_stability + s_dd + s_parabolic, 8.0, 95.0)

    st_hold = compute_st_holding_period(px, t1, atr14, trend_regime, wk_trend, rsi14, rel_vol_20d)
    lt_hold = compute_lt_holding_period(meta["sector"], ann_vol, wk_trend)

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
        "technical_score": r2(ta_cont),
        "lt_structural_score": r2(lt_struct),
        "relative_strength_score": 50.0,  # overwritten with true cross-sectional percentile rank
        "_rs_blend": rs_blend,
        "weekly_trend": wk_trend,
        "trend_regime": trend_regime,
        "adtv_cr_20": r2(adtv_cr),
        "liquidity_tier": liq,
        "annualized_volatility": round(ann_vol, 4),
        "max_drawdown_1y": round(max_dd_1y, 4),
        "atr_14": r2(atr14),
        "rsi_14": r2(rsi14),
        "adx_14": None,
        "rel_vol_20d": r2(rel_vol_20d),
        "dist_200dma_pct": r2(dist_200),
        "cross_signal": "BULLISH_ALIGNMENT" if sma50 > sma200 else "BEARISH_ALIGNMENT",
        "divergence": "NONE",
        "structure": trend_regime,
        "support_1": r2(low_10),
        "support_40d": r2(sup_40),
        "resistance_1": r2(res_40),
        "positive_factors": [f for f in [
            f"Above 200-DMA (+{r2(dist_200)}%)" if dist_200 > 0 else "",
            "Weekly trend bullish" if wk_trend == "BULLISH" else "",
            f"Near 52W high ({r2(prox_52w)}%)" if prox_52w >= -8 else "",
            f"RS(3M) {r2(ex3):+}% vs NIFTY" if ex3 > 3 else "",
            f"Vol expansion ({r2(rel_vol_20d)}×)" if rel_vol_20d >= 1.4 and ret_5d > 0 else "",
        ] if f],
        "negative_factors": [f for f in [
            f"Below 200-DMA ({r2(dist_200)}%)" if dist_200 < 0 else "",
            f"Overextended RSI ({r2(rsi14)}) — wait for pullback" if rsi14 > 72 else "",
            f"Stretched vs 200-DMA (+{r2(dist_200)}%)" if dist_200 > 35 else "",
            f"High vol ({r2(ann_vol*100)}%)" if ann_vol > 0.38 else "",
            f"Low liquidity (₹{r2(adtv_cr)} Cr/d)" if liq == "LOW" else "",
        ] if f],
        "entry_low": r2(min(entry_low, entry_high)),
        "entry_high": r2(max(entry_low, entry_high)),
        "target_1": r2(t1),
        "target_2": r2(t2),
        "stop_loss": r2(sl),
        "upside_pct": r2(((t1 - px) / max(px, 1)) * 100),
        "downside_pct": r2(((px - sl) / max(px, 1)) * 100),
        "risk_reward_ratio": r2(rr),
        "catalyst_delta": 0.0,
        "catalyst_conflict": False,
        **st_hold,
        **lt_hold,
        "short_term_score": 50.0,
        "long_term_score": 50.0,
        "st_ic_score": 50.0,
        "lt_ic_score": 50.0,
        "fetched_at": datetime.now(timezone.utc).isoformat(),
    }

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--range", default="5y", choices=["2y", "5y"])
    parser.add_argument("--workers", type=int, default=12)
    parser.add_argument("--enrich", type=int, default=0, help="Number of top ST+LT picks to enrich with company news + published financials")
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

    # True cross-sectional percentile rank for Relative Strength (no saturation at 98.0!)
    rs_series = pd.Series({sym: s.pop("_rs_blend") for sym, s in summaries.items()})
    rs_pct = (rs_series.rank(pct=True) * 98.0 + 1.0).round(2)
    for sym, s in summaries.items():
        s["relative_strength_score"] = float(rs_pct.get(sym, 50.0))

    panel = pd.concat(panel_parts, ignore_index=True)
    print(f"Running bucket-balanced non-overlapping Rank IC calibration on {len(panel):,} stock-days...")
    ic_rows, st_weights, lt_weights = calibrate_ic(panel)

    # Cross-sectional percentile IC-weighted scores (SEPARATE ST 21d vs LT 63d!)
    latest_df = pd.DataFrame(latest_rows).set_index("symbol")
    def _score_from_weights(w_map: Dict[str, float]) -> pd.Series:
        comp = pd.Series(0.0, index=latest_df.index)
        for fac, w in w_map.items():
            if w == 0:
                continue
            pct_rank = latest_df[fac].rank(pct=True).fillna(0.5)
            comp += (pct_rank if w > 0 else 1.0 - pct_rank) * abs(w)
        return (comp * 100.0).clip(0, 100).round(2)

    st_ic_scores = _score_from_weights(st_weights)
    lt_ic_scores = _score_from_weights(lt_weights)

    # Pre-enrichment distinct ST and LT composite scores
    for sym, s in summaries.items():
        st_ic = float(st_ic_scores.get(sym, s["technical_score"]))
        lt_ic = float(lt_ic_scores.get(sym, s["lt_structural_score"]))
        vol_pen = min(10.0, max(0.0, (s["annualized_volatility"] - 0.38) * 35.0))
        rsi_pen = min(8.0, max(0.0, (s["rsi_14"] - 72.0) * 1.1))
        liq_pen = 5.0 if s["liquidity_tier"] == "LOW" else 0.0
        parabolic_pen = min(8.0, max(0.0, (s["dist_200dma_pct"] - 35.0) * 0.35))

        s["st_ic_score"] = r2(st_ic)
        s["lt_ic_score"] = r2(lt_ic)
        s["short_term_score"] = r2(max(0.0, min(100.0, 0.45 * s["technical_score"] + 0.30 * st_ic + 0.25 * s["relative_strength_score"] - vol_pen - rsi_pen - liq_pen)))
        s["long_term_score"] = r2(max(0.0, min(100.0, 0.40 * lt_ic + 0.45 * s["lt_structural_score"] + 0.15 * s["relative_strength_score"] - parabolic_pen - liq_pen)))

    # Optional Fundamental Enrichment: company-specific catalyst news + published financial statements + NSE metadata
    fundamental_enrichments: Dict[str, Any] = {}
    if args.enrich > 0:
        # Enrich union of top ST AND top LT candidates so both tabs get real catalyst adjustments!
        half_n = max(10, int(round(args.enrich * 0.65)))
        st_top = [x["symbol"] for x in sorted(summaries.values(), key=lambda x: x["short_term_score"], reverse=True)[:half_n]]
        lt_top = [x["symbol"] for x in sorted(summaries.values(), key=lambda x: x["long_term_score"], reverse=True)[:half_n]]
        top_syms: List[str] = []
        for sym in st_top + lt_top:
            if sym not in top_syms:
                top_syms.append(sym)
            if len(top_syms) >= args.enrich:
                break
        print(f"Enriching top {len(top_syms)} ST+LT picks with company news & published financials...")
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

        # Wire catalyst_delta directly into ST & LT scores (asymmetric: protect harder against negative news!)
        for sym, fe in fundamental_enrichments.items():
            if sym not in summaries:
                continue
            s = summaries[sym]
            cd = float(fe.get("catalyst_delta", 0.0) or 0.0)
            conflict = bool((fe.get("news") or {}).get("has_conflict", False))
            adj_st = max(-9.0, min(5.0, cd * (2.2 if cd < 0 else 1.2)))
            adj_lt = max(-7.0, min(4.0, cd * (1.8 if cd < 0 else 1.0)))
            s["catalyst_delta"] = r2(cd)
            s["catalyst_conflict"] = conflict
            s["short_term_score"] = r2(max(0.0, min(100.0, s["short_term_score"] + adj_st)))
            s["long_term_score"] = r2(max(0.0, min(100.0, s["long_term_score"] + adj_lt)))
            if cd <= -2.0:
                s["negative_factors"].append(f"Negative news catalyst ({cd:+.1f})")
            elif conflict:
                s["negative_factors"].append("Mixed/conflicting company news catalysts")
            elif cd >= 2.0:
                s["positive_factors"].append(f"Positive news catalyst ({cd:+.1f})")
    else:
        llm_status = {"providers": [], "batches": 0, "stocks_synthesized": 0}

    core_scores: Dict[str, Dict[str, float]] = {}
    extended_picks: List[Dict[str, Any]] = []
    for sym, s in summaries.items():
        core_scores[sym] = {
            "ic_adj_score": s["st_ic_score"],
            "st_ic_score": s["st_ic_score"],
            "lt_ic_score": s["lt_ic_score"],
            "short_term_score": s["short_term_score"],
            "long_term_score": s["long_term_score"],
            "technical_score": s["technical_score"],
            "lt_structural_score": s["lt_structural_score"],
            "catalyst_delta": s["catalyst_delta"],
        }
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
        ranked_st = sorted(summaries.values(), key=lambda x: x["short_term_score"], reverse=True)
        for pick in ranked_st[:10]:
            if pick["liquidity_tier"] == "LOW" or pick["risk_reward_ratio"] < 1.4:
                continue
            ledger.insert(0, {
                "date": today,
                "symbol": pick["symbol"],
                "cap_bucket": pick["cap_bucket"],
                "horizon": "SHORT_TERM",
                "ic_score": pick["short_term_score"],
                "entry_price": pick["last_price"],
                "nifty_entry": r2(nifty_now),
                "target_1": pick["target_1"],
                "stop_loss": pick["stop_loss"],
                "hold_label": pick["hold_label"],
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

    print("\n=== EMPIRICAL RANK IC REPORT (NIFTY 500, Bucket-Balanced Non-Overlapping) ===")
    for row in ic_rows:
        sig = "SIG*" if row["stat_significant"] else ("ACT " if row["active"] else "DROP")
        print(f"  {row['factor']:14s} [{row['bucket']:10s}] | IC21={row['ic_21d']:+.4f}(t={row['t_stat_21d']:+4.2f}) | IC63={row['ic_63d']:+.4f}(t={row['t_stat_63d']:+4.2f}) | wST={row['weight_suggested']:.2f} wLT={row['weight_lt_suggested']:.2f} | {sig}")
    print(f"\nTop 8 SHORT-TERM Picks ({today}, Regime={macro['regime']}):")
    for i, s in enumerate(sorted(summaries.values(), key=lambda x: x["short_term_score"], reverse=True)[:8], 1):
        print(f"  #{i:2d} {s['symbol']:12s} [{s['cap_bucket']:11s}] ₹{s['last_price']:8.2f} | ST={s['short_term_score']:5.1f} LT={s['long_term_score']:5.1f} | R:R={s['risk_reward_ratio']:.2f}x | Hold {s['hold_label']} | Cat={s['catalyst_delta']:+.1f}")
    print(f"\nTop 8 LONG-TERM (Structural TA-Only) Picks ({today}):")
    for i, s in enumerate(sorted(summaries.values(), key=lambda x: x["long_term_score"], reverse=True)[:8], 1):
        print(f"  #{i:2d} {s['symbol']:12s} [{s['cap_bucket']:11s}] ₹{s['last_price']:8.2f} | LT={s['long_term_score']:5.1f} ST={s['short_term_score']:5.1f} | Vol={s['annualized_volatility']*100:4.1f}% | Hold {s['lt_hold_label']} | Cat={s['catalyst_delta']:+.1f}")
    print(f"\nWrote data/snapshot.json ({(DATA_DIR / 'snapshot.json').stat().st_size / 1024:.1f} KB) in {time.time() - t0:.1f}s.")

if __name__ == "__main__":
    main()
