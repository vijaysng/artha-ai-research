// Persistent on-device JSON storage using expo-file-system (bundled in Expo 52 APK).
// Persists settings (incl. scanUniverse & nightly pipeline URL), API keys, watchlist,
// holdings, alerts, pinned custom stocks, forward paper-trade ledger, cached real bars,
// extended NIFTY 500 lean scan cache, and live fundamentals.

export type ScanUniverse = "NIFTY50" | "NIFTY100" | "MIDCAP150" | "SMALLCAP250" | "NIFTY500";

export interface LocalSettings {
  llmProvider: "none" | "openai" | "gemini" | "replicate";
  llmModel: string;
  llmApiKey: string;
  replicateApiToken: string;
  replicateModel: string;
  fmpApiKey: string;
  alphaVantageApiKey: string;
  newsApiKey: string;
  enableYahoo: boolean;
  enableRss: boolean;
  useLlmSentiment: boolean;
  historyRange: "2y" | "5y";
  scanUniverse: ScanUniverse;
  pipelineSnapshotUrl: string;
  weights: {
    technical: number;
    fundamental: number;
    sentiment: number;
    relative_strength: number;
  };
}

export interface LocalHolding {
  id: string;
  symbol: string;
  holding_type: "ACTUAL" | "HYPOTHETICAL";
  quantity: number;
  avg_buy_price: number;
  buy_date: string;
}

export interface LocalWatchItem {
  symbol: string;
  target_buy_price?: number;
  added_at: string;
}

export interface LocalAlertRule {
  id: string;
  symbol: string;
  alert_type: "PRICE_ABOVE" | "PRICE_BELOW" | "BREAKOUT_200DMA" | "GOLDEN_CROSS" | "RSI_OVERBOUGHT" | "RSI_OVERSOLD";
  threshold_value?: number;
}

export interface TriggeredAlert {
  id: string;
  ruleId: string;
  symbol: string;
  alert_type: string;
  message: string;
  triggered_at: string;
}

export interface CorporateEvents {
  dividends_ttm_total: number;
  last_dividend?: { date: string; amount: number } | null;
  recent_splits: Array<{ date: string; ratio: string }>;
}

export interface CachedBarsEntry {
  bars: Array<[string, number, number, number, number, number]>;
  events: CorporateEvents;
  fetchedAt: string;
}

export interface CachedFundamentalOverride {
  pe?: number;
  pb?: number;
  roe?: number;
  roce?: number;
  ev_ebitda?: number;
  op_m?: number;
  net_m?: number;
  de?: number;
  div_y?: number;
  rev_g?: number;
  pat_g?: number;
  source: string;
  reporting_period: string;
  fetchedAt: string;
}

export interface ForwardPickEntry {
  id: string;
  date: string;
  symbol: string;
  cap_bucket: string;
  horizon: "SHORT_TERM" | "LONG_TERM";
  score: number;
  classification: string;
  entry_price: number;
  nifty_entry: number;
  target_1: number;
  stop_loss: number;
}

export interface PinnedCustomStock {
  symbol: string;
  yahooTicker: string;
  name: string;
  exchange: string;
}

export interface PersistedState {
  settings: LocalSettings;
  watchlist: LocalWatchItem[];
  holdings: LocalHolding[];
  alerts: LocalAlertRule[];
  triggeredAlerts: TriggeredAlert[];
  cachedFundamentals: Record<string, CachedFundamentalOverride>;
  pinnedCustom: PinnedCustomStock[];
  forwardLedger: ForwardPickEntry[];
  lastSyncAt: string | null;
}

export const DEFAULT_SETTINGS: LocalSettings = {
  llmProvider: "none",
  llmModel: "gemini-3.5-flash-lite",
  llmApiKey: "",
  replicateApiToken: "",
  replicateModel: "meta/meta-llama-3-70b-instruct",
  fmpApiKey: "",
  alphaVantageApiKey: "",
  newsApiKey: "",
  enableYahoo: true,
  enableRss: true,
  useLlmSentiment: false,
  historyRange: "5y",
  scanUniverse: "NIFTY500",
  pipelineSnapshotUrl: "https://raw.githubusercontent.com/vijaysng/artha-ai-research/main/data/snapshot.json",
  weights: {
    technical: 0.35,
    fundamental: 0.35,
    sentiment: 0.2,
    relative_strength: 0.1,
  },
};

