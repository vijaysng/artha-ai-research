# ArthaAI — AI-Powered Indian Stock Market Research & Recommendation Platform

## 1. Architecture Overview

ArthaAI is an explainable, risk-aware, multi-factor equity research platform designed for **NIFTY 50** and **BSE SENSEX** constituents. It separates **data ingestion**, **deterministic quantitative analysis**, **AI research synthesis**, **recommendation ranking**, and **presentation** (React Native / Expo mobile app + responsive web dashboard).

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        Presentation Layer                               │
│  ┌──────────────────────────┐    ┌───────────────────────────────────┐  │
│  │ React Native + Expo App  │    │ Mobile-First Web Dashboard        │  │
│  │ (iOS / Android / mobile) │    │ (TradingView-style Charts / WS)   │  │
│  └────────────┬─────────────┘    └─────────────────┬─────────────────┘  │
└───────────────┼────────────────────────────────────┼────────────────────┘
                │ HTTP REST + WebSocket (/ws/live)   │
┌───────────────▼────────────────────────────────────▼────────────────────┐
│                       FastAPI Backend Gateway                           │
│  Market | Stocks | Recommendations | AI Analyst | Portfolio | Backtest  │
└───────┬───────────────┬──────────────────┬─────────────────┬────────────┘
        │               │                  │                 │
┌───────▼───────┐ ┌─────▼──────┐ ┌─────────▼────────┐ ┌──────▼──────────┐
│ Data Layer    │ │ Analytics  │ │ Intelligence     │ │ Risk & Audit    │
│ • Angel One   │ │ • Technical│ │ • News & Dedup   │ │ • Freshness Gate│
│   SmartAPI    │ │   Engine   │ │ • Sentiment NLP  │ │ • Vol Penalty   │
│ • Yahoo Fin   │ │ • Fundmntl │ │ • 9-Stage Agent  │ │ • Liquidity Chk │
│ • NSE/BSE Ref │ │   Engine   │ │ • LLM Synthesis  │ │ • No Look-Ahead │
│ • FMP/AV Opt  │ │ • Rel Str  │ │   (Tool-Using)   │ │   Backtester    │
└───────┬───────┘ └─────┬──────┘ └─────────┬────────┘ └──────┬──────────┘
        │               │                  │                 │
