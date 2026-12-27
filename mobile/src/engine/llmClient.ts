// Unified On-Device LLM Client (v3.3.0) — supports:
//   - Google Gemini (default: gemini-3.5-flash-lite; avoids retired 2.0-flash & invalid thinkingBudget: 0)
//   - Replicate API (default: meta/meta-llama-3-70b-instruct; sync Prefer: wait=60 + polling fallback)
//   - OpenAI (default: gpt-4o-mini)
import { LocalSettings } from "./localStore";

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_REPLICATE_MODEL = "meta/meta-llama-3-70b-instruct";
export const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";

export function normalizeGeminiModel(model?: string): string {
  const m = (model || "").trim();
  if (!m || m === "gemini-2.0-flash" || m === "gemini-2.0-flash-lite" || m === "gemini-1.5-flash") {
    return DEFAULT_GEMINI_MODEL;
  }
  return m;
}

export async function callGeminiApi(
  systemPrompt: string,
  userPrompt: string,
  apiKey: string,
  model?: string,
  expectJson = false
): Promise<string | null> {
  const key = apiKey.trim();
  if (!key) return null;
  const m = normalizeGeminiModel(model);
  const is35 = m.startsWith("gemini-3");
  const genCfg: Record<string, any> = expectJson ? { responseMimeType: "application/json" } : {};
  if (is35) {
    // Gemini 3.5 Flash-Lite rejects thinkingBudget: 0 and ignores custom temperature
    genCfg.thinkingConfig = { thinkingLevel: "MINIMAL" };
  } else {
    genCfg.temperature = 0.15;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 16000);
  try {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: "POST",
        signal: ctrl.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: genCfg,
        }),
      }
    );
    if (!r.ok) return null;
    const j = await r.json();
    const parts = j?.candidates?.[0]?.content?.parts || [];
    const txt = parts.map((p: any) => p?.text || "").join("").trim();
    return txt || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function callReplicateApi(
  systemPrompt: string,
  userPrompt: string,
  apiToken: string,
  modelSlug?: string,
  maxTokens = 700
): Promise<string | null> {
  const token = apiToken.trim();
  if (!token) return null;
  const slug = (modelSlug || DEFAULT_REPLICATE_MODEL).trim().replace(/^\/+|\/+$/g, "");
  if (!slug.includes("/")) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 35000);
  try {
    const r = await fetch(`https://api.replicate.com/v1/models/${slug}/predictions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Prefer: "wait=45",
      },
      body: JSON.stringify({
        input: {
          system_prompt: systemPrompt,
          prompt: userPrompt,
          max_tokens: maxTokens,
        },
      }),
    });
    if (!r.ok) return null;
    let pred = await r.json();

    // Poll briefly if Replicate returned starting/processing beyond Prefer wait window
    let tries = 0;
    while (pred?.status && (pred.status === "starting" || pred.status === "processing") && pred?.urls?.get && tries < 6) {
      await new Promise((res) => setTimeout(res, 2000));
      const poll = await fetch(pred.urls.get, {
        signal: ctrl.signal,
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!poll.ok) break;
      pred = await poll.json();
      tries++;
    }

    if (pred?.status !== "succeeded") return null;
    const out = pred?.output;
    if (typeof out === "string") return out.trim() || null;
    if (Array.isArray(out)) return out.join("").trim() || null;
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function callOpenAiApi(
  systemPrompt: string,
  userPrompt: string,
  apiKey: string,
  model?: string,
  maxTokens = 500
): Promise<string | null> {
  const key = apiKey.trim();
  if (!key) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 16000);
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: (model || DEFAULT_OPENAI_MODEL).trim(),
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        temperature: 0.15,
        max_tokens: maxTokens,
      }),
    });
    if (!r.ok) return null;
    const txt = (await r.json())?.choices?.[0]?.message?.content;
    return typeof txt === "string" && txt.trim() ? txt.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function callConfiguredLLM(
  systemPrompt: string,
  userPrompt: string,
  settings: LocalSettings,
  expectJson = false
): Promise<{ text: string; provider: string } | null> {
  if (settings.llmProvider === "gemini" && settings.llmApiKey.trim()) {
    const t = await callGeminiApi(systemPrompt, userPrompt, settings.llmApiKey, settings.llmModel, expectJson);
    if (t) return { text: t, provider: `gemini (${normalizeGeminiModel(settings.llmModel)})` };
  }
  if (settings.llmProvider === "replicate" && (settings.replicateApiToken.trim() || settings.llmApiKey.trim())) {
    const tok = settings.replicateApiToken.trim() || settings.llmApiKey.trim();
    const mod = settings.replicateModel.trim() || (settings.llmModel.includes("/") ? settings.llmModel : DEFAULT_REPLICATE_MODEL);
    const t = await callReplicateApi(systemPrompt, userPrompt, tok, mod);
    if (t) return { text: t, provider: `replicate (${mod})` };
  }
  if (settings.llmProvider === "openai" && settings.llmApiKey.trim()) {
    const t = await callOpenAiApi(systemPrompt, userPrompt, settings.llmApiKey, settings.llmModel);
    if (t) return { text: t, provider: `openai (${settings.llmModel || DEFAULT_OPENAI_MODEL})` };
  }
  // Opportunistic Replicate fallback if user saved a Replicate token alongside Gemini/OpenAI
  if (settings.replicateApiToken.trim() && settings.llmProvider !== "none") {
    const mod = settings.replicateModel.trim() || DEFAULT_REPLICATE_MODEL;
    const t = await callReplicateApi(systemPrompt, userPrompt, settings.replicateApiToken, mod);
    if (t) return { text: t, provider: `replicate_fallback (${mod})` };
  }
  return null;
}