export const DEFAULT_STATE: PersistedState = {
  settings: DEFAULT_SETTINGS,
  watchlist: [
    { symbol: "ICICIBANK", added_at: "2026-12-26" },
    { symbol: "RELIANCE", added_at: "2026-12-26" },
    { symbol: "BHARTIARTL", added_at: "2026-12-26" },
  ],
  holdings: [],
  alerts: [
    { id: "default-1", symbol: "ICICIBANK", alert_type: "BREAKOUT_200DMA" },
    { id: "default-2", symbol: "RELIANCE", alert_type: "RSI_OVERSOLD", threshold_value: 35 },
  ],
  triggeredAlerts: [],
  cachedFundamentals: {},
  pinnedCustom: [],
  forwardLedger: [],
  lastSyncAt: null,
};

let memoryState: PersistedState = JSON.parse(JSON.stringify(DEFAULT_STATE));
let memoryBarsCache: Record<string, CachedBarsEntry> = {};
let memoryExtCache: Record<string, any> = {};

function getFS(): any {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require("expo-file-system");
  } catch {
    return null;
  }
}

function getPath(name: string): string | null {
  const FS = getFS();
  return FS?.documentDirectory ? `${FS.documentDirectory}${name}` : null;
}

export async function loadPersistedState(): Promise<PersistedState> {
  try {
    const FS = getFS();
    const path = getPath("artha_ai_state_v3.json");
    if (FS && path) {
      const info = await FS.getInfoAsync(path);
      if (info?.exists) {
        const parsed = JSON.parse(await FS.readAsStringAsync(path));
        const mergedSettings: LocalSettings = {
          ...DEFAULT_SETTINGS,
          ...(parsed.settings || {}),
          weights: {
            ...DEFAULT_SETTINGS.weights,
            ...(parsed.settings?.weights || {}),
          },
        };
        if (!mergedSettings.pipelineSnapshotUrl || !mergedSettings.pipelineSnapshotUrl.trim()) {
          mergedSettings.pipelineSnapshotUrl = DEFAULT_SETTINGS.pipelineSnapshotUrl;
        }
        // Auto-migrate shut-down Gemini 2.0 Flash to active Gemini 3.5 Flash-Lite
        if (mergedSettings.llmModel === "gemini-2.0-flash" || mergedSettings.llmModel === "gemini-2.0-flash-lite") {
          mergedSettings.llmModel = DEFAULT_SETTINGS.llmModel;
        }
        memoryState = {
          ...DEFAULT_STATE,
          ...parsed,
          settings: mergedSettings,
          pinnedCustom: Array.isArray(parsed.pinnedCustom) ? parsed.pinnedCustom : [],
          forwardLedger: Array.isArray(parsed.forwardLedger) ? parsed.forwardLedger : [],
        };
        return memoryState;
      }
    }
  } catch {}
  return memoryState;
}

export async function savePersistedState(state: PersistedState): Promise<void> {
  memoryState = state;
  try {
    const FS = getFS();
    const path = getPath("artha_ai_state_v3.json");
    if (FS && path) await FS.writeAsStringAsync(path, JSON.stringify(state));
  } catch {}
}

export async function loadCachedBars(): Promise<Record<string, CachedBarsEntry>> {
  try {
    const FS = getFS();
    const path = getPath("artha_ai_bars_v3.json");
    if (FS && path) {
      const info = await FS.getInfoAsync(path);
      if (info?.exists) {
        memoryBarsCache = JSON.parse(await FS.readAsStringAsync(path));
        return memoryBarsCache;
      }
    }
  } catch {}
  return memoryBarsCache;
}

export async function saveCachedBars(cache: Record<string, CachedBarsEntry>): Promise<void> {
  memoryBarsCache = cache;
  try {
    const FS = getFS();
    const path = getPath("artha_ai_bars_v3.json");
    if (FS && path) await FS.writeAsStringAsync(path, JSON.stringify(cache));
  } catch {}
}

// Lean cache for extended NIFTY 500 computed summaries (keeps storage < 1.5 MB instead of 35 MB raw bars)
export async function loadExtScanCache(): Promise<Record<string, any>> {
  try {
    const FS = getFS();
    const path = getPath("artha_ai_ext_v1.json");
    if (FS && path) {
      const info = await FS.getInfoAsync(path);
      if (info?.exists) {
        memoryExtCache = JSON.parse(await FS.readAsStringAsync(path));
        return memoryExtCache;
      }
    }
  } catch {}
  return memoryExtCache;
}

export async function saveExtScanCache(cache: Record<string, any>): Promise<void> {
  memoryExtCache = cache;
  try {
    const FS = getFS();
    const path = getPath("artha_ai_ext_v1.json");
    if (FS && path) await FS.writeAsStringAsync(path, JSON.stringify(cache));
  } catch {}
}
