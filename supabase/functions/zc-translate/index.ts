import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const GOOGLE_ENDPOINT = "https://translate.googleapis.com/translate_a/single";
const CACHE_VERSION = "google-gtx-v1";
const MAX_REQUESTS_PER_MINUTE = 60;
const MAX_TEXTS = 12;
const MAX_TEXT_LENGTH = 3000;
const MAX_TOTAL_LENGTH = 9000;
const MAX_GOOGLE_BYTES = 430;

const LANGUAGES = new Set([
  "en","zh","hi","es","ar","fr","bn","pt","ru","ur","id","de","ja","sw","ko",
  "tr","vi","fa","it","nl","pl","th","ms","uk","el","ro","sv","cs","he","ta"
]);
const requestBuckets = new Map<string,{count:number;until:number}>();

function allowedOrigin(origin: string): boolean {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:") return false;
    if (url.hostname === "zentrachain.vercel.app" || url.hostname === "zentrachain.pages.dev") return true;
    return url.hostname.endsWith(".vercel.app") && url.hostname.includes("zentrachain");
  } catch {
    return false;
  }
}

function cors(origin: string) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(data: unknown, status: number, origin: string) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...cors(origin),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

function overLimit(ip: string): boolean {
  const now = Date.now();
  let bucket = requestBuckets.get(ip);
  if (!bucket || bucket.until <= now) bucket = { count: 0, until: now + 60_000 };
  bucket.count += 1;
  requestBuckets.set(ip, bucket);
  if (requestBuckets.size > 3000) {
    for (const [key, value] of requestBuckets) if (value.until <= now) requestBuckets.delete(key);
  }
  return bucket.count > MAX_REQUESTS_PER_MINUTE;
}