┌───────▼───────────────▼──────────────────▼─────────────────▼────────────┐
│                     Persistence & Caching Layer                         │
│   PostgreSQL 16 (SQLite fallback in local dev)  |  Redis 7 (TTL mem)    │
│   APScheduler Background Worker (OHLCV, TA, Fundamentals, News, Rank)   │
└─────────────────────────────────────────────────────────────────────────┘
```

## 2. 9-Stage AI Research Workflow

1. **Stage 1 — Market Data Collection**: Fetch NIFTY 50, SENSEX, constituent OHLCV bars, and quotes via configured adapters with circuit breakers, rate limiters, and strict freshness labeling (`LIVE`, `DELAYED`, `HISTORICAL`, `SAMPLE`).
2. **Stage 2 — Technical Indicators**: Pure deterministic Pandas/NumPy engine computing Trend (SMA 20/50/100/200, EMA 9/20/50/200, Golden/Death Cross, ADX, Supertrend, Ichimoku), Momentum (RSI 14, MACD, Stoch RSI, ROC, Divergence), Volatility (Bollinger Bands, ATR, HistVol, Squeeze/Expansion), Volume (RelVol, OBV, VWAP, A/D, Delivery % hook), and Price Action (S/R, Breakouts, HH/HL/LH/LL, Patterns, Gaps, Candlesticks, 52W proximity).
3. **Stage 3 — Financial Fundamentals**: Evaluates Valuation, Profitability, Financial Health, and Business Performance relative to sector peers, displaying exact reporting periods.
4. **Stage 4 — News & Sentiment**: Fetches RSS/exchange/news headlines, deduplicates syndicated stories via normalized token fingerprinting, and classifies into 5 tiers (`Strongly Positive` to `Strongly Negative`) via LLM or deterministic finance lexicon fallback.
5. **Stage 5 — Market & Sector Context**: Computes index regime (bullish/sideways/bearish), market breadth (advancers/decliners), sector rotation, and relative strength vs NIFTY 50.
6. **Stage 6 — Individual Research Reports**: Synthesizes bullish thesis, bearish counter-thesis, key catalysts, risk factors, and thesis invalidation criteria. Uses LLM API when configured; falls back to strictly grounded template synthesis from computed facts.
7. **Stage 7 — Composite Scoring & Ranking**: Combines configurable weights (default: Technical 35%, Fundamental 35%, Sentiment 20%, Relative Strength 10%) separately for Short-Term (1–5d, 1–4w, 1–3m) and Long-Term (6m, 1y, 3–5y) horizons.
8. **Stage 8 — Risk Rules Validation**: Applies volatility penalty, liquidity filter, stale-data guard, earnings/event risk notes, and minimum data-quality threshold (`Insufficient Data` when unmet).
9. **Stage 9 — Publish & Track**: Persists ranked recommendations, diffs Top-10 entries/exits, records point-in-time snapshots for unbiased forward tracking, triggers alerts, and broadcasts updates over WebSockets.

## 3. Data Sources, Free-Tier Limits & Licensing Considerations

| Source | Purpose | Cost / Tier | Licensing & Restrictions |
| --- | --- | --- | --- |
| **Angel One SmartAPI** | Live NSE/BSE LTP & WebSocket streaming | Free with Angel One demat/API account | Personal/registered trading API usage; rate limits (~3–10 req/s REST, token session daily with TOTP). Do not redistribute raw exchange ticks publicly. |
| **Yahoo Finance (`yfinance`)** | Historical OHLCV, basic fundamentals & ratios | Free (unofficial API) | Subject to HTTP 429 rate limits and terms of service; suitable for personal research/prototyping, **not** guaranteed real-time (15-min delayed or EOD) and not licensed for commercial redistribution. |
| **NSE / BSE Official Feeds** | Index constituent lists & corporate announcements | Public website / paid licensing for feeds | Automated scraping may violate exchange ToS or hit bot gates. We provide an adapter for official CSV/API endpoints where permitted, plus a versioned seed list (`constituents_seed.py`) with automatic diff detection when updated lists are supplied. |
| **Financial Modeling Prep (FMP)** | Financial statements & ratios | Free tier: ~250 calls/day | Delayed/limited Indian exchange coverage on free tier. Adapter implemented with key config. |
| **Alpha Vantage** | Historical prices & fundamentals | Free tier: ~25 calls/day | Tight free-tier quota; good as secondary backup for key names. |
| **Financial News RSS (ET, Mint, Moneycontrol, Google News RSS)** | Company & macro news headlines | Free RSS where published | Read headlines & summaries for research; deduplicate syndicated stories; respect publishers' robots.txt and attribution requirements. |
| **OpenAI / Gemini / Anthropic LLM API** | Research report synthesis, news NLP & Q&A chat | Pay-as-you-go / free tier limits | Optional. When absent, deterministic NLP + grounded analyst engine operates with zero hallucination. |

> **Important Compliance Note**: ArthaAI strictly separates investment research from trade execution. It does **not** execute trades, does **not** guarantee returns, and **never** silently substitutes delayed or sample data for live market prices. Every API response and UI badge clearly states `LIVE`, `DELAYED`, `HISTORICAL`, or `SAMPLE`.

## 4. Required API Credentials (Optional — via `.env`)

Copy `.env.example` to `.env` and fill in any providers you want to activate:
- `ANGEL_ONE_API_KEY`, `ANGEL_ONE_CLIENT_CODE`, `ANGEL_ONE_PASSWORD`, `ANGEL_ONE_TOTP_SECRET`
- `FMP_API_KEY` (Financial Modeling Prep)
- `ALPHA_VANTAGE_API_KEY` (Alpha Vantage)
- `NEWS_API_KEY` (NewsAPI.org — optional supplement to RSS feeds)
- `LLM_PROVIDER` (`openai` | `gemini` | `none`), `LLM_API_KEY`, `LLM_MODEL`
- `DATABASE_URL` (default SQLite for instant dev; PostgreSQL URL for Docker/prod)
- `REDIS_URL` (optional; falls back to in-memory TTL cache)

## 5. Phased Implementation Status

- **Phase 1**: Architecture, schema design, data licensing review, `.env.example`, Docker Compose.
- **Phase 2**: Constituent master list, deduplication, change detector, multi-provider Market Data Service with circuit breaker & freshness labeling.
- **Phase 3**: Historical Data Service & full Technical Analysis Engine (trend, momentum, volatility, volume, price action, 0–100 score).
- **Phase 4**: Fundamental Analysis Engine (valuation, profitability, health, business performance, reporting period, sector benchmarks).
- **Phase 5**: News & Sentiment Engine (RSS + API adapters, syndicated dedup, 5-tier sentiment classification).
- **Phase 6**: Scoring Engine, Short-Term & Long-Term targets/fair value, Risk Gate, 9-stage Recommendation Service, Grounded AI Research Agent.
- **Phase 7**: React Native + Expo mobile app (`mobile/`) + responsive mobile-first web dashboard (`web/`) with interactive candlestick charts & WebSockets.
- **Phase 8**: Point-in-time Historical Backtesting Engine (no look-ahead bias, brokerage/STT/slippage, NIFTY 50 benchmark).
- **Phase 9**: Automated pytest suite, live verification, and deployment docs.
