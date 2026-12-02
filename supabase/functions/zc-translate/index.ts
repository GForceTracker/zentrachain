import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const CACHE_VERSION = "google-gtx-v1";
const MAX_REQUESTS_PER_MINUTE = 90;
const MAX_TEXTS = 12;
const MAX_TEXT_LENGTH = 3000;
const MAX_TOTAL_LENGTH = 12000;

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
    for (const [key,value] of requestBuckets) if (value.until <= now) requestBuckets.delete(key);
  }
  return bucket.count > MAX_REQUESTS_PER_MINUTE;
}

function normalizedParts(value: string) {
  const leading = value.match(/^\s*/)?.[0] ?? "";
  const trailing = value.match(/\s*$/)?.[0] ?? "";
  const coreEnd = Math.max(leading.length,value.length-trailing.length);
  return {leading,trailing,core:value.slice(leading.length,coreEnd)};
}

async function hashCacheKey(source: string,target: string,text: string): Promise<string> {
  const input = new TextEncoder().encode(CACHE_VERSION + "\n" + source + "\n" + target + "\n" + text);
  const digest = await crypto.subtle.digest("SHA-256",input);
  return Array.from(new Uint8Array(digest)).map(value=>value.toString(16).padStart(2,"0")).join("");
}

async function loadCached(keys: string[]): Promise<Map<string,string>> {
  const found = new Map<string,string>();
  if (!keys.length) return found;
  const url = new URL(SUPABASE_URL + "/rest/v1/zc_translation_cache");
  url.searchParams.set("select","cache_key,translated_text");
  url.searchParams.set("cache_key","in.(" + keys.join(",") + ")");
  const response = await fetch(url,{
    headers:{"apikey":SERVICE_KEY,"Authorization":"Bearer "+SERVICE_KEY}
  });
  if (!response.ok) throw new Error("Shared translation cache lookup failed.");
  const rows = await response.json();
  if (Array.isArray(rows)) for (const row of rows) {
    if (typeof row.cache_key==="string" && typeof row.translated_text==="string") {
      found.set(row.cache_key,row.translated_text);
    }
  }
  return found;
}

async function saveCached(rows: Array<Record<string,unknown>>): Promise<number> {
  if (!rows.length) return 0;
  const response = await fetch(SUPABASE_URL + "/rest/v1/zc_translation_cache?on_conflict=cache_key",{
    method:"POST",
    headers:{
      "apikey":SERVICE_KEY,
      "Authorization":"Bearer "+SERVICE_KEY,
      "Content-Type":"application/json",
      "Prefer":"resolution=ignore-duplicates,return=minimal"
    },
    body:JSON.stringify(rows)
  });
  if (!response.ok) throw new Error("Shared translation cache could not save this result.");
  return rows.length;
}

function validLanguage(value: unknown): value is string {
  return typeof value==="string" && LANGUAGES.has(value.toLowerCase());
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin") ?? "";
  if (!allowedOrigin(origin)) return new Response("Origin not allowed.",{status:403});
  if (req.method==="OPTIONS") return new Response("ok",{status:200,headers:cors(origin)});
  if (req.method!=="POST") return json({error:"Method not allowed."},405,origin);
  if (!SUPABASE_URL || !SERVICE_KEY) return json({error:"Translation cache is not configured."},503,origin);

  const ip=(req.headers.get("CF-Connecting-IP")||req.headers.get("x-forwarded-for")||"unknown").split(",")[0].trim();
  if (overLimit(ip)) return json({error:"Translation cache request limit reached. Please try again shortly."},429,origin);
  const contentLength=Number(req.headers.get("Content-Length")||0);
  if (contentLength>24000) return json({error:"Translation request is too large."},413,origin);

  try {
    const body=await req.json();
    const mode=String(body?.mode||"lookup");
    if (mode==="save") {
      const entries=body?.entries;
      if (!Array.isArray(entries)||entries.length<1||entries.length>MAX_TEXTS) {
        return json({error:"Invalid cache save batch."},400,origin);
      }
      const rows: Array<Record<string,unknown>>=[];
      for (const entry of entries) {
        const source=String(entry?.sourceLang||"auto").toLowerCase();
        const target=String(entry?.targetLang||"").toLowerCase();
        const sourceText=typeof entry?.sourceText==="string"?entry.sourceText.trim():"";
        const translatedText=typeof entry?.translatedText==="string"?entry.translatedText.trim():"";
        if ((source!=="auto"&&!validLanguage(source))||!validLanguage(target)) {
          return json({error:"Unsupported cache language."},400,origin);
        }
        if (!sourceText||sourceText.length>MAX_TEXT_LENGTH||!translatedText||translatedText.length>6000) {
          return json({error:"Invalid cache text."},400,origin);
        }
        if (source===target) continue;
        rows.push({
          cache_key:await hashCacheKey(source,target,sourceText),
          source_lang:source,
          target_lang:target,
          source_text:sourceText,
          translated_text:translatedText,
          provider:"google-gtx-browser"
        });
      }
      const savedCount=await saveCached(rows);
      return json({ok:true,savedCount},200,origin);
    }
    if (mode!=="lookup") return json({error:"Unknown translation cache action."},400,origin);

    const target=String(body?.targetLang||"").toLowerCase();
    let source=String(body?.sourceLang||"auto").toLowerCase();
    if (source==="autodetect") source="auto";
    if (!validLanguage(target)) return json({error:"Unsupported target language."},400,origin);
    if (source!=="auto"&&!validLanguage(source)) source="auto";

    const texts=body?.texts;
    if (!Array.isArray(texts)||texts.length<1||texts.length>MAX_TEXTS) {
      return json({error:"Invalid translation lookup batch."},400,origin);
    }
    let total=0;
    const items=texts.map((raw:unknown,index:number)=>{
      if (typeof raw!=="string") throw new Error("Every translation value must be text.");
      if (raw.length>MAX_TEXT_LENGTH) throw new Error("One or more text blocks are too long.");
      total+=raw.length;
      return {index,value:raw,...normalizedParts(raw)};
    });
    if (total>MAX_TOTAL_LENGTH) return json({error:"Translation lookup batch is too large."},413,origin);

    const keys=new Map<number,string>();
    for (const item of items) {
      if (item.core&&source!==target) keys.set(item.index,await hashCacheKey(source,target,item.core));
    }
    const cache=await loadCached(Array.from(new Set(keys.values())));
    const translations: Array<string|null>=items.map(item=>item.value);
    const missingIndexes:number[]=[];
    let cacheHits=0;
    for (const item of items) {
      const key=keys.get(item.index);
      if (!key) continue;
      const value=cache.get(key);
      if (value===undefined) {
        translations[item.index]=null;
        missingIndexes.push(item.index);
      } else {
        translations[item.index]=item.leading+value+item.trailing;
        cacheHits++;
      }
    }
    return json({translations,missingIndexes,cacheHits,provider:"google-gtx-browser-cache"},200,origin);
  } catch (error) {
    const message=error instanceof Error?error.message:"Invalid translation request.";
    return json({error:message},400,origin);
  }
});