function splitForGoogle(value: string): string[] {
  const chunks: string[] = [];
  let remaining = value;
  const encoder = new TextEncoder();
  while (encoder.encode(remaining).length > MAX_GOOGLE_BYTES) {
    const characters = Array.from(remaining);
    let bytes = 0;
    let count = 0;
    for (const character of characters) {
      const size = encoder.encode(character).length;
      if (count > 0 && bytes + size > MAX_GOOGLE_BYTES) break;
      bytes += size;
      count += 1;
    }
    let part = characters.slice(0, count).join("");
    const lastSpace = part.lastIndexOf(" ");
    if (lastSpace > part.length * 0.45) part = part.slice(0, lastSpace);
    if (!part) throw new Error("Unable to split translation text safely.");
    chunks.push(part);
    remaining = remaining.slice(part.length).replace(/^\s+/, "");
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

async function googleTranslatePiece(text: string, source: string, target: string): Promise<string> {
  const params = new URLSearchParams({
    client: "gtx",
    sl: source,
    tl: target,
    dt: "t",
    q: text
  });
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(GOOGLE_ENDPOINT + "?" + params.toString(), {
        method: "GET",
        headers: { "Accept": "application/json" },
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error("Google Translate returned HTTP " + response.status);
      const payload = await response.json();
      const segments = Array.isArray(payload) && Array.isArray(payload[0]) ? payload[0] : [];
      const translated = segments.map((part: unknown) =>
        Array.isArray(part) ? String(part[0] ?? "") : ""
      ).join("").trim();
      if (!translated) throw new Error("Google Translate returned an empty result.");
      return translated;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Google Translate is temporarily unavailable.");
}

async function googleTranslate(text: string, source: string, target: string): Promise<string> {
  if (source === target) return text;
  const chunks = splitForGoogle(text);
  const translated: string[] = [];
  for (const chunk of chunks) translated.push(await googleTranslatePiece(chunk, source, target));
  return translated.join(" ");
}

async function hashCacheKey(source: string, target: string, text: string): Promise<string> {
  const input = new TextEncoder().encode(CACHE_VERSION + "\n" + source + "\n" + target + "\n" + text);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest)).map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function loadCached(keys: string[]): Promise<Map<string,string>> {
  const found = new Map<string,string>();
  if (!keys.length || !SUPABASE_URL || !SERVICE_KEY) return found;
  try {
    const url = new URL(SUPABASE_URL + "/rest/v1/zc_translation_cache");
    url.searchParams.set("select", "cache_key,translated_text");
    url.searchParams.set("cache_key", "in.(" + keys.join(",") + ")");
    const response = await fetch(url, {
      headers: { "apikey": SERVICE_KEY, "Authorization": "Bearer " + SERVICE_KEY }
    });
    if (!response.ok) {
      console.warn("Translation cache lookup failed with status", response.status);
      return found;
    }
    const rows = await response.json();
    if (Array.isArray(rows)) for (const row of rows) {
      if (typeof row.cache_key === "string" && typeof row.translated_text === "string") {
        found.set(row.cache_key, row.translated_text);
      }
    }
  } catch (error) {
    console.warn("Translation cache lookup failed", error);
  }
  return found;
}

async function saveCached(rows: Array<Record<string,unknown>>): Promise<void> {
  if (!rows.length || !SUPABASE_URL || !SERVICE_KEY) return;
  try {
    const response = await fetch(SUPABASE_URL + "/rest/v1/zc_translation_cache?on_conflict=cache_key", {
      method: "POST",
      headers: {
        "apikey": SERVICE_KEY,
        "Authorization": "Bearer " + SERVICE_KEY,
        "Content-Type": "application/json",
        "Prefer": "resolution=ignore-duplicates,return=minimal"
      },
      body: JSON.stringify(rows)
    });
    if (!response.ok) console.warn("Translation cache save failed with status", response.status);
  } catch (error) {
    console.warn("Translation cache save failed", error);
  }
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin") ?? "";
  if (!allowedOrigin(origin)) return new Response("Origin not allowed.", { status: 403 });
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: cors(origin) });
  if (req.method !== "POST") return json({ error: "Method not allowed." }, 405, origin);
  if (!SUPABASE_URL || !SERVICE_KEY) return json({ error: "Translation cache is not configured." }, 503, origin);

  const ip = (req.headers.get("CF-Connecting-IP") || req.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim();
  if (overLimit(ip)) return json({ error: "Translation limit reached. Please try again shortly." }, 429, origin);
  const contentLength = Number(req.headers.get("Content-Length") || 0);
  if (contentLength > 18000) return json({ error: "Translation request is too large." }, 413, origin);

  try {
    const body = await req.json();
    const target = String(body?.targetLang || "").toLowerCase();
    let source = String(body?.sourceLang || "auto").toLowerCase();
    if (source === "autodetect") source = "auto";
    if (!LANGUAGES.has(target)) return json({ error: "Unsupported target language." }, 400, origin);
    if (source !== "auto" && !LANGUAGES.has(source)) source = "auto";

    const texts = body?.texts;
    if (!Array.isArray(texts) || texts.length < 1 || texts.length > MAX_TEXTS) {
      return json({ error: "Invalid translation batch." }, 400, origin);
    }

    let total = 0;
    const items = texts.map((raw: unknown, index: number) => {
      if (typeof raw !== "string") throw new Error("Every translation value must be text.");
      const value = raw;
      if (value.length > MAX_TEXT_LENGTH) throw new Error("One or more text blocks are too long.");
      total += value.length;
      const leading = value.match(/^\s*/)?.[0] ?? "";
      const trailing = value.match(/\s*$/)?.[0] ?? "";
      const coreEnd = Math.max(leading.length, value.length - trailing.length);
      const core = value.slice(leading.length, coreEnd);
      return { index, value, leading, trailing, core };
    });
    if (total > MAX_TOTAL_LENGTH) return json({ error: "Translation batch is too large." }, 413, origin);

    const needs = items.filter((item) => item.core && source !== target);
    const keyByIndex = new Map<number,string>();
    for (const item of needs) keyByIndex.set(item.index, await hashCacheKey(source, target, item.core));
    const cache = await loadCached(Array.from(new Set(keyByIndex.values())));
    let cacheHits = 0;
    const translations = items.map((item) => item.value);
    const failedIndexes: number[] = [];
    const toSave: Array<Record<string,unknown>> = [];
    const missingByKey = new Map<string,typeof needs[number]>();
    for (const item of needs) {
      const key = keyByIndex.get(item.index)!;
      const value = cache.get(key);
      if (value !== undefined) {
        translations[item.index] = item.leading + value + item.trailing;
        cacheHits += 1;
      } else if (!missingByKey.has(key)) {
        missingByKey.set(key,item);
      }
    }
    const missing = Array.from(missingByKey.entries()).map(([key,item]) => ({key,item}));
    const translatedByKey = new Map<string,string>();

    let cursor = 0;
    async function worker() {
      while (cursor < missing.length) {
        const entry = missing[cursor++];
        try {
          const translated = await googleTranslate(entry.item.core, source, target);
          translatedByKey.set(entry.key,translated);
          toSave.push({
            cache_key: entry.key,
            source_lang: source,
            target_lang: target,
            source_text: entry.item.core,
            translated_text: translated,
            provider: "google-gtx"
          });
        } catch (error) {
          console.warn("One Google translation item failed", error instanceof Error ? error.message : "unknown error");
          for (const item of needs) {
            if (keyByIndex.get(item.index) === entry.key) failedIndexes.push(item.index);
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, missing.length) }, () => worker()));
    for (const item of needs) {
      const key = keyByIndex.get(item.index)!;
      const translated = translatedByKey.get(key);
      if (translated !== undefined) translations[item.index] = item.leading + translated + item.trailing;
    }
    await saveCached(toSave);

    return json({ translations, failedIndexes, cacheHits, savedCount: toSave.length, provider: "google-gtx" }, 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid translation request.";
    return json({ error: message }, 400, origin);
  }
});
