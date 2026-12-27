import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  BackHandler,
  Linking,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { CandlestickSvgChart, EquityCurveSvg } from "./src/components/Charts";
import { NewsItem } from "./src/data/constituentsSeed";
import { enrichStockFundamentals, FundamentalEnrichment } from "./src/engine/fundamentalNewsEnricher";
import { fetchPerStockNews } from "./src/engine/fundamentalSentiment";
import {
  CachedBarsEntry,
  DEFAULT_SETTINGS,
  DEFAULT_STATE,
  loadCachedBars,
  loadExtScanCache,
  loadPersistedState,
  LocalAlertRule,
  LocalHolding,
  LocalSettings,
  PersistedState,
  saveExtScanCache,
  savePersistedState,
  ScanUniverse,
} from "./src/engine/localStore";
import {
  appendDailyForwardPicks,
  ExtStockSummary,
  fetchMacroRegime,
  fetchPipelineSnapshot,
  MacroRegime,
  PipelineSnapshotPayload,
  scanExtendedUniverse,
} from "./src/engine/macroAndUniverse";
import {
  analyzeCustomStock,
  answerOnDevice,
  BacktestResult,
  buildInstantSnapshot,
  buildMergedPicks,
  evaluateAlerts,
  refreshLiveSnapshot,
  runOnDeviceBacktest,
  searchAnyIndianStock,
  SearchHit,
  StandaloneSnapshot,
  StockAnalysis,
  syncLiveFundamentals,
  UnifiedPickRow,
} from "./src/engine/standaloneEngine";
import { colors, fmtINR, scoreColor } from "./src/theme/tokens";

type Tab = "market" | "picks" | "detail" | "analyst" | "portfolio" | "backtest" | "settings";

const fmtPct = (v?: number | null) =>
  v == null || Number.isNaN(v) ? "—" : `${v >= 0 ? "+" : ""}${Number(v).toFixed(2)}%`;

const statusTone = (status?: string) => {
  const s = (status || "").toUpperCase();
  if (s === "EOD_LIVE" || s === "RISK_ON" || s === "PIPELINE") return { bg: colors.greenSoft, fg: colors.green };
  if (s === "EOD_CACHED" || s === "PARTIAL" || s === "NEUTRAL") return { bg: colors.blueSoft, fg: colors.blue };
  if (s === "RISK_OFF") return { bg: colors.redSoft, fg: colors.red };
  return { bg: colors.amberSoft, fg: colors.amber };
};

const capLabel = (b: string) =>
  b === "NIFTY50" ? "N50" : b === "NEXT50" ? "NEXT50" : b === "MIDCAP150" ? "MID150" : b === "SMALLCAP250" ? "SML250" : "CUSTOM";

const capColor = (b: string) =>
  b === "NIFTY50" ? colors.green : b === "NEXT50" ? colors.blue : b === "MIDCAP150" ? "#A78BFA" : b === "SMALLCAP250" ? colors.amber : "#F472B6";

const badgeBg = (cls: string) => {
  const c = (cls || "").toLowerCase();
  if (c.includes("strong buy")) return { bg: "rgba(16,185,129,0.22)", fg: "#34D399" };
  if (c.includes("buy")) return { bg: colors.greenSoft, fg: colors.green };
  if (c.includes("watch")) return { bg: colors.blueSoft, fg: colors.blue };
  if (c.includes("hold")) return { bg: colors.amberSoft, fg: colors.amber };
  if (c.includes("insufficient")) return { bg: "rgba(148,163,184,0.18)", fg: "#CBD5E1" };
  return { bg: colors.redSoft, fg: colors.red };
};

const ALERT_TYPES: Array<{ key: LocalAlertRule["alert_type"]; label: string; needsThreshold: boolean }> = [
  { key: "PRICE_ABOVE", label: "Price ≥", needsThreshold: true },
  { key: "PRICE_BELOW", label: "Price ≤", needsThreshold: true },
  { key: "BREAKOUT_200DMA", label: "200-DMA", needsThreshold: false },
  { key: "GOLDEN_CROSS", label: "Golden X", needsThreshold: false },
  { key: "RSI_OVERBOUGHT", label: "RSI ≥", needsThreshold: true },
  { key: "RSI_OVERSOLD", label: "RSI ≤", needsThreshold: true },
];

const UNIVERSE_OPTS: Array<{ key: ScanUniverse; label: string }> = [
  { key: "NIFTY50", label: "N50" },
  { key: "NIFTY100", label: "N100" },
  { key: "MIDCAP150", label: "MID 150" },
  { key: "SMALLCAP250", label: "SML 250" },
  { key: "NIFTY500", label: "ALL 500" },
];

