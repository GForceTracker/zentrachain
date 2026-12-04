import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").trim();
const SERVICE_KEY = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();

function getPublishableKey(): string {
  const legacy = (Deno.env.get("SUPABASE_ANON_KEY") ?? "").trim();
  if (legacy) return legacy;
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}");
    const key = keys?.default ?? Object.values(keys ?? {})[0];
    return typeof key === "string" ? key.trim() : "";
  } catch {
    return "";
  }
}

const PUBLISHABLE_KEY = getPublishableKey();

function response(data: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

async function hmacHex(value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SERVICE_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("");
}

function requestIp(req: Request): string {
  const value = (req.headers.get("cf-connecting-ip")
    ?? req.headers.get("x-real-ip")
    ?? req.headers.get("x-forwarded-for")
    ?? "").split(",")[0].trim();
  return value && value.toLowerCase() !== "local" ? value : "";
}

async function persistentRateLimit(
  bucketKey: string,
  action: string,
  mode: "check" | "fail" | "success",
  maxAttempts: number,
  windowSeconds: number
): Promise<{ allowed: boolean; retry_after: number }> {
  const result = await fetch(SUPABASE_URL + "/rest/v1/rpc/zc_auth_rate_limit", {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      p_bucket_key: bucketKey,
      p_action: action,
      p_mode: mode,
      p_max_attempts: maxAttempts,
      p_window_seconds: windowSeconds,
      p_lock_seconds: 120
    }),
    cache: "no-store"
  });
  if (!result.ok) {
    console.error("Persistent login rate limiter failed:", result.status);
    throw new Error("Login protection is temporarily unavailable. Please try again.");
  }
  const data = await result.json().catch(() => ({}));
  return { allowed: data?.allowed === true, retry_after: Math.max(0, Number(data?.retry_after) || 0) };
}

async function setCooldown(retryAfter: number) {
  const value = Math.max(1, Math.ceil(retryAfter || 120));
  return response({
    ok: false,
    error: "Too many unsuccessful login attempts. Please wait before trying again.",
    retry_after: value
  }, 429, { "Retry-After": String(value) });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return response({ ok: true });
  if (req.method !== "POST") return response({ error: "Method not allowed" }, 405);

  try {
    if (!SUPABASE_URL || !SERVICE_KEY || !PUBLISHABLE_KEY) {
      return response({ error: "Login is not configured. Please try again later." }, 503);
    }

    const body = await req.json().catch(() => ({}));
    const email = String(body?.email ?? "").trim().toLowerCase();
    const password = String(body?.password ?? "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password) {
      return response({ error: "Enter a valid email address and password." }, 400);
    }
    if (email.length > 254 || password.length > 1024) {
      return response({ error: "The login details are not valid." }, 400);
    }

    const ip = requestIp(req);
    const ipBucketKey = ip ? await hmacHex("zc-login-ip:v1:" + ip) : "";
    const emailBucketKey = await hmacHex("zc-login-email:v1:" + email);

    if (ipBucketKey) {
      const ipCheck = await persistentRateLimit(ipBucketKey, "login_ip", "check", 10, 300);
      if (!ipCheck.allowed) return await setCooldown(ipCheck.retry_after);
    }
    const emailCheck = await persistentRateLimit(emailBucketKey, "login_email", "check", 5, 600);
    if (!emailCheck.allowed) return await setCooldown(emailCheck.retry_after);

    const authResponse = await fetch(SUPABASE_URL + "/auth/v1/token?grant_type=password", {
      method: "POST",
      headers: {
        apikey: PUBLISHABLE_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ email, password }),
      cache: "no-store"
    });

    const session = await authResponse.json().catch(() => ({}));

    if (authResponse.ok && session?.access_token && session?.refresh_token) {
      const cleanup = [
        persistentRateLimit(emailBucketKey, "login_email", "success", 5, 600)
      ];
      if (ipBucketKey) cleanup.push(persistentRateLimit(ipBucketKey, "login_ip", "success", 10, 300));
      await Promise.all(cleanup);
      return response({
        ok: true,
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        token_type: session.token_type,
        expires_in: session.expires_in,
        expires_at: session.expires_at,
        user: session.user
      });
    }

    if (authResponse.status === 400 || authResponse.status === 401) {
      const failed = [
        persistentRateLimit(emailBucketKey, "login_email", "fail", 5, 600)
      ];
      if (ipBucketKey) failed.push(persistentRateLimit(ipBucketKey, "login_ip", "fail", 10, 300));
      const results = await Promise.all(failed);
      const retry = Math.max(0, ...results.filter(item => !item.allowed).map(item => item.retry_after));
      if (retry > 0) return await setCooldown(retry);
      return response({ ok: false, error: "Email or password is incorrect. Please check your details and try again." }, 401);
    }

    if (authResponse.status === 429) {
      const retry = Math.max(1, Number(authResponse.headers.get("retry-after")) || 60);
      return response({
        ok: false,
        error: "The sign-in service is temporarily rate-limiting requests. Please wait before retrying.",
        retry_after: retry
      }, 429, { "Retry-After": String(retry) });
    }

    console.error("Supabase password login returned:", authResponse.status);
    return response({ ok: false, error: "Login could not be completed right now. Please try again." }, 503);
  } catch (error) {
    console.error("auth-login error:", error);
    return response({
      ok: false,
      error: String((error as Error)?.message ?? "").includes("rate limiter")
        ? "Login protection is temporarily unavailable. Please try again."
        : "Login could not be completed right now. Please try again."
    }, 503);
  }
});
