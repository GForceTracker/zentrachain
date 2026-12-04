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
    console.error("Persistent OTP verification rate limiter failed:", result.status);
    throw new Error("Verification protection is temporarily unavailable. Please try again.");
  }
  const data = await result.json().catch(() => ({}));
  return { allowed: data?.allowed === true, retry_after: Math.max(0, Number(data?.retry_after) || 0) };
}

function cooldown(retryAfter: number, message: string) {
  const value = Math.max(1, Math.ceil(retryAfter || 120));
  return response({
    ok: false,
    error: message || "Too many code attempts. Please wait before trying again.",
    retry_after: value
  }, 429, { "Retry-After": String(value) });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return response({ ok: true });
  if (req.method !== "POST") return response({ error: "Method not allowed" }, 405);

  try {
    if (!SUPABASE_URL || !SERVICE_KEY || !PUBLISHABLE_KEY) {
      return response({ error: "Email verification is not configured. Please try again later." }, 503);
    }

    const body = await req.json().catch(() => ({}));
    const email = String(body?.email ?? "").trim().toLowerCase();
    const token = String(body?.token ?? "").trim();
    const type = String(body?.type ?? "email").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
        || email.length > 254
        || !/^\d{6}$/.test(token)
        || !["email", "recovery"].includes(type)) {
      return response({ error: "Enter the email address and six-digit code correctly." }, 400);
    }

    const ip = requestIp(req);
    const ipBucketKey = ip ? await hmacHex("zc-verify-ip:v1:" + ip) : "";
    const emailBucketKey = await hmacHex("zc-verify-email:v1:" + email);

    if (ipBucketKey) {
      const ipCheck = await persistentRateLimit(ipBucketKey, "verify_ip", "check", 10, 300);
      if (!ipCheck.allowed) return cooldown(ipCheck.retry_after, "Too many verification attempts. Please wait before trying again.");
    }
    const emailCheck = await persistentRateLimit(emailBucketKey, "verify_email", "check", 5, 600);
    if (!emailCheck.allowed) return cooldown(emailCheck.retry_after, "Too many verification attempts for this email. Please wait before trying again.");

    const result = await fetch(SUPABASE_URL + "/auth/v1/verify", {
      method: "POST",
      headers: {
        apikey: PUBLISHABLE_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ email, token, type }),
      cache: "no-store"
    });
    const verified = await result.json().catch(() => ({}));

    if (result.ok && verified?.access_token && verified?.refresh_token) {
      const cleanup = [
        persistentRateLimit(emailBucketKey, "verify_email", "success", 5, 600)
      ];
      if (ipBucketKey) cleanup.push(persistentRateLimit(ipBucketKey, "verify_ip", "success", 10, 300));
      await Promise.all(cleanup);
      return response({
        ok: true,
        access_token: verified.access_token,
        refresh_token: verified.refresh_token,
        token_type: verified.token_type,
        expires_in: verified.expires_in,
        expires_at: verified.expires_at,
        user: verified.user
      });
    }

    if ([400, 401, 403, 422].includes(result.status)) {
      const failed = [
        persistentRateLimit(emailBucketKey, "verify_email", "fail", 5, 600)
      ];
      if (ipBucketKey) failed.push(persistentRateLimit(ipBucketKey, "verify_ip", "fail", 10, 300));
      const limits = await Promise.all(failed);
      const retry = Math.max(0, ...limits.filter(item => !item.allowed).map(item => item.retry_after));
      if (retry > 0) return cooldown(retry, "Too many verification attempts. Please wait before trying again.");
      return response({ ok: false, error: "The verification code is incorrect or has expired. Request a new code and try again." }, 400);
    }

    if (result.status === 429) {
      const retry = Math.max(1, Number(result.headers.get("retry-after")) || 60);
      return cooldown(retry, "The email service is rate-limiting verification requests. Please wait before retrying.");
    }

    console.error("Supabase OTP verification returned:", result.status);
    return response({ ok: false, error: "Email verification could not be completed right now. Please try again." }, 503);
  } catch (error) {
    console.error("auth-verify error:", error);
    return response({ ok: false, error: "Email verification could not be completed right now. Please try again." }, 503);
  }
});