export default function App() {
  const [snap, setSnap] = useState<StandaloneSnapshot>(() => buildInstantSnapshot(DEFAULT_SETTINGS.weights));
  const [store, setStore] = useState<PersistedState>(DEFAULT_STATE);
  const barsCacheRef = useRef<Record<string, CachedBarsEntry>>({});
  const [extCache, setExtCache] = useState<Record<string, ExtStockSummary>>({});
  const extCacheRef = useRef<Record<string, ExtStockSummary>>({});
  const [customStocks, setCustomStocks] = useState<Record<string, StockAnalysis>>({});
  const [macro, setMacro] = useState<MacroRegime | null>(null);
  const [pipelineData, setPipelineData] = useState<PipelineSnapshotPayload | null>(null);

  const [tab, setTab] = useState<Tab>("market");
  const [symbol, setSymbol] = useState("ICICIBANK");
  const navStackRef = useRef<Array<{ tab: Tab; symbol: string }>>([]);
  const tabRef = useRef<Tab>("market");
  const symbolRef = useRef("ICICIBANK");
  const searchRef = useRef("");

  const navigate = (nextTab: Tab, nextSymbol?: string) => {
    const curTab = tabRef.current;
    const curSym = symbolRef.current;
    const targetSym = nextSymbol ? nextSymbol.toUpperCase() : curSym;
    if (curTab === nextTab && curSym === targetSym) return;
    const stack = navStackRef.current;
    const last = stack[stack.length - 1];
    if (!last || last.tab !== curTab || last.symbol !== curSym) {
      stack.push({ tab: curTab, symbol: curSym });
      if (stack.length > 25) stack.shift();
    }
    if (nextSymbol) {
      symbolRef.current = targetSym;
      setSymbol(targetSym);
    }
    tabRef.current = nextTab;
    setTab(nextTab);
  };

  // Picks filters
  const [horizon, setHorizon] = useState<"SHORT_TERM" | "LONG_TERM">("SHORT_TERM");
  const [sortBy, setSortBy] = useState<"score" | "upside" | "risk">("score");
  const [sectorFilter, setSectorFilter] = useState<string>("ALL");
  const [faVerifiedOnly, setFaVerifiedOnly] = useState(true);

  // Universal NSE/BSE Search
  const [search, setSearch] = useState("");
  const [remoteHits, setRemoteHits] = useState<SearchHit[]>([]);
  const [isSearchingRemote, setIsSearchingRemote] = useState(false);
  const [loadingCustomSym, setLoadingCustomSym] = useState<string | null>(null);

  // Sync status
  const [syncMsg, setSyncMsg] = useState<string>("");
  const [isSyncing, setIsSyncing] = useState(false);
  const [isScanningExt, setIsScanningExt] = useState(false);
  const [isSyncingFund, setIsSyncingFund] = useState(false);

  useEffect(() => {
    tabRef.current = tab;
  }, [tab]);

  useEffect(() => {
    symbolRef.current = symbol;
  }, [symbol]);

  useEffect(() => {
    searchRef.current = search;
  }, [search]);

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (searchRef.current.trim().length > 0) {
        setSearch("");
        setRemoteHits([]);
        return true;
      }
      const prev = navStackRef.current.pop();
      if (prev) {
        symbolRef.current = prev.symbol;
        tabRef.current = prev.tab;
        setSymbol(prev.symbol);
        setTab(prev.tab);
        return true;
      }
      if (tabRef.current !== "market") {
        tabRef.current = "market";
        setTab("market");
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, []);

  // Stock Detail overlays & per-stock live news
  const [showSMA200, setShowSMA200] = useState(true);
  const [showBB, setShowBB] = useState(false);
  const [stockNewsMap, setStockNewsMap] = useState<Record<string, NewsItem[]>>({});
  const [loadingNewsSym, setLoadingNewsSym] = useState<string | null>(null);
  const [enrichMap, setEnrichMap] = useState<Record<string, FundamentalEnrichment>>({});
  const [loadingEnrichSym, setLoadingEnrichSym] = useState<string | null>(null);

  // Analyst chat state
  const [question, setQuestion] = useState("");
  const [isAsking, setIsAsking] = useState(false);
  const [chat, setChat] = useState<Array<{ role: "user" | "ai"; text: string; meta?: string }>>([
    {
      role: "ai",
      text: "Welcome to ArthaAI v3.1 Standalone Analyst. Covers NIFTY 50, NEXT 50, MIDCAP 150, SMALLCAP 250 (ALL 500), plus universal NSE/BSE search, live VIX/macro regime, and optional nightly GitHub Actions IC calibration.",
      meta: "On-device grounded v3.1",
    },
  ]);

  // Portfolio, Watchlist & Alerts forms
  const [hSym, setHSym] = useState("");
  const [hQty, setHQty] = useState("");
  const [hPx, setHPx] = useState("");
  const [hType, setHType] = useState<"ACTUAL" | "HYPOTHETICAL">("ACTUAL");
  const [wSym, setWSym] = useState("");
  const [aSym, setASym] = useState("");
  const [aType, setAType] = useState<LocalAlertRule["alert_type"]>("PRICE_ABOVE");
  const [aThresh, setAThresh] = useState("");

  // Settings form
  const [draft, setDraft] = useState<LocalSettings>(DEFAULT_SETTINGS);
  const [settingsMsg, setSettingsMsg] = useState("");
  const didBoot = useRef(false);

  const persist = async (next: PersistedState) => {
    setStore(next);
    await savePersistedState(next);
  };

  const runExtScan = async (
    universe: ScanUniverse,
    benchBars = snap.benchBars,
    baseExt = extCacheRef.current
  ) => {
    if (isScanningExt || universe === "NIFTY50") return;
    setIsScanningExt(true);
    try {
      const { updated, scanned } = await scanExtendedUniverse(universe, benchBars, baseExt, (m) => setSyncMsg(m));
      extCacheRef.current = updated;
      setExtCache(updated);
      setSyncMsg(`Scanned ${scanned} ${universe} stocks (${Object.keys(updated).length} cached)`);
      setTimeout(() => setSyncMsg(""), 4500);
    } catch {
      setSyncMsg("Extended scan paused (offline / throttled)");
      setTimeout(() => setSyncMsg(""), 3500);
    } finally {
      setIsScanningExt(false);
    }
  };

  const triggerLiveSync = async (
    activeStore: PersistedState,
    baseSnap: StandaloneSnapshot,
    currentBars: Record<string, CachedBarsEntry>
  ) => {
    if (isSyncing) return;
    setIsSyncing(true);
    setSyncMsg("Refreshing core 50 + macro regime (^INDIAVIX, FX, Crude, US10Y)...");
    try {
      // 1. Optional nightly GitHub Actions snapshot (fast <1s download when configured)
      let pip: PipelineSnapshotPayload | null = null;
      if (activeStore.settings.pipelineSnapshotUrl.trim()) {
        setSyncMsg("Downloading nightly calibrated snapshot...");
        pip = await fetchPipelineSnapshot(activeStore.settings.pipelineSnapshotUrl);
        if (pip) {
          setPipelineData(pip);
          if (pip.macro) setMacro(pip.macro);
          if (pip.extended_picks && pip.extended_picks.length > 0) {
            const nextExt: Record<string, ExtStockSummary> = { ...extCacheRef.current };
            for (const row of pip.extended_picks) nextExt[row.symbol] = row;
            extCacheRef.current = nextExt;
            setExtCache(nextExt);
            await saveExtScanCache(nextExt);
          }
        }
      }

      // 2. Macro + Core 50 refresh in parallel
      const [macroRes, coreRes] = await Promise.all([
        pip?.macro ? Promise.resolve(pip.macro) : fetchMacroRegime(),
        refreshLiveSnapshot(baseSnap, activeStore.settings, currentBars, activeStore.cachedFundamentals, (m) => setSyncMsg(m)),
      ]);
      setMacro(macroRes);
      const { snapshot: updated, updatedBarsCache } = coreRes;
      barsCacheRef.current = updatedBarsCache;
      setSnap(updated);

      // 3. Re-evaluate alerts & log forward paper-trade picks (zero hindsight!)
      const triggered = evaluateAlerts(updated, activeStore.alerts);
      const niftyNow = updated.indices.find((i) => i.index_symbol === "NIFTY50")?.value || 0;
      const today = updated.indices[0]?.as_of || new Date().toISOString().slice(0, 10);
      const mergedST = buildMergedPicks(
        updated,
        extCacheRef.current,
        customStocks,
        new Set(activeStore.pinnedCustom.map((p) => p.symbol)),
        activeStore.settings.scanUniverse,
        "SHORT_TERM",
        false,
        pip?.core_scores
      );
      const mergedLT = buildMergedPicks(
        updated,
        extCacheRef.current,
        customStocks,
        new Set(activeStore.pinnedCustom.map((p) => p.symbol)),
        activeStore.settings.scanUniverse,
        "LONG_TERM",
        true,
        pip?.core_scores
      );
      const nextLedger =
        updated.realSyncedCount >= 10
          ? appendDailyForwardPicks(activeStore.forwardLedger, mergedST, mergedLT, niftyNow, today)
          : activeStore.forwardLedger;

      const nextStore: PersistedState = {
        ...activeStore,
        triggeredAlerts: triggered,
        forwardLedger: nextLedger,
        lastSyncAt: new Date().toISOString(),
      };
      await persist(nextStore);

      setSyncMsg(
        pip
          ? `Nightly pipeline synced (${pip.universe_size} stocks) + core ${updated.realSyncedCount}/50`
          : updated.realSyncedCount > 0
          ? `Synced ${updated.realSyncedCount}/50 + Macro (${macroRes.regime})${triggered.length ? ` • ${triggered.length} alert(s)` : ""}`
          : "Offline — showing cached/reference snapshot"
      );
      setTimeout(() => setSyncMsg(""), 4500);
    } catch {
      setSyncMsg("Offline — showing cached/reference snapshot");
      setTimeout(() => setSyncMsg(""), 4000);
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSyncFundamentals = async () => {
    if (isSyncingFund) return;
    if (!draft.fmpApiKey.trim() && !draft.alphaVantageApiKey.trim()) {
      setSettingsMsg("Add an FMP or Alpha Vantage key first, then tap Sync Live Fundamentals.");
      return;
    }
    setIsSyncingFund(true);
    setSettingsMsg("Fetching live ratios for top 15 stocks...");
    try {
      const savedSettings: LocalSettings = {
        ...draft,
        llmProvider: (["none", "openai", "gemini", "replicate"].includes(draft.llmProvider.toLowerCase())
          ? draft.llmProvider.toLowerCase()
          : "none") as LocalSettings["llmProvider"],
      };
      const { updated, hits } = await syncLiveFundamentals(savedSettings, store.cachedFundamentals, 15, (m) => setSettingsMsg(m));
      const nextStore: PersistedState = { ...store, settings: savedSettings, cachedFundamentals: updated };
      await persist(nextStore);
      setSnap(buildInstantSnapshot(savedSettings.weights, barsCacheRef.current, updated));
      setSettingsMsg(hits > 0 ? `Loaded live fundamentals for ${hits} stocks & recalculated Fair Values.` : "No ratios returned (verify API key / quota).");
    } catch {
      setSettingsMsg("Failed to fetch live fundamentals.");
    } finally {
      setIsSyncingFund(false);
    }
  };

  useEffect(() => {
    if (didBoot.current) return;
    didBoot.current = true;
    (async () => {
      const [loaded, cachedBars, cachedExt] = await Promise.all([
        loadPersistedState(),
        loadCachedBars(),
        loadExtScanCache(),
      ]);
      barsCacheRef.current = cachedBars;
      extCacheRef.current = cachedExt;
      setExtCache(cachedExt);
      setStore(loaded);
      setDraft(loaded.settings);
      const bootSnap = buildInstantSnapshot(loaded.settings.weights, cachedBars, loaded.cachedFundamentals);
      setSnap(bootSnap);
      // Hydrate pinned custom stocks quietly in background
      if (loaded.pinnedCustom.length > 0) {
        for (const p of loaded.pinnedCustom.slice(0, 5)) {
          analyzeCustomStock({ ...p, inUniverse: false }, bootSnap.benchBars, loaded.settings, loaded.cachedFundamentals[p.symbol]).then((res) => {
            if (res) setCustomStocks((prev) => ({ ...prev, [p.symbol]: res }));
          });
        }
      }
      triggerLiveSync(loaded, bootSnap, cachedBars);
    })();
  }, []);

  // Debounced Universal NSE/BSE Search
  useEffect(() => {
    const q = search.trim();
    if (q.length < 2) {
      setRemoteHits([]);
      setIsSearchingRemote(false);
      return;
    }
    let cancelled = false;
    setIsSearchingRemote(true);
    const timer = setTimeout(async () => {
      const hits = await searchAnyIndianStock(q);
      if (!cancelled) {
        setRemoteHits(hits);
        setIsSearchingRemote(false);
      }
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [search]);

  const backtest: BacktestResult | null = useMemo(
    () => (tab === "backtest" ? runOnDeviceBacktest(snap, 25) : null),
    [tab, snap.lastUpdated, snap.realSyncedCount]
  );

  const openStock = async (sym: string, nameHint?: string) => {
    const upper = sym.toUpperCase();
    setSearch("");
    setRemoteHits([]);
    navigate("detail", upper);
    // Lazy-load full 2y/5y candlestick bars if user taps an extended NIFTY 500 stock not in core 50!
    if (!snap.stocks[upper] && !customStocks[upper]) {
      setLoadingCustomSym(upper);
      setSyncMsg(`Loading full chart for ${upper}...`);
      try {
        const res = await analyzeCustomStock(
          { symbol: upper, yahooTicker: `${upper}.NS`, name: nameHint || extCache[upper]?.name || upper, exchange: "NSE", inUniverse: false },
          snap.benchBars,
          store.settings,
          store.cachedFundamentals[upper]
        );
        if (res) setCustomStocks((prev) => ({ ...prev, [upper]: res }));
      } finally {
        setLoadingCustomSym(null);
        setSyncMsg("");
      }
    }
  };

  const openCustomHit = async (hit: SearchHit) => {
    if (hit.inUniverse && snap.stocks[hit.symbol]) {
      openStock(hit.symbol);
      return;
    }
    if (customStocks[hit.symbol]) {
      openStock(hit.symbol);
      return;
    }
    setLoadingCustomSym(hit.symbol);
    setSyncMsg(`Analyzing ${hit.name} (${hit.yahooTicker}) live...`);
    try {
      const analyzed = await analyzeCustomStock(hit, snap.benchBars, store.settings, store.cachedFundamentals[hit.symbol]);
      if (analyzed) {
        setCustomStocks((prev) => ({ ...prev, [hit.symbol]: analyzed }));
        setSearch("");
        setRemoteHits([]);
        navigate("detail", hit.symbol);
        setSyncMsg(`Loaded real EOD analysis for ${hit.symbol} (${hit.exchange})`);
      } else {
        setSyncMsg(`Could not load bars for ${hit.yahooTicker}`);
      }
      setTimeout(() => setSyncMsg(""), 4000);
    } finally {
      setLoadingCustomSym(null);
    }
  };

  const togglePinCustom = async (st: StockAnalysis) => {
    const sym = st.stock.symbol;
    const isPinned = store.pinnedCustom.some((p) => p.symbol === sym);
    const nextPinned = isPinned
      ? store.pinnedCustom.filter((p) => p.symbol !== sym)
      : [{ symbol: sym, yahooTicker: `${sym}.NS`, name: st.stock.name, exchange: "NSE" }, ...store.pinnedCustom];
    await persist({ ...store, pinnedCustom: nextPinned });
  };

  const loadPerStockLiveNews = async (sym: string, name: string) => {
    setLoadingNewsSym(sym);
    try {
      const items = await fetchPerStockNews(sym, name);
      setStockNewsMap((prev) => ({ ...prev, [sym]: items }));
    } finally {
      setLoadingNewsSym(null);
    }
  };

  const runFundamentalEnrichment = async (sym: string, name: string) => {
    setLoadingEnrichSym(sym);
    try {
      const res = await enrichStockFundamentals(sym, name, store.settings);
      setEnrichMap((prev) => ({ ...prev, [sym]: res }));
    } finally {
      setLoadingEnrichSym(null);
    }
  };

  const pinnedSet = useMemo(() => new Set(store.pinnedCustom.map((p) => p.symbol)), [store.pinnedCustom]);
  const mergedPicksAll = useMemo(
    () =>
      buildMergedPicks(
        snap,
        extCache,
        customStocks,
        pinnedSet,
        store.settings.scanUniverse,
        horizon,
        faVerifiedOnly,
        pipelineData?.core_scores
      ),
    [snap, extCache, customStocks, pinnedSet, store.settings.scanUniverse, horizon, faVerifiedOnly, pipelineData]
  );

  const sectorOptions = useMemo(() => {
    const uniq = Array.from(new Set(mergedPicksAll.map((s) => s.sector))).sort();
    return ["ALL", ...uniq];
  }, [mergedPicksAll]);

  const filteredPicks: UnifiedPickRow[] = useMemo(() => {
    const filtered = sectorFilter === "ALL" ? mergedPicksAll : mergedPicksAll.filter((r) => r.sector === sectorFilter);
    const arr = [...filtered];
    if (sortBy === "upside") arr.sort((a, b) => b.upside_pct - a.upside_pct);
    else if (sortBy === "risk") arr.sort((a, b) => a.volatility_penalty - b.volatility_penalty || b.ai_score - a.ai_score);
    return arr.slice(0, 20);
  }, [mergedPicksAll, sectorFilter, sortBy]);

  const localSearchHits = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    const fromCore = Object.values(snap.stocks)
      .filter((s) => s.stock.symbol.toLowerCase().includes(q) || s.stock.name.toLowerCase().includes(q))
      .slice(0, 4)
      .map((s) => ({ symbol: s.stock.symbol, name: s.stock.name, price: s.stock.last_price, chg: s.stock.day_change_pct, tag: "N50" }));
    const fromExt = Object.values(extCache)
      .filter((e) => e.symbol.toLowerCase().includes(q) || e.name.toLowerCase().includes(q))
      .slice(0, 3)
      .map((e) => ({ symbol: e.symbol, name: e.name, price: e.last_price, chg: e.day_change_pct, tag: capLabel(e.cap_bucket) }));
    return [...fromCore, ...fromExt].slice(0, 6);
  }, [search, snap, extCache]);

  const ask = async (custom?: string) => {
    const q = (custom ?? question).trim();
    if (!q || isAsking) return;
    setQuestion("");
    setChat((c) => [...c, { role: "user", text: q }]);
    setIsAsking(true);
    try {
      const qLow = q.toLowerCase();
      // When asking for top short-term picks and extended universe is scanned, answer from ALL scanned caps!
      if ((qLow.includes("short-term") || qLow.includes("short term") || qLow.includes("top 5")) && mergedPicksAll.length > 50) {
        const top5 = mergedPicksAll.slice(0, 5);
        setChat((c) => [
          ...c,
          {
            role: "ai",
            text:
              `Top 5 Short-Term Opportunities (${store.settings.scanUniverse}, ${mergedPicksAll.length} stocks scanned):\n\n` +
              top5
                .map(
                  (r, i) =>
                    `${i + 1}. ${r.symbol} [${capLabel(r.cap_bucket)}] — ₹${r.current_price} | ${r.ai_score}/100 (${r.classification})\n   T1 ₹${r.target_1} | SL ₹${r.stop_loss} | R:R ${r.risk_reward_ratio}x | Hold ${r.hold_label} | ADTV ₹${r.adtv_cr_20} Cr`
                )
                .join("\n"),
            meta: `Multi-cap apples-to-apples TA+RS (${store.settings.scanUniverse})`,
          },
        ]);
        return;
      }
      const res = await answerOnDevice(q, snap, store.settings);
      setChat((c) => [...c, { role: "ai", text: res.answer, meta: `${res.mode} • ${res.citations.slice(0, 3).join(", ")}` }]);
    } finally {
      setIsAsking(false);
    }
  };

  const addHolding = async () => {
    const sym = hSym.trim().toUpperCase();
    const qty = Number(hQty);
    const px = Number(hPx);
    if ((!snap.stocks[sym] && !customStocks[sym] && !extCache[sym]) || qty <= 0 || px <= 0) return;
    const item: LocalHolding = {
      id: `${Date.now()}`,
      symbol: sym,
      holding_type: hType,
      quantity: qty,
      avg_buy_price: px,
      buy_date: new Date().toISOString().slice(0, 10),
    };
    setHSym("");
    setHQty("");
    setHPx("");
    await persist({ ...store, holdings: [item, ...store.holdings] });
  };

  const removeHolding = async (id: string) => {
    await persist({ ...store, holdings: store.holdings.filter((h) => h.id !== id) });
  };

  const addWatch = async (symRaw: string) => {
    const sym = symRaw.trim().toUpperCase();
    if ((!snap.stocks[sym] && !customStocks[sym] && !extCache[sym]) || store.watchlist.some((w) => w.symbol === sym)) return;
    setWSym("");
    await persist({ ...store, watchlist: [{ symbol: sym, added_at: new Date().toISOString().slice(0, 10) }, ...store.watchlist] });
  };

  const removeWatch = async (sym: string) => {
    await persist({ ...store, watchlist: store.watchlist.filter((w) => w.symbol !== sym) });
  };

  const addAlertRule = async () => {
    const sym = aSym.trim().toUpperCase();
    if (!snap.stocks[sym]) return;
    const meta = ALERT_TYPES.find((t) => t.key === aType);
    const thresh = aThresh.trim() ? Number(aThresh) : undefined;
    if (meta?.needsThreshold && (thresh == null || Number.isNaN(thresh) || thresh <= 0)) return;
    const rule: LocalAlertRule = { id: `rule-${Date.now()}`, symbol: sym, alert_type: aType, threshold_value: meta?.needsThreshold ? thresh : undefined };
    const nextRules = [rule, ...store.alerts];
    setASym("");
    setAThresh("");
    await persist({ ...store, alerts: nextRules, triggeredAlerts: evaluateAlerts(snap, nextRules) });
  };

  const removeAlertRule = async (id: string) => {
    await persist({
      ...store,
      alerts: store.alerts.filter((r) => r.id !== id),
      triggeredAlerts: store.triggeredAlerts.filter((t) => t.ruleId !== id),
    });
  };

  const adjustWeight = (key: keyof LocalSettings["weights"], delta: number) => {
    setDraft((prev) => ({
      ...prev,
      weights: { ...prev.weights, [key]: Math.max(0.05, Math.min(0.75, Math.round((prev.weights[key] + delta) * 100) / 100)) },
    }));
  };

  const switchUniverse = async (u: ScanUniverse) => {
    const nextSettings = { ...store.settings, scanUniverse: u };
    await persist({ ...store, settings: nextSettings });
    setDraft(nextSettings);
    const hasExtForU = u === "NIFTY50" || Object.values(extCacheRef.current).some((e) => (u === "NIFTY100" ? e.cap_bucket === "NEXT50" : u === "NIFTY500" ? true : e.cap_bucket === u));
    if (!hasExtForU) runExtScan(u, snap.benchBars, extCacheRef.current);
  };

  const detail = customStocks[symbol] || snap.stocks[symbol] || snap.stocks.ICICIBANK;
  const detailNews = stockNewsMap[detail?.stock.symbol] ?? detail?.news ?? [];
  const activeEnrich: FundamentalEnrichment | null = detail
    ? enrichMap[detail.stock.symbol] || pipelineData?.fundamental_enrichments?.[detail.stock.symbol] || null
    : null;
  const effectiveFundScore = detail?.fundamentals.has_fundamentals
    ? Math.max(0, Math.min(100, Math.round((detail.fundamentals.fundamental_score + (activeEnrich?.catalyst_delta || 0)) * 10) / 10))
    : null;
  const isDetailCustom = Boolean(detail && !detail.stock.in_nifty50 && !detail.stock.in_sensex);
  const isDetailPinned = Boolean(detail && pinnedSet.has(detail.stock.symbol));

  const pfRows = store.holdings.map((h) => {
    const cmp = (customStocks[h.symbol] || snap.stocks[h.symbol])?.stock.last_price || extCache[h.symbol]?.last_price || h.avg_buy_price;
    const inv = h.quantity * h.avg_buy_price;
    const cur = h.quantity * cmp;
    return { ...h, cmp, inv, cur, pnl: cur - inv, pnlPct: inv > 0 ? ((cur - inv) / inv) * 100 : 0 };
  });
  const totInv = pfRows.reduce((s, r) => s + r.inv, 0);
  const totCur = pfRows.reduce((s, r) => s + r.cur, 0);
  const totPnl = totCur - totInv;

  const niftyNow = snap.indices.find((i) => i.index_symbol === "NIFTY50")?.value || 0;
  const hdrTone = statusTone(pipelineData ? "PIPELINE" : snap.overallStatus);
  const wSumDraft = draft.weights.technical + draft.weights.fundamental + draft.weights.sentiment + draft.weights.relative_strength;

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style="light" />
      <View style={[styles.header, styles.rowBetween]}>
        <View>
          <View style={styles.rowCenter}>
            <Text style={styles.brand}>ArthaAI</Text>
            <View style={[styles.pill, { backgroundColor: hdrTone.bg, marginLeft: 8 }]}>
              <Text style={{ fontSize: 9.5, fontWeight: "700", color: hdrTone.fg }}>
                {pipelineData ? "IC-PIPELINE" : snap.overallStatus}
              </Text>
            </View>
          </View>
          <Text style={styles.sub}>
            v3.1 • {snap.realSyncedCount + Object.keys(extCache).length} stocks • {macro?.regime || "ALL NSE/BSE"}
          </Text>
        </View>
        <View style={styles.rowCenter}>
          <TouchableOpacity style={styles.hdrBtn} onPress={() => triggerLiveSync(store, snap, barsCacheRef.current)} disabled={isSyncing}>
            <Text style={styles.hdrBtnText}>{isSyncing ? "..." : "↻ Sync"}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.hdrBtn, { marginLeft: 6, borderColor: tab === "settings" ? colors.green : colors.border }]}
            onPress={() => {
              setDraft(store.settings);
              setSettingsMsg("");
              navigate("settings");
            }}
          >
            <Text style={[styles.hdrBtnText, tab === "settings" && { color: colors.green }]}>Settings</Text>
          </TouchableOpacity>
        </View>
      </View>

      {syncMsg ? (
        <View style={styles.syncBar}>
          <Text style={styles.syncText}>{syncMsg}</Text>
        </View>
      ) : null}

      {tab !== "analyst" && tab !== "settings" ? (
        <View style={styles.searchWrap}>
          <TextInput
            style={styles.searchInput}
            placeholder="Search ANY NSE/BSE stock (McLeod Russel, Trent, Dixon)..."
            placeholderTextColor={colors.textDim}
            value={search}
            onChangeText={setSearch}
            autoCapitalize="none"
          />
          {search.trim().length >= 2 && (localSearchHits.length > 0 || remoteHits.length > 0 || isSearchingRemote) ? (
            <View style={styles.searchDrop}>
              {localSearchHits.map((h) => (
                <TouchableOpacity key={`loc-${h.symbol}`} style={styles.searchRow} onPress={() => openStock(h.symbol, h.name)}>
                  <View style={{ flex: 1 }}>
                    <View style={styles.rowCenter}>
                      <Text style={styles.textBold}>{h.symbol}</Text>
                      <View style={[styles.miniTag, { backgroundColor: colors.greenSoft, marginLeft: 6 }]}>
                        <Text style={{ fontSize: 9, color: capColor(h.tag), fontWeight: "700" }}>{h.tag}</Text>
                      </View>
                    </View>
                    <Text style={styles.mutedSmall} numberOfLines={1}>{h.name}</Text>
                  </View>
                  <Text style={{ color: h.chg >= 0 ? colors.green : colors.red, fontSize: 12 }}>
                    {fmtINR(h.price)} ({fmtPct(h.chg)})
                  </Text>
                </TouchableOpacity>
              ))}
              {isSearchingRemote ? (
                <View style={[styles.searchRow, { justifyContent: "flex-start" }]}>
                  <ActivityIndicator size="small" color={colors.blue} />
                  <Text style={[styles.mutedSmall, { marginLeft: 8 }]}>Searching all NSE &amp; BSE stocks...</Text>
                </View>
              ) : null}
              {remoteHits
                .filter((rh) => !localSearchHits.some((lh) => lh.symbol === rh.symbol))
                .map((rh) => (
                  <TouchableOpacity key={`rem-${rh.yahooTicker}`} style={styles.searchRow} onPress={() => openCustomHit(rh)} disabled={loadingCustomSym === rh.symbol}>
                    <View style={{ flex: 1, marginRight: 8 }}>
                      <View style={styles.rowCenter}>
                        <Text style={styles.textBold}>{rh.symbol}</Text>
                        <View style={[styles.miniTag, { backgroundColor: colors.blueSoft, marginLeft: 6 }]}>
                          <Text style={{ fontSize: 9, color: colors.blue, fontWeight: "700" }}>{rh.exchange} • {rh.inUniverse ? "INDEX" : "CUSTOM"}</Text>
                        </View>
                      </View>
                      <Text style={styles.mutedSmall} numberOfLines={1}>{rh.name}</Text>
                    </View>
                    {loadingCustomSym === rh.symbol ? <ActivityIndicator size="small" color={colors.green} /> : <Text style={{ color: colors.blue, fontSize: 11.5, fontWeight: "700" }}>Analyze →</Text>}
                  </TouchableOpacity>
                ))}
            </View>
          ) : null}
        </View>
      ) : null}

      <ScrollView style={styles.body} contentContainerStyle={{ paddingBottom: 32 }}>
        {/* SCREEN 1: MARKET OVERVIEW */}
        {tab === "market" && (
          <>
            {macro ? (
              <View style={[styles.card, { borderColor: statusTone(macro.regime).fg }]}>
                <View style={styles.rowBetween}>
                  <Text style={[styles.cardTitle, { marginBottom: 0 }]}>Macro &amp; Volatility Regime</Text>
                  <View style={[styles.miniTag, { backgroundColor: statusTone(macro.regime).bg }]}>
                    <Text style={{ fontSize: 9.5, fontWeight: "800", color: statusTone(macro.regime).fg }}>{macro.regime}</Text>
                  </View>
                </View>
                <View style={[styles.rowBetween, { marginTop: 8 }]}>
                  <View style={{ alignItems: "center", flex: 1 }}>
                    <Text style={styles.tinyDim}>INDIA VIX</Text>
                    <Text style={[styles.textBold, { color: (macro.india_vix ?? 0) >= 20 ? colors.red : colors.green }]}>{macro.india_vix ?? "—"}</Text>
                  </View>
                  <View style={{ alignItems: "center", flex: 1 }}>
                    <Text style={styles.tinyDim}>USD/INR</Text>
                    <Text style={styles.textBold}>{macro.usd_inr ? `₹${macro.usd_inr}` : "—"}</Text>
                  </View>
                  <View style={{ alignItems: "center", flex: 1 }}>
                    <Text style={styles.tinyDim}>BRENT</Text>
                    <Text style={styles.textBold}>{macro.brent_usd ? `$${macro.brent_usd}` : "—"}</Text>
                  </View>
                  <View style={{ alignItems: "center", flex: 1 }}>
                    <Text style={styles.tinyDim}>US 10Y</Text>
                    <Text style={styles.textBold}>{macro.us_10y_pct ? `${macro.us_10y_pct}%` : "—"}</Text>
                  </View>
                </View>
                {macro.risk_notes[0] ? <Text style={[styles.mutedSmall, { marginTop: 6 }]}>{macro.risk_notes[0]}</Text> : null}
              </View>
            ) : null}

            {store.triggeredAlerts.length > 0 ? (
              <TouchableOpacity style={[styles.card, { borderColor: colors.amber, backgroundColor: colors.amberSoft }]} onPress={() => setTab("portfolio")}>
                <Text style={{ color: colors.amber, fontSize: 11, fontWeight: "800", marginBottom: 4 }}>
                  {store.triggeredAlerts.length} ACTIVE ALERT{store.triggeredAlerts.length > 1 ? "S" : ""} TRIGGERED
                </Text>
                {store.triggeredAlerts.slice(0, 2).map((a) => (
                  <Text key={a.id} style={[styles.mutedSmall, { color: colors.text }]}>• {a.message}</Text>
                ))}
              </TouchableOpacity>
            ) : null}

            {snap.indices.map((idx) => {
              const t = statusTone(idx.data_status);
              return (
                <View key={idx.index_symbol} style={styles.card}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.mutedBold}>{idx.display_name}</Text>
                    <View style={[styles.miniTag, { backgroundColor: t.bg }]}>
                      <Text style={{ fontSize: 9.5, fontWeight: "700", color: t.fg }}>{idx.data_status} • {idx.as_of}</Text>
                    </View>
                  </View>
                  <Text style={styles.heroVal}>{idx.value.toLocaleString("en-IN", { minimumFractionDigits: 2 })}</Text>
                  <Text style={{ color: idx.change_pct >= 0 ? colors.green : colors.red, fontWeight: "600", fontSize: 13 }}>
                    {idx.change >= 0 ? "+" : ""}{idx.change.toFixed(2)} ({fmtPct(idx.change_pct)}) • {idx.market_trend}
                  </Text>
                </View>
              );
            })}

            <View style={styles.grid2}>
              <View style={[styles.card, { flex: 1, marginRight: 6 }]}>
                <Text style={styles.cardTitle}>Breadth (N50)</Text>
                <Text style={styles.bigNum}>{snap.breadth.ratio} A/D</Text>
                <View style={styles.breadthBar}>
                  <View style={{ flex: Math.max(1, snap.breadth.advancers), backgroundColor: colors.green }} />
                  <View style={{ flex: Math.max(0.2, snap.breadth.unchanged), backgroundColor: colors.textDim }} />
                  <View style={{ flex: Math.max(1, snap.breadth.decliners), backgroundColor: colors.red }} />
                </View>
                <Text style={styles.mutedSmall}>Adv {snap.breadth.advancers} • Dec {snap.breadth.decliners}</Text>
              </View>
              <View style={[styles.card, { flex: 1, marginLeft: 6 }]}>
                <Text style={styles.cardTitle}>Sentiment (4 Feeds)</Text>
                <Text style={[styles.bigNum, { color: scoreColor(snap.sentimentSummary.score) }]}>{Math.round(snap.sentimentSummary.score)}/100</Text>
                <Text style={styles.text}>{snap.sentimentSummary.label}</Text>
                <Text style={styles.mutedSmall}>{snap.sentimentSummary.count} headlines</Text>
              </View>
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Top Gainers (NIFTY 50)</Text>
              {Object.values(snap.stocks)
                .sort((a, b) => b.stock.day_change_pct - a.stock.day_change_pct)
                .slice(0, 5)
                .map((g) => (
                  <TouchableOpacity key={g.stock.symbol} style={styles.listRow} onPress={() => openStock(g.stock.symbol)}>
                    <View>
                      <Text style={styles.textBold}>{g.stock.symbol}</Text>
                      <Text style={styles.mutedSmall}>{g.stock.sector}</Text>
                    </View>
                    <View style={{ alignItems: "flex-end" }}>
                      <Text style={styles.textBold}>{fmtINR(g.stock.last_price)}</Text>
                      <Text style={{ color: colors.green, fontSize: 12 }}>{fmtPct(g.stock.day_change_pct)}</Text>
                    </View>
                  </TouchableOpacity>
                ))}
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Top Losers (NIFTY 50)</Text>
              {Object.values(snap.stocks)
                .sort((a, b) => a.stock.day_change_pct - b.stock.day_change_pct)
                .slice(0, 5)
                .map((g) => (
                  <TouchableOpacity key={g.stock.symbol} style={styles.listRow} onPress={() => openStock(g.stock.symbol)}>
                    <View>
                      <Text style={styles.textBold}>{g.stock.symbol}</Text>
                      <Text style={styles.mutedSmall}>{g.stock.sector}</Text>
                    </View>
                    <View style={{ alignItems: "flex-end" }}>
                      <Text style={styles.textBold}>{fmtINR(g.stock.last_price)}</Text>
                      <Text style={{ color: colors.red, fontSize: 12 }}>{fmtPct(g.stock.day_change_pct)}</Text>
                    </View>
                  </TouchableOpacity>
                ))}
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Latest Indian Market News</Text>
              {snap.news.slice(0, 8).map((n) => (
                <TouchableOpacity key={n.id} style={styles.listRow} onPress={() => n.url && Linking.openURL(n.url).catch(() => {})}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.text} numberOfLines={2}>{n.headline}</Text>
                    <Text style={[styles.mutedSmall, { marginTop: 3 }]}>
                      {n.sentiment_label} • {n.source} • {n.published_at}{n.symbol ? ` • ${n.symbol}` : ""}
                    </Text>
                  </View>
                </TouchableOpacity>
              ))}
            </View>
          </>
        )}

        {/* SCREEN 2: MULTI-CAP AI STOCK PICKS (UP TO 500 STOCKS + PINNED CUSTOM) */}
        {tab === "picks" && (
          <>
            <View style={styles.chipRow}>
              {UNIVERSE_OPTS.map((u) => (
                <TouchableOpacity
                  key={u.key}
                  style={[styles.chip, store.settings.scanUniverse === u.key && styles.chipActive]}
                  onPress={() => switchUniverse(u.key)}
                >
                  <Text style={{ fontSize: 10.5, fontWeight: "700", color: store.settings.scanUniverse === u.key ? colors.green : colors.textMuted }}>
                    {u.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <View style={[styles.card, { paddingVertical: 10, paddingHorizontal: 12 }]}>
              <View style={styles.rowBetween}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={styles.textBold}>
                    {mergedPicksAll.length} Stocks Ranked ({store.settings.scanUniverse})
                  </Text>
                  <Text style={[styles.mutedSmall, { fontSize: 10.5 }]}>
                    {horizon === "SHORT_TERM"
                      ? "Swing setup: TA + 21D IC + RS + News • R:R≥1.4x gate • ATR hold window"
                      : faVerifiedOnly
                      ? "FA-verified compounders (Valuation + ROE + Growth + LT Trend)"
                      : "LT structural (63D IC + 200-DMA slope + lower vol; TA-only flagged)"}
                  </Text>
                </View>
                {store.settings.scanUniverse !== "NIFTY50" ? (
                  <TouchableOpacity
                    style={[styles.miniChip, { borderColor: colors.blue }]}
                    onPress={() => runExtScan(store.settings.scanUniverse, snap.benchBars, extCacheRef.current)}
                    disabled={isScanningExt}
                  >
                    <Text style={{ color: colors.blue, fontSize: 11, fontWeight: "700" }}>
                      {isScanningExt ? "Scanning..." : "Scan Universe"}
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            </View>

            <View style={styles.toggleRow}>
              {(["SHORT_TERM", "LONG_TERM"] as const).map((hz) => (
                <TouchableOpacity key={hz} style={[styles.toggleBtn, horizon === hz && styles.toggleActive]} onPress={() => setHorizon(hz)}>
                  <Text style={{ color: horizon === hz ? colors.green : colors.textMuted, fontWeight: "700", fontSize: 13 }}>
                    {hz === "SHORT_TERM" ? "Short-Term" : "Long-Term"}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <View style={styles.chipRow}>
              {([["score", "Top Score"], ["upside", "Highest Upside"], ["risk", "Lowest Risk"]] as const).map(([k, lbl]) => (
                <TouchableOpacity key={k} style={[styles.chip, sortBy === k && styles.chipActive]} onPress={() => setSortBy(k)}>
                  <Text style={{ fontSize: 11, color: sortBy === k ? colors.green : colors.textMuted, fontWeight: "600" }}>{lbl}</Text>
                </TouchableOpacity>
              ))}
              {horizon === "LONG_TERM" ? (
                <TouchableOpacity
                  style={[styles.chip, faVerifiedOnly && styles.chipActive]}
                  onPress={() => setFaVerifiedOnly((v) => !v)}
                >
                  <Text style={{ fontSize: 11, color: faVerifiedOnly ? colors.green : colors.textMuted, fontWeight: "600" }}>
                    {faVerifiedOnly ? "FA Only ✓" : "Incl. TA-Only"}
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>

            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
              {sectorOptions.map((sec) => (
                <TouchableOpacity key={sec} style={[styles.chip, { marginRight: 6 }, sectorFilter === sec && styles.chipActive]} onPress={() => setSectorFilter(sec)}>
                  <Text style={{ fontSize: 10.5, color: sectorFilter === sec ? colors.green : colors.textMuted, fontWeight: "600" }}>
                    {sec === "ALL" ? "All Sectors" : sec}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>

            {filteredPicks.map((r, i) => {
              const b = badgeBg(r.classification);
              return (
                <TouchableOpacity key={r.symbol} style={styles.card} onPress={() => openStock(r.symbol, r.company_name)}>
                  <View style={styles.rowBetween}>
                    <View style={{ flex: 1, marginRight: 8 }}>
                      <View style={styles.rowCenter}>
                        <Text style={styles.textBold}>#{i + 1} {r.symbol}</Text>
                        <View style={[styles.miniTag, { backgroundColor: "rgba(148,163,184,0.14)", marginLeft: 6 }]}>
                          <Text style={{ fontSize: 8.5, color: capColor(r.cap_bucket), fontWeight: "800" }}>{capLabel(r.cap_bucket)}</Text>
                        </View>
                        <View style={[styles.miniTag, { backgroundColor: r.has_fundamentals ? colors.greenSoft : colors.amberSoft, marginLeft: 4 }]}>
                          <Text style={{ fontSize: 8.5, color: r.has_fundamentals ? colors.green : colors.amber, fontWeight: "700" }}>
                            {r.has_fundamentals ? "TA+FA" : "TA-ONLY"}
                          </Text>
                        </View>
                        {r.catalyst_delta !== 0 ? (
                          <View style={[styles.miniTag, { backgroundColor: r.catalyst_delta > 0 ? colors.greenSoft : colors.redSoft, marginLeft: 4 }]}>
                            <Text style={{ fontSize: 8.5, color: r.catalyst_delta > 0 ? colors.green : colors.red, fontWeight: "700" }}>
                              N {r.catalyst_delta > 0 ? "+" : ""}{r.catalyst_delta.toFixed(1)}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={styles.mutedSmall} numberOfLines={1}>{r.company_name} • {r.sector}</Text>
                    </View>
                    <View style={[styles.scoreRing, { borderColor: scoreColor(r.ai_score) }]}>
                      <Text style={{ color: scoreColor(r.ai_score), fontWeight: "800", fontSize: 14 }}>{Math.round(r.ai_score)}</Text>
                    </View>
                  </View>
                  <View style={[styles.rowBetween, { marginTop: 9 }]}>
                    <Text style={styles.textBold}>
                      {fmtINR(r.current_price)}{" "}
                      <Text style={{ color: r.day_change_pct >= 0 ? colors.green : colors.red, fontSize: 12 }}>
                        {fmtPct(r.day_change_pct)}
                      </Text>
                    </Text>
                    <View style={[styles.pill, { backgroundColor: b.bg }]}>
                      <Text style={{ color: b.fg, fontSize: 10, fontWeight: "700" }}>{r.classification}</Text>
                    </View>
                  </View>
                  <View style={[styles.rowBetween, { marginTop: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.border }]}>
                    <Text style={styles.mutedSmall}>
                      {horizon === "SHORT_TERM"
                        ? `T ${Math.round(r.technical_score)} • RS ${Math.round(r.relative_strength_score)} • R:R ${r.risk_reward_ratio}x`
                        : `F ${r.fundamental_score != null ? Math.round(r.fundamental_score) : "—"} • T ${Math.round(r.technical_score)} • Wk ${r.weekly_trend === "BULLISH" ? "↑" : r.weekly_trend === "BEARISH" ? "↓" : "→"}`}
                    </Text>
                    <Text style={styles.mutedSmall}>
                      {horizon === "SHORT_TERM" ? `T1 ${fmtINR(r.target_1)} | SL ${fmtINR(r.stop_loss)}` : r.fair_value_mid ? `FV ${fmtINR(r.fair_value_mid)}` : "No FA"}
                    </Text>
                  </View>
                  <View style={{ marginTop: 6, paddingTop: 6, borderTopWidth: 1, borderTopColor: "rgba(148,163,184,0.12)" }}>
                    <Text style={{ color: colors.blue, fontSize: 10.5, fontWeight: "700" }}>
                      Hold: {r.hold_label}
                    </Text>
                    <Text style={[styles.mutedSmall, { fontSize: 10 }]} numberOfLines={2}>
                      {r.hold_rationale}
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </>
        )}

        {/* SCREEN 3: STOCK RESEARCH */}
        {tab === "detail" && detail && (
          <>
            {loadingCustomSym === symbol ? (
              <View style={[styles.card, { alignItems: "center", paddingVertical: 18 }]}>
                <ActivityIndicator color={colors.green} />
                <Text style={[styles.mutedSmall, { marginTop: 6 }]}>Fetching full candlestick history for {symbol}...</Text>
              </View>
            ) : null}
            <View style={styles.card}>
              <View style={styles.rowBetween}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <View style={styles.rowCenter}>
                    <Text style={styles.heroVal}>{detail.stock.symbol}</Text>
                    {isDetailCustom ? (
                      <View style={[styles.miniTag, { backgroundColor: colors.blueSoft, marginLeft: 8 }]}>
                        <Text style={{ fontSize: 9.5, color: colors.blue, fontWeight: "700" }}>EXT/CUSTOM</Text>
                      </View>
                    ) : null}
                  </View>
                  <Text style={styles.muted}>{detail.stock.name}</Text>
                </View>
                <View style={{ alignItems: "flex-end", gap: 6 }}>
                  <TouchableOpacity style={styles.hdrBtn} onPress={() => addWatch(detail.stock.symbol)}>
                    <Text style={styles.hdrBtnText}>+ Watch</Text>
                  </TouchableOpacity>
                  {isDetailCustom ? (
                    <TouchableOpacity
                      style={[styles.hdrBtn, { borderColor: isDetailPinned ? colors.green : colors.blue }]}
                      onPress={() => togglePinCustom(detail)}
                    >
                      <Text style={{ fontSize: 10.5, fontWeight: "700", color: isDetailPinned ? colors.green : colors.blue }}>
                        {isDetailPinned ? "Pinned ✓" : "+ Pin to Picks"}
                      </Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
              </View>
              <View style={[styles.rowCenter, { marginTop: 6 }]}>
                <Text style={[styles.heroVal, { fontSize: 26 }]}>{fmtINR(detail.stock.last_price)}</Text>
                <Text style={{ color: detail.stock.day_change_pct >= 0 ? colors.green : colors.red, marginLeft: 10, fontWeight: "700" }}>
                  {fmtPct(detail.stock.day_change_pct)}
                </Text>
              </View>
              <Text style={styles.mutedSmall}>
                {detail.stock.sector} • {detail.stock.data_status} ({detail.stock.quote_timestamp}) • {detail.bars.length} bars • ADTV ₹{detail.technicals.adtv_cr_20} Cr/d ({detail.technicals.liquidity_tier})
              </Text>
            </View>

            <View style={styles.card}>
              <View style={[styles.rowBetween, { marginBottom: 8 }]}>
                <Text style={[styles.cardTitle, { marginBottom: 0 }]}>Candlestick + SMA 20/50 + S/R</Text>
                <View style={styles.rowCenter}>
                  <TouchableOpacity style={[styles.miniChip, showSMA200 && styles.chipActive]} onPress={() => setShowSMA200((v) => !v)}>
                    <Text style={{ fontSize: 10, color: showSMA200 ? colors.green : colors.textMuted, fontWeight: "700" }}>SMA200</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={[styles.miniChip, { marginLeft: 6 }, showBB && styles.chipActive]} onPress={() => setShowBB((v) => !v)}>
                    <Text style={{ fontSize: 10, color: showBB ? colors.green : colors.textMuted, fontWeight: "700" }}>BB</Text>
                  </TouchableOpacity>
                </View>
              </View>
              <CandlestickSvgChart
                bars={detail.bars}
                supports={detail.technicals.support_levels}
                resistances={detail.technicals.resistance_levels}
                showSMA200={showSMA200}
                showBB={showBB}
              />
            </View>

            {(detail.events.dividends_ttm_total > 0 || detail.events.recent_splits.length > 0) ? (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Corporate Actions (Yahoo Verified)</Text>
                <Text style={styles.mutedSmall}>
                  TTM Dividend: ₹{detail.events.dividends_ttm_total}
                  {detail.events.last_dividend ? ` (Last: ₹${detail.events.last_dividend.amount} on ${detail.events.last_dividend.date})` : ""}
                </Text>
                {detail.events.recent_splits.length > 0 ? (
                  <Text style={[styles.mutedSmall, { marginTop: 4, color: colors.blue }]}>
                    Splits: {detail.events.recent_splits.map((sp) => `${sp.ratio} (${sp.date})`).join(" • ")}
                  </Text>
                ) : null}
              </View>
            ) : null}

            <View style={styles.grid2}>
              <View style={[styles.card, { flex: 1, marginRight: 6 }]}>
                <Text style={styles.cardTitle}>Short-Term</Text>
                <Text style={[styles.bigNum, { color: scoreColor(detail.short_term.ai_score) }]}>{detail.short_term.ai_score}/100</Text>
                <Text style={[styles.mutedSmall, { fontWeight: "700", color: badgeBg(detail.short_term.classification).fg }]}>{detail.short_term.classification}</Text>
                <Text style={styles.mutedSmall}>T1: {fmtINR(detail.short_term.target_1)} • T2: {fmtINR(detail.short_term.target_2)}</Text>
                <Text style={[styles.mutedSmall, { color: colors.red }]}>SL: {fmtINR(detail.short_term.stop_loss)} • R:R {detail.short_term.risk_reward_ratio}x</Text>
                <Text style={[styles.mutedSmall, { color: colors.blue, fontWeight: "700", marginTop: 4 }]}>Hold: {detail.short_term.hold_label}</Text>
                <Text style={[styles.mutedSmall, { fontSize: 9.5 }]}>{detail.short_term.hold_rationale}</Text>
              </View>
              <View style={[styles.card, { flex: 1, marginLeft: 6 }]}>
                <Text style={styles.cardTitle}>Long-Term</Text>
                <Text style={[styles.bigNum, { color: scoreColor(detail.long_term.ai_score) }]}>{detail.long_term.ai_score}/100</Text>
                <Text style={[styles.mutedSmall, { fontWeight: "700", color: badgeBg(detail.long_term.classification).fg }]}>{detail.long_term.classification}</Text>
                <Text style={styles.mutedSmall}>FV: {detail.fundamentals.has_fundamentals ? fmtINR(detail.long_term.fair_value_mid) : "No FA Key"}</Text>
                <Text style={styles.mutedSmall}>Conviction: {Math.round(detail.long_term.conviction_score)}/100</Text>
                <Text style={[styles.mutedSmall, { color: colors.blue, fontWeight: "700", marginTop: 4 }]}>Hold: {detail.long_term.hold_label}</Text>
                <Text style={[styles.mutedSmall, { fontSize: 9.5 }]}>{detail.long_term.hold_rationale}</Text>
              </View>
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                Technical ({detail.technicals.technical_score}/100) • {detail.technicals.trend_regime} • Wk {detail.technicals.weekly_trend}
              </Text>
              <View style={[styles.rowBetween, { flexWrap: "wrap", marginBottom: 6 }]}>
                <Text style={styles.mutedSmall}>Trend: {Math.round(detail.technicals.sub_scores.trend)}</Text>
                <Text style={styles.mutedSmall}>Mom: {Math.round(detail.technicals.sub_scores.momentum)}</Text>
                <Text style={styles.mutedSmall}>Vol: {Math.round(detail.technicals.sub_scores.volume)}</Text>
                <Text style={styles.mutedSmall}>Vlt: {Math.round(detail.technicals.sub_scores.volatility)}</Text>
                <Text style={styles.mutedSmall}>PA: {Math.round(detail.technicals.sub_scores.price_action)}</Text>
              </View>
              <Text style={styles.mutedSmall}>
                RSI {detail.technicals.rsi_14 ?? "—"} • ADX {detail.technicals.adx_14 ?? "—"} • ST {detail.technicals.supertrend_signal ?? "—"} • ATR ₹{detail.technicals.atr_14}
              </Text>
              <Text style={styles.mutedSmall}>
                Cross: {detail.technicals.cross_signal} • Div: {detail.technicals.divergence} • Struct: {detail.technicals.structure}
              </Text>
              <Text style={[styles.mutedSmall, { marginTop: 6, color: colors.green }]}>+ {detail.technicals.positive_factors.join(" | ") || "Neutral"}</Text>
              <Text style={[styles.mutedSmall, { marginTop: 4, color: colors.red }]}>− {detail.technicals.negative_factors.join(" | ") || "None"}</Text>
            </View>

            <View style={styles.card}>
              <View style={styles.rowBetween}>
                <Text style={styles.cardTitle}>
                  Fundamentals ({effectiveFundScore != null ? `${effectiveFundScore}/100` : "N/A"})
                  {activeEnrich?.catalyst_delta ? ` (${activeEnrich.catalyst_delta > 0 ? "+" : ""}${activeEnrich.catalyst_delta})` : ""}
                </Text>
                <View style={[styles.miniTag, { backgroundColor: detail.fundamentals.is_price_scaled ? colors.amberSoft : colors.blueSoft }]}>
                  <Text style={{ fontSize: 9, color: detail.fundamentals.is_price_scaled ? colors.amber : colors.blue, fontWeight: "700" }}>
                    {detail.fundamentals.source}{detail.fundamentals.is_price_scaled ? " • SCALED" : ""}
                  </Text>
                </View>
              </View>
              <Text style={[styles.mutedSmall, { color: colors.green, fontWeight: "700", marginBottom: 4 }]}>Model: {detail.fundamentals.valuation_model}</Text>
              <Text style={styles.mutedSmall}>
                P/E {detail.fundamentals.metrics.pe_ratio ?? "—"}x • P/B {detail.fundamentals.metrics.pb_ratio ?? "—"}x • EV/EBITDA {detail.fundamentals.metrics.ev_ebitda != null ? `${detail.fundamentals.metrics.ev_ebitda}x` : "N/A"}
              </Text>
              <Text style={styles.mutedSmall}>
                ROE {detail.fundamentals.metrics.roe_pct ?? "—"}% • ROCE {detail.fundamentals.metrics.roce_pct ?? "—"}% • D/E {detail.fundamentals.metrics.debt_to_equity ?? "—"}x • Div {detail.fundamentals.metrics.dividend_yield_pct ?? "—"}%
              </Text>
              <Text style={[styles.mutedSmall, { marginTop: 6 }]}>{detail.fundamentals.valuation_methodology}</Text>
              <Text style={[styles.mutedSmall, { color: colors.textDim, marginTop: 4 }]}>Period: {detail.fundamentals.reporting_period}</Text>

              <TouchableOpacity
                style={[styles.hdrBtn, { marginTop: 10, alignItems: "center", borderColor: colors.green }]}
                onPress={() => runFundamentalEnrichment(detail.stock.symbol, detail.stock.name)}
                disabled={loadingEnrichSym === detail.stock.symbol}
              >
                <Text style={{ color: colors.green, fontSize: 11.5, fontWeight: "700" }}>
                  {loadingEnrichSym === detail.stock.symbol ? "Reading Company News & Financials..." : "Read News & Published Financials"}
                </Text>
              </TouchableOpacity>

              {activeEnrich ? (
                <View style={{ marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.border }}>
                  <Text style={[styles.tinyBadge, { color: colors.blue, marginBottom: 4 }]}>
                    NEWS &amp; PUBLISHED STATEMENTS IMPACT: {activeEnrich.catalyst_delta >= 0 ? "+" : ""}{activeEnrich.catalyst_delta} pts
                    {activeEnrich.earnings_bias ? ` • EARNINGS ${activeEnrich.earnings_bias}` : ""}
                    {activeEnrich.llm_providers && activeEnrich.llm_providers.length > 0 ? ` • ${activeEnrich.llm_providers.join("+").toUpperCase()}` : ""}
                    {activeEnrich.provider_agreement ? ` (${activeEnrich.provider_agreement})` : ""}
                  </Text>
                  {activeEnrich.llm_summary ? (
                    <Text style={[styles.mutedSmall, { color: colors.text, marginBottom: 6 }]}>{activeEnrich.llm_summary}</Text>
                  ) : null}
                  {activeEnrich.published_financials && activeEnrich.published_financials.source !== "UNAVAILABLE" ? (
                    <Text style={styles.mutedSmall}>
                      OCF/PAT: {activeEnrich.published_financials.ocf_to_pat ?? "—"}x • FCF: {activeEnrich.published_financials.fcf_cr != null ? `₹${activeEnrich.published_financials.fcf_cr} Cr` : "—"} • IntCov: {activeEnrich.published_financials.interest_coverage ?? "—"}x • EPS Surp: {activeEnrich.published_financials.eps_surprise_pct != null ? fmtPct(activeEnrich.published_financials.eps_surprise_pct) : "—"}
                    </Text>
                  ) : (
                    <Text style={[styles.mutedSmall, { color: colors.textDim }]}>
                      Published cash-flow &amp; earnings statements require an optional FMP or Alpha Vantage key in Settings.
                    </Text>
                  )}
                  {(activeEnrich.published_financials?.quality_flags || []).map((qf, idx) => (
                    <Text key={`qf-${idx}`} style={[styles.mutedSmall, { color: colors.green }]}>+ {qf}</Text>
                  ))}
                  {(activeEnrich.published_financials?.red_flags || []).map((rf, idx) => (
                    <Text key={`rf-${idx}`} style={[styles.mutedSmall, { color: colors.red }]}>− {rf}</Text>
                  ))}
                  {(activeEnrich.nse_filing?.period_end) ? (
                    <Text style={[styles.mutedSmall, { color: colors.blue, marginTop: 4 }]}>
                      Latest NSE Filing: {activeEnrich.nse_filing.period_end} ({activeEnrich.nse_filing.consolidated || ""} {activeEnrich.nse_filing.audited || ""})
                    </Text>
                  ) : null}
                  {(activeEnrich.articles || []).slice(0, 5).map((art, idx) => (
                    <TouchableOpacity key={`cat-${idx}`} style={styles.listRow} onPress={() => art.url && Linking.openURL(art.url).catch(() => {})}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.text} numberOfLines={2}>{art.headline}</Text>
                        <Text style={[styles.mutedSmall, { color: (art.impact || 0) > 0 ? colors.green : (art.impact || 0) < 0 ? colors.red : colors.textMuted }]}>
                          {art.tag || "News"}{art.impact ? ` (${art.impact > 0 ? "+" : ""}${art.impact})` : ""} • {art.source} • {art.published_at}
                        </Text>
                      </View>
                    </TouchableOpacity>
                  ))}
                </View>
              ) : null}
            </View>

            <View style={styles.card}>
              <View style={[styles.rowBetween, { marginBottom: 6 }]}>
                <Text style={[styles.cardTitle, { marginBottom: 0 }]}>Company News ({detailNews.length})</Text>
                <TouchableOpacity style={styles.miniChip} onPress={() => loadPerStockLiveNews(detail.stock.symbol, detail.stock.name)} disabled={loadingNewsSym === detail.stock.symbol}>
                  <Text style={{ fontSize: 10, color: colors.blue, fontWeight: "700" }}>
                    {loadingNewsSym === detail.stock.symbol ? "Loading..." : "Load Live Company News"}
                  </Text>
                </TouchableOpacity>
              </View>
              {detailNews.slice(0, 6).map((n) => (
                <TouchableOpacity key={n.id} style={styles.listRow} onPress={() => n.url && Linking.openURL(n.url).catch(() => {})}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.text} numberOfLines={2}>{n.headline}</Text>
                    <Text style={styles.mutedSmall}>{n.sentiment_label} • {n.source} • {n.published_at}</Text>
                  </View>
                </TouchableOpacity>
              ))}
            </View>
          </>
        )}

        {/* SCREEN 4: AI ANALYST */}
        {tab === "analyst" && (
          <View>
            <View style={styles.chipRow}>
              {[
                "Top 5 short-term opportunities",
                "Compare Reliance and Bharti Airtel",
                "Golden Cross or divergence signals",
                "Stocks near 200 DMA breakout",
              ].map((p) => (
                <TouchableOpacity key={p} style={styles.chip} onPress={() => ask(p)}>
                  <Text style={{ fontSize: 11.5, color: colors.textMuted }}>{p}</Text>
                </TouchableOpacity>
              ))}
            </View>
            {chat.map((m, i) => (
              <View key={i} style={[styles.card, m.role === "user" && { borderColor: colors.green, backgroundColor: colors.greenSoft }]}>
                <Text style={[styles.tinyBadge, { color: m.role === "user" ? colors.green : colors.blue, marginBottom: 4 }]}>
                  {m.role === "user" ? "YOU" : `ARTHAAI • ${m.meta || ""}`}
                </Text>
                <Text style={styles.text}>{m.text}</Text>
              </View>
            ))}
            <View style={styles.toggleRow}>
              <TextInput style={styles.input} placeholder="Ask about any stock or top picks..." placeholderTextColor={colors.textDim} value={question} onChangeText={setQuestion} />
              <TouchableOpacity style={styles.sendBtn} onPress={() => ask()} disabled={isAsking}>
                <Text style={{ color: "#05130E", fontWeight: "700" }}>{isAsking ? "..." : "Ask"}</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* SCREEN 5: PORTFOLIO, WATCHLIST & ALERTS */}
        {tab === "portfolio" && (
          <>
            <View style={styles.card}>
              <Text style={styles.cardTitle}>On-Device Portfolio Summary</Text>
              <Text style={styles.heroVal}>{fmtINR(totCur)}</Text>
              <Text style={{ color: totPnl >= 0 ? colors.green : colors.red, fontWeight: "600" }}>
                P&amp;L: {fmtINR(totPnl)} ({totInv > 0 ? fmtPct((totPnl / totInv) * 100) : "0.00%"}) • Invested {fmtINR(totInv)}
              </Text>
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Add Holding (Actual / Hypothetical)</Text>
              <View style={styles.toggleRow}>
                {(["ACTUAL", "HYPOTHETICAL"] as const).map((t) => (
                  <TouchableOpacity key={t} style={[styles.toggleBtn, { padding: 7 }, hType === t && styles.toggleActive]} onPress={() => setHType(t)}>
                    <Text style={{ fontSize: 11, fontWeight: "700", color: hType === t ? colors.green : colors.textMuted }}>{t}</Text>
                  </TouchableOpacity>
                ))}
              </View>
              <View style={styles.toggleRow}>
                <TextInput style={[styles.input, { flex: 1.2 }]} placeholder="SYMBOL" placeholderTextColor={colors.textDim} value={hSym} onChangeText={setHSym} autoCapitalize="characters" />
                <TextInput style={[styles.input, { flex: 0.8 }]} placeholder="Qty" placeholderTextColor={colors.textDim} keyboardType="numeric" value={hQty} onChangeText={setHQty} />
                <TextInput style={[styles.input, { flex: 1 }]} placeholder="Avg ₹" placeholderTextColor={colors.textDim} keyboardType="numeric" value={hPx} onChangeText={setHPx} />
              </View>
              <TouchableOpacity style={[styles.sendBtn, { paddingVertical: 10, alignItems: "center" }]} onPress={addHolding}>
                <Text style={{ color: "#05130E", fontWeight: "700" }}>Save Holding Locally</Text>
              </TouchableOpacity>
              {pfRows.map((h) => (
                <View key={h.id} style={[styles.listRow, { marginTop: 8 }]}>
                  <TouchableOpacity onPress={() => openStock(h.symbol)}>
                    <Text style={styles.textBold}>{h.symbol} ({h.quantity} @ ₹{h.avg_buy_price}) • {h.holding_type === "HYPOTHETICAL" ? "SIM" : "REAL"}</Text>
                    <Text style={{ color: h.pnl >= 0 ? colors.green : colors.red, fontSize: 12 }}>
                      {fmtINR(h.pnl)} ({fmtPct(h.pnlPct)}) • LTP {fmtINR(h.cmp)}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => removeHolding(h.id)}>
                    <Text style={{ color: colors.red, fontSize: 12, fontWeight: "700" }}>Remove</Text>
                  </TouchableOpacity>
                </View>
              ))}
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Watchlist ({store.watchlist.length})</Text>
              <View style={styles.toggleRow}>
                <TextInput style={styles.input} placeholder="Add symbol" placeholderTextColor={colors.textDim} value={wSym} onChangeText={setWSym} autoCapitalize="characters" />
                <TouchableOpacity style={styles.sendBtn} onPress={() => addWatch(wSym)}>
                  <Text style={{ color: "#05130E", fontWeight: "700" }}>+ Add</Text>
                </TouchableOpacity>
              </View>
              {store.watchlist.map((w) => {
                const px = customStocks[w.symbol]?.stock.last_price || snap.stocks[w.symbol]?.stock.last_price || extCache[w.symbol]?.last_price;
                return (
                  <View key={w.symbol} style={styles.listRow}>
                    <TouchableOpacity onPress={() => openStock(w.symbol)}>
                      <Text style={styles.textBold}>{w.symbol}</Text>
                    </TouchableOpacity>
                    <View style={styles.rowCenter}>
                      <Text style={[styles.text, { marginRight: 10 }]}>{fmtINR(px)}</Text>
                      <TouchableOpacity onPress={() => removeWatch(w.symbol)}>
                        <Text style={{ color: colors.red, fontWeight: "700" }}>×</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                );
              })}
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Price &amp; Technical Alerts ({store.alerts.length})</Text>
              <View style={styles.chipRow}>
                {ALERT_TYPES.map((at) => (
                  <TouchableOpacity key={at.key} style={[styles.chip, aType === at.key && styles.chipActive]} onPress={() => setAType(at.key)}>
                    <Text style={{ fontSize: 10.5, color: aType === at.key ? colors.green : colors.textMuted, fontWeight: "600" }}>{at.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>
              <View style={styles.toggleRow}>
                <TextInput style={[styles.input, { flex: 1.2 }]} placeholder="SYMBOL" placeholderTextColor={colors.textDim} value={aSym} onChangeText={setASym} autoCapitalize="characters" />
                {ALERT_TYPES.find((t) => t.key === aType)?.needsThreshold ? (
                  <TextInput style={[styles.input, { flex: 1 }]} placeholder="Value" placeholderTextColor={colors.textDim} keyboardType="numeric" value={aThresh} onChangeText={setAThresh} />
                ) : null}
                <TouchableOpacity style={styles.sendBtn} onPress={addAlertRule}>
                  <Text style={{ color: "#05130E", fontWeight: "700" }}>+ Rule</Text>
                </TouchableOpacity>
              </View>
              {store.alerts.map((r) => (
                <View key={r.id} style={styles.listRow}>
                  <Text style={styles.mutedSmall}><Text style={styles.textBold}>{r.symbol}</Text> • {r.alert_type}{r.threshold_value != null ? ` ${r.threshold_value}` : ""}</Text>
                  <TouchableOpacity onPress={() => removeAlertRule(r.id)}>
                    <Text style={{ color: colors.red, fontWeight: "700", fontSize: 12 }}>Del</Text>
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          </>
        )}

        {/* SCREEN 6: BACKTEST, IC REPORT & FORWARD PAPER-TRACKER */}
        {tab === "backtest" && backtest && (
          <>
            {pipelineData?.ic_calibration && pipelineData.ic_calibration.length > 0 ? (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Nightly Empirical Factor IC ({pipelineData.universe_size} Stocks)</Text>
                {pipelineData.ic_calibration.map((row) => (
                  <View key={row.factor} style={[styles.rowBetween, { paddingVertical: 4 }]}>
                    <Text style={[styles.textBold, { fontSize: 12, flex: 1.4 }]}>{row.factor}</Text>
                    <Text style={[styles.mutedSmall, { flex: 1, textAlign: "center" }]}>IC21 {row.ic_21d}</Text>
                    <Text style={[styles.mutedSmall, { flex: 1, textAlign: "center" }]}>t={row.t_stat_21d}</Text>
                    <Text style={[styles.mutedSmall, { flex: 0.9, textAlign: "right", color: colors.green, fontWeight: "700" }]}>w={Math.round(row.weight_suggested * 100)}%</Text>
                  </View>
                ))}
              </View>
            ) : null}

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Forward Paper-Trade Ledger ({store.forwardLedger.length})</Text>
              {store.forwardLedger.length === 0 ? (
                <Text style={styles.mutedSmall}>No live picks logged yet. After your next sync, daily Top 5 ST &amp; LT picks will be timestamped here and graded zero-hindsight vs NIFTY 50.</Text>
              ) : (
                store.forwardLedger.slice(0, 12).map((fp) => {
                  const cur = customStocks[fp.symbol]?.stock.last_price || snap.stocks[fp.symbol]?.stock.last_price || extCache[fp.symbol]?.last_price || fp.entry_price;
                  const ret = ((cur - fp.entry_price) / Math.max(fp.entry_price, 1)) * 100;
                  const bRet = fp.nifty_entry > 0 && niftyNow > 0 ? ((niftyNow - fp.nifty_entry) / fp.nifty_entry) * 100 : 0;
                  const alpha = ret - bRet;
                  return (
                    <View key={fp.id} style={styles.listRow}>
                      <View>
                        <Text style={styles.textBold}>{fp.symbol} [{fp.horizon === "SHORT_TERM" ? "ST" : "LT"}] • {fp.date}</Text>
                        <Text style={styles.mutedSmall}>Entry {fmtINR(fp.entry_price)} → {fmtINR(cur)} ({capLabel(fp.cap_bucket)})</Text>
                      </View>
                      <View style={{ alignItems: "flex-end" }}>
                        <Text style={{ color: ret >= 0 ? colors.green : colors.red, fontWeight: "700", fontSize: 12 }}>{fmtPct(ret)}</Text>
                        <Text style={[styles.mutedSmall, { fontSize: 10 }]}>α {fmtPct(alpha)}</Text>
                      </View>
                    </View>
                  );
                })
              )}
            </View>

            {!backtest.ready ? (
              <View style={styles.card}>
                <Text style={[styles.cardTitle, { color: colors.amber }]}>Historical Backtest Awaiting Real Bars</Text>
                <Text style={styles.mutedSmall}>Tap ↻ Sync to load {store.settings.historyRange.toUpperCase()} history for the core 50 stocks.</Text>
              </View>
            ) : (
              <>
                <View style={styles.grid2}>
                  <View style={[styles.card, { flex: 1, marginRight: 6 }]}>
                    <Text style={styles.cardTitle}>Strategy Return</Text>
                    <Text style={[styles.bigNum, { color: backtest.strategy_return_pct >= 0 ? colors.green : colors.red }]}>{fmtPct(backtest.strategy_return_pct)}</Text>
                    <Text style={styles.mutedSmall}>Alpha: {fmtPct(backtest.alpha_pct)}</Text>
                    <Text style={styles.mutedSmall}>Sharpe: {backtest.sharpe_est ?? "—"} • t={backtest.t_stat_est ?? "—"}</Text>
                  </View>
                  <View style={[styles.card, { flex: 1, marginLeft: 6 }]}>
                    <Text style={styles.cardTitle}>NIFTY 50 ({backtest.years_covered}y)</Text>
                    <Text style={[styles.bigNum, { color: backtest.benchmark_return_pct >= 0 ? colors.green : colors.red }]}>{fmtPct(backtest.benchmark_return_pct)}</Text>
                    <Text style={styles.mutedSmall}>Hit {backtest.hit_rate_pct}% • DD -{backtest.max_drawdown_pct}%</Text>
                    <Text style={styles.mutedSmall}>Strict ≤ sigDate</Text>
                  </View>
                </View>

                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Equity Curve (Fixed Date Alignment)</Text>
                  <EquityCurveSvg curve={backtest.equity_curve} />
                  <Text style={[styles.mutedSmall, { color: colors.amber, marginTop: 6 }]}>
                    Note: On-device test covers core NIFTY 50 (survivorship bias + TA-only). Connect the nightly GitHub Actions pipeline in Settings for calibrated NIFTY 500 IC testing.
                  </Text>
                </View>
              </>
            )}
          </>
        )}

        {/* SCREEN 7: SETTINGS, PIPELINE URL & API KEYS */}
        {tab === "settings" && (
          <>
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Option 2 — Nightly Pipeline Snapshot URL (₹0/mo)</Text>
              <Text style={styles.mutedSmall}>
                Paste your GitHub Raw URL for `data/snapshot.json` (generated nightly by GitHub Actions after NSE close). Leave blank to stay 100% direct on-device.
              </Text>
              <TextInput
                style={[styles.input, { marginTop: 8 }]}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="https://raw.githubusercontent.com/<user>/<repo>/main/data/snapshot.json"
                placeholderTextColor={colors.textDim}
                value={draft.pipelineSnapshotUrl}
                onChangeText={(v) => setDraft((p) => ({ ...p, pipelineSnapshotUrl: v }))}
              />
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Universe &amp; Scoring Preferences</Text>
              <View style={[styles.rowBetween, { marginBottom: 10 }]}>
                <Text style={styles.mutedSmall}>History Range (Core 50)</Text>
                <View style={styles.rowCenter}>
                  {(["2y", "5y"] as const).map((rng) => (
                    <TouchableOpacity key={rng} style={[styles.miniChip, { marginLeft: 6 }, draft.historyRange === rng && styles.chipActive]} onPress={() => setDraft((p) => ({ ...p, historyRange: rng }))}>
                      <Text style={{ fontSize: 11, color: draft.historyRange === rng ? colors.green : colors.textMuted, fontWeight: "700" }}>{rng.toUpperCase()}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>
              <View style={[styles.rowBetween, { marginBottom: 12 }]}>
                <Text style={[styles.mutedSmall, { flex: 1 }]}>LLM Headline Sentiment</Text>
                <Switch value={draft.useLlmSentiment} onValueChange={(v) => setDraft((p) => ({ ...p, useLlmSentiment: v }))} trackColor={{ false: colors.border, true: colors.green }} />
              </View>
              {([
                ["technical", "Technical Analysis"],
                ["fundamental", "Fundamental Analysis"],
                ["sentiment", "Market Sentiment"],
                ["relative_strength", "Relative Strength"],
              ] as const).map(([key, label]) => (
                <View key={key} style={[styles.rowBetween, { marginBottom: 8 }]}>
                  <Text style={styles.mutedSmall}>{label}</Text>
                  <View style={styles.rowCenter}>
                    <TouchableOpacity style={styles.stepBtn} onPress={() => adjustWeight(key, -0.05)}><Text style={{ color: colors.text, fontWeight: "800" }}>−</Text></TouchableOpacity>
                    <Text style={[styles.textBold, { fontSize: 12.5, width: 42, textAlign: "center" }]}>{Math.round((draft.weights[key] / Math.max(0.01, wSumDraft)) * 100)}%</Text>
                    <TouchableOpacity style={styles.stepBtn} onPress={() => adjustWeight(key, 0.05)}><Text style={{ color: colors.text, fontWeight: "800" }}>+</Text></TouchableOpacity>
                  </View>
                </View>
              ))}
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Direct On-Device API Keys (Optional)</Text>
              {[
                ["llmProvider", "LLM Provider (none | gemini | replicate | openai)", false],
                ["llmModel", "Primary Model (e.g. gemini-3.5-flash-lite)", false],
                ["llmApiKey", "Primary LLM API Key (Gemini / OpenAI)", true],
                ["replicateApiToken", "Replicate API Token (fallback / 2nd-opinion check)", true],
                ["replicateModel", "Replicate Model (default: meta/meta-llama-3-70b-instruct)", false],
                ["newsApiKey", "NewsAPI.org Key", true],
                ["fmpApiKey", "Financial Modeling Prep Key (live ratios)", true],
                ["alphaVantageApiKey", "Alpha Vantage Key (fallback ratios)", true],
              ].map(([field, label, isSecret]) => {
                const k = field as keyof LocalSettings;
                return (
                  <View key={k} style={{ marginTop: 10 }}>
                    <Text style={styles.mutedSmall}>{String(label)}</Text>
                    <TextInput
                      style={[styles.input, { marginTop: 4 }]}
                      autoCapitalize="none"
                      autoCorrect={false}
                      secureTextEntry={Boolean(isSecret)}
                      placeholder={isSecret ? "Paste API key" : ""}
                      placeholderTextColor={colors.textDim}
                      value={String(draft[k] ?? "")}
                      onChangeText={(v) => setDraft((prev) => ({ ...prev, [k]: v }))}
                    />
                  </View>
                );
              })}

              <TouchableOpacity style={[styles.hdrBtn, { marginTop: 12, paddingVertical: 10, alignItems: "center", borderColor: colors.blue }]} onPress={handleSyncFundamentals} disabled={isSyncingFund}>
                <Text style={{ color: colors.blue, fontWeight: "700", fontSize: 12.5 }}>{isSyncingFund ? "Syncing..." : "Sync Live Fundamentals (Top 15)"}</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.sendBtn, { marginTop: 10, paddingVertical: 12, alignItems: "center" }]}
                onPress={async () => {
                  const cleaned: LocalSettings = {
                    ...draft,
                    llmProvider: (["none", "openai", "gemini", "replicate"].includes(draft.llmProvider.toLowerCase()) ? draft.llmProvider.toLowerCase() : "none") as LocalSettings["llmProvider"],
                  };
                  await persist({ ...store, settings: cleaned });
                  setSnap(buildInstantSnapshot(cleaned.weights, barsCacheRef.current, store.cachedFundamentals));
                  setSettingsMsg("Saved on device & recalculated rankings!");
                }}
              >
                <Text style={{ color: "#05130E", fontWeight: "700" }}>Save Settings &amp; Recalculate</Text>
              </TouchableOpacity>
              {settingsMsg ? <Text style={[styles.mutedSmall, { color: colors.green, marginTop: 8 }]}>{settingsMsg}</Text> : null}
            </View>
          </>
        )}

        <Text style={styles.disclaimer}>
          Research tool only — not SEBI-registered investment advice. Scores reflect factor alignment, not guaranteed returns.
        </Text>
      </ScrollView>

      <View style={styles.tabBar}>
        {([
          ["market", "Market"],
          ["picks", "Picks"],
          ["detail", "Research"],
          ["analyst", "Analyst"],
          ["portfolio", "Portfolio"],
          ["backtest", "Backtest"],
        ] as const).map(([key, label]) => (
          <TouchableOpacity key={key} style={styles.tabItem} onPress={() => navigate(key)}>
            <Text style={{ fontSize: 11, color: tab === key ? colors.green : colors.textDim, fontWeight: tab === key ? "700" : "500" }}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  header: { paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface },
  brand: { color: colors.text, fontSize: 19, fontWeight: "800", letterSpacing: -0.3 },
  sub: { color: colors.textMuted, fontSize: 10.5 },
  hdrBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: colors.surfaceElev, borderWidth: 1, borderColor: colors.border },
  hdrBtnText: { color: colors.textMuted, fontSize: 11.5, fontWeight: "700" },
  syncBar: { backgroundColor: "rgba(56,189,248,0.12)", paddingVertical: 5, paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: colors.border },
  syncText: { color: colors.blue, fontSize: 11, fontWeight: "600" },
  searchWrap: { paddingHorizontal: 14, paddingTop: 10, zIndex: 20 },
  searchInput: { backgroundColor: colors.surface, color: colors.text, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, fontSize: 12.5 },
  searchDrop: { backgroundColor: colors.surfaceElev, borderWidth: 1, borderColor: colors.border, borderRadius: 10, marginTop: 4, overflow: "hidden" },
  searchRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingHorizontal: 12, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: colors.border },
  miniTag: { paddingHorizontal: 5, paddingVertical: 2, borderRadius: 4 },
  miniChip: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999, backgroundColor: colors.surfaceElev, borderWidth: 1, borderColor: colors.border },
  body: { flex: 1, padding: 14 },
  card: { backgroundColor: colors.surface, borderRadius: 12, padding: 14, marginBottom: 12, borderWidth: 1, borderColor: colors.border },
  cardTitle: { color: colors.textMuted, fontSize: 11, fontWeight: "700", marginBottom: 7, textTransform: "uppercase", letterSpacing: 0.5 },
  rowBetween: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  rowCenter: { flexDirection: "row", alignItems: "center" },
  grid2: { flexDirection: "row", justifyContent: "space-between" },
  listRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: "rgba(35,48,64,0.65)" },
  heroVal: { color: colors.text, fontSize: 28, fontWeight: "800", marginVertical: 2 },
  bigNum: { color: colors.text, fontSize: 20, fontWeight: "800", marginBottom: 2 },
  text: { color: colors.text, fontSize: 13.5, lineHeight: 19 },
  textBold: { color: colors.text, fontSize: 14, fontWeight: "700" },
  muted: { color: colors.textMuted, fontSize: 12.5 },
  mutedBold: { color: colors.textMuted, fontSize: 12.5, fontWeight: "700" },
  mutedSmall: { color: colors.textMuted, fontSize: 11.5, lineHeight: 16 },
  tinyBadge: { fontSize: 10, fontWeight: "700" },
  tinyDim: { fontSize: 9.5, color: colors.textDim, fontWeight: "700", marginBottom: 2 },
  pill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999 },
  scoreRing: { width: 44, height: 44, borderRadius: 22, borderWidth: 2.5, alignItems: "center", justifyContent: "center" },
  breadthBar: { flexDirection: "row", height: 7, borderRadius: 4, overflow: "hidden", marginVertical: 6 },
  toggleRow: { flexDirection: "row", gap: 8, marginBottom: 10 },
  toggleBtn: { flex: 1, padding: 10, borderRadius: 9, backgroundColor: colors.surface, alignItems: "center", borderWidth: 1, borderColor: colors.border },
  toggleActive: { borderColor: colors.green, backgroundColor: colors.greenSoft },
  chipRow: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 10 },
  chip: { paddingHorizontal: 9, paddingVertical: 5, borderRadius: 999, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  chipActive: { borderColor: colors.green, backgroundColor: colors.greenSoft },
  input: { flex: 1, backgroundColor: colors.surface, color: colors.text, borderWidth: 1, borderColor: colors.border, borderRadius: 8, paddingHorizontal: 11, paddingVertical: 8, fontSize: 13 },
  stepBtn: { width: 28, height: 28, borderRadius: 6, backgroundColor: colors.surfaceElev, borderWidth: 1, borderColor: colors.border, alignItems: "center", justifyContent: "center" },
  sendBtn: { backgroundColor: colors.green, borderRadius: 8, paddingHorizontal: 16, justifyContent: "center" },
  disclaimer: { color: colors.textDim, fontSize: 10, textAlign: "center", marginTop: 6, marginBottom: 10 },
  tabBar: { flexDirection: "row", borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.surface, paddingVertical: 12 },
  tabItem: { flex: 1, alignItems: "center" },
});
