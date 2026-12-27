# ArthaAI Research — v3.2.0 (Standalone APK + Nightly Quant Pipeline)

ArthaAI combines a **standalone Android app** (zero running server, zero Angel One dependency) with an optional **₹0/month GitHub Actions nightly quant pipeline** covering all **496 official EQ constituents of NIFTY 500** (`NIFTY 50`, `NEXT 50`, `MIDCAP 150`, `SMALLCAP 250`) plus universal NSE/BSE live search.

## What's New in v3.2.0

- **Multi-Cap AI Stock Picks (No Longer Locked to 50 Stocks)**: Official [`nifty500Seed.ts`](file:///home/antigravity/artha-ai/mobile/src/data/nifty500Seed.ts) directory with **N50 / N100 / MID 150 / SML 250 / ALL 500** universe selector, apples-to-apples momentum/TA ranking, ADTV liquidity (`₹ Cr/d`), weekly trend badge, and **"+ Pin to Picks"** for custom NSE/BSE stocks (e.g., `MCLEODRUSS`).
- **Critical Quantitative Fixes**:
  - **Live-scaled P/E & P/B** from implied baseline EPS/BVPS (fixes frozen-multiple chasing bug).
  - **Removed fake `EV/EBITDA = 0.68 × P/E`** proxy and removed 40–50% spot-multiple anchoring in Fair Value models.
  - **Backtester `<= sigDate` strict binary search** (fixes holiday/suspension off-by-one leakage) + **excess-return `t-stat`**.
  - **Honest `conviction_score`** tied to data completeness, liquidity, and TA/FA agreement.
  - **Split-only OHLC handling** avoids dividend distortion on historical S/R & 200-DMA.
- **Company News & Published Financials Inside Fundamental Analysis** ([`fundamentalNewsEnricher.ts`](file:///home/antigravity/artha-ai/mobile/src/engine/fundamentalNewsEnricher.ts) & [`fundamental_enricher.py`](file:///home/antigravity/artha-ai/pipeline/fundamental_enricher.py)):
  - Company-specific catalyst news (`Earnings Beat/Miss`, `Order/Expansion`, `Regulatory Risk`, `Governance/Debt`, flexible `record profit` regex, share-price spam filter) adjusts Fundamental Score (`-12` to `+12` pts).
  - Published **Income Statement, Balance Sheet & Cash Flow** (`OCF/PAT`, `FCF ₹ Cr`, `Interest Coverage`, `Net Debt/EBITDA`, `YoY Rev/PAT`) via optional **FMP Stable API** and **quarterly EPS surprise** via **Alpha Vantage `EARNINGS`**, plus optional **Gemini/OpenAI** synthesis and best-effort official NSE filing metadata in the nightly pipeline.
- **Live Macro Regime & Forward Paper-Trade Ledger**: `^INDIAVIX`, `INR=X`, `BZ=F`, and `^TNX` (`RISK_ON` / `NEUTRAL` / `RISK_OFF`), plus zero-hindsight daily pick logging graded against NIFTY 50.
- **Option 2 Nightly Quant Pipeline** ([`pipeline/quant_pipeline.py`](file:///home/antigravity/artha-ai/pipeline/quant_pipeline.py) + [`.github/workflows/nightly_quant.yml`](file:///home/antigravity/artha-ai/.github/workflows/nightly_quant.yml)): Runs Mon–Fri at `11:45 UTC` (`5:15 PM IST`), performs **non-overlapping Rank IC calibration** across 500k+ NIFTY 500 stock-days, drops noise factors (`|t| < 0.75`), and publishes `data/snapshot.json` for `<1s` mobile download.

## Building Locally

```bash
# APK
cd mobile && npm install && npx tsc --noEmit && cd android && ./gradlew assembleRelease -Pandroid.kotlinVersion=1.9.24

# Nightly quant pipeline
python3 -m venv pipeline/.venv && pipeline/.venv/bin/pip install -r pipeline/requirements.txt
pipeline/.venv/bin/python pipeline/quant_pipeline.py --range 5y --enrich 35
```

Prebuilt signed APK: [`releases/ArthaAI-v3.2.0-standalone.apk`](file:///home/antigravity/artha-ai/releases/ArthaAI-v3.2.0-standalone.apk)

*Disclaimer: Research & educational tool only — not SEBI-registered investment advice.*
