const LANGUAGES = new Set([
  "af","am","ar","ast","az","ba","be","bg","bn","br","bs","ca","ceb","cs","cy","da","de","el","en","es","et","fa","ff","fi","fr","fy","ga","gd","gl","gu","ha","he","hi","hr","ht","hu","hy","id","ig","ilo","is","it","ja","jv","ka","kk","km","kn","ko","lb","lg","ln","lo","lt","lv","mg","mk","ml","mn","mr","ms","my","ne","nl","no","ns","oc","or","pa","pl","ps","pt","ro","ru","sd","si","sk","sl","so","sq","sr","ss","su","sv","sw","ta","th","tl","tn","tr","uk","ur","uz","vi","wo","xh","yi","yo","zh","zu"
]);

const requestBuckets = new Map();
const MAX_REQUESTS_PER_MINUTE = 30;
const MAX_TEXTS_PER_REQUEST = 24;
const MAX_TEXT_LENGTH = 700;
const MAX_TOTAL_LENGTH = 2600;

function json(data, status, origin) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Vary": "Origin"
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "POST, OPTIONS, GET";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return new Response(JSON.stringify(data), { status: status || 200, headers });
}

function allowedOrigin(origin) {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:") return false;
    if (url.hostname === "zentrachain.vercel.app" || url.hostname === "zentrachain.pages.dev") return true;
    return url.hostname.endsWith(".vercel.app") && url.hostname.includes("zentrachain");
  } catch (_) {
    return false;
  }
}

function overLimit(ip) {
  const now = Date.now();
  let bucket = requestBuckets.get(ip);
  if (!bucket || bucket.until <= now) bucket = { count: 0, until: now + 60000 };
  bucket.count += 1;
  requestBuckets.set(ip, bucket);
  if (requestBuckets.size > 2000) {
    for (const [key, value] of requestBuckets) {
      if (value.until <= now) requestBuckets.delete(key);
    }
  }
  return bucket.count > MAX_REQUESTS_PER_MINUTE;
}

function marker(index, kind) {
  return "ZC" + kind + String(index).padStart(4, "0") + "Z";
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);
    const publicHealthCheck = request.method === "GET" && url.pathname === "/health" && !origin;
    if (!allowedOrigin(origin) && !publicHealthCheck) return json({ error: "Origin not allowed." }, 403, null);
    if (request.method === "OPTIONS") return json({}, 200, origin);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "zentrachain-language" }, 200, origin || null);
    }
    if (request.method !== "POST" || url.pathname !== "/translate") {
      return json({ error: "Not found." }, 404, origin);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (overLimit(ip)) return json({ error: "Translation rate limit reached. Please try again shortly." }, 429, origin);

    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (contentLength > 18000) return json({ error: "Request is too large." }, 413, origin);

    let body;
    try {
      body = await request.json();
    } catch (_) {
      return json({ error: "Invalid request body." }, 400, origin);
    }

    const targetLang = String(body && body.targetLang || "").toLowerCase();
    const texts = body && body.texts;
    if (!LANGUAGES.has(targetLang)) return json({ error: "Unsupported language." }, 400, origin);
    if (!Array.isArray(texts) || texts.length < 1 || texts.length > MAX_TEXTS_PER_REQUEST) {
      return json({ error: "Invalid translation batch." }, 400, origin);
    }

    let total = 0;
    const cleanTexts = [];
    for (const value of texts) {
      if (typeof value !== "string") return json({ error: "Invalid text value." }, 400, origin);
      const text = value.trim();
      if (!text || text.length > MAX_TEXT_LENGTH) return json({ error: "Text is empty or too long." }, 400, origin);
      total += text.length;
      cleanTexts.push(text.replace(/[\r\n]+/g, " "));
    }
    if (total > MAX_TOTAL_LENGTH) return json({ error: "Translation batch is too large." }, 413, origin);

    if (targetLang === "en") return json({ translations: cleanTexts, language: "en" }, 200, origin);

    const prompt = cleanTexts.map((text, index) =>
      marker(index, "START") + " " + text + " " + marker(index, "END")
    ).join("\n");

    try {
      const result = await env.AI.run("@cf/meta/m2m100-1.2b", {
        text: prompt,
        source_lang: "en",
        target_lang: targetLang
      });
      const translated = String(result && result.translated_text || "");
      const translations = cleanTexts.map((_, index) => {
        const startMarker = marker(index, "START");
        const endMarker = marker(index, "END");
        const startAt = translated.indexOf(startMarker);
        const endAt = translated.indexOf(endMarker, startAt + startMarker.length);
        if (startAt < 0 || endAt < 0) throw new Error("Translation segment markers were not preserved.");
        return translated.slice(startAt + startMarker.length, endAt).trim();
      });
      if (translations.some((value) => !value)) throw new Error("The translator returned an empty segment.");
      return json({ translations, language: targetLang }, 200, origin);
    } catch (error) {
      return json({ error: "Translation service is temporarily unavailable." }, 503, origin);
    }
  }
};