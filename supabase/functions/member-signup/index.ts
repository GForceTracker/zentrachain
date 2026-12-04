import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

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
  return new Response(JSON.stringify(data), { status, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders } });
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

const DISPOSABLE_DOMAIN_FEED = "https://raw.githubusercontent.com/mehrtat/disposable-email-domain/main/domains.txt";
let disposableDomainsCache: Set<string> | null = null;
let disposableDomainsCacheAt = 0;
let disposableDomainsFetch: Promise<Set<string> | null> | null = null;

async function getDisposableDomains(): Promise<Set<string> | null> {
  if (disposableDomainsCache && Date.now() - disposableDomainsCacheAt < 6 * 60 * 60 * 1000) {
    return disposableDomainsCache;
  }
  if (disposableDomainsFetch) return disposableDomainsFetch;

  disposableDomainsFetch = (async () => {
    try {
      const result = await fetch(DISPOSABLE_DOMAIN_FEED, {
        headers: { "Accept": "text/plain" },
        signal: AbortSignal.timeout(5000),
        cache: "no-store"
      });
      if (!result.ok) throw new Error("Disposable domain feed returned HTTP " + result.status);
      const text = await result.text();
      const next = new Set<string>();
      for (const entry of text.split(/\r?\n/)) {
        const domain = entry.trim().toLowerCase().replace(/^\*\./, "");
        if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/.test(domain)) {
          next.add(domain);
        }
      }
      if (next.size < 10000) throw new Error("Disposable domain feed was incomplete");
      disposableDomainsCache = next;
      disposableDomainsCacheAt = Date.now();
      return next;
    } catch (error) {
      console.warn("Disposable email feed refresh failed; using the database blocklist:", String(error));
      return disposableDomainsCache;
    } finally {
      disposableDomainsFetch = null;
    }
  })();

  return disposableDomainsFetch;
}

function matchesDisposableDomain(domain: string, blocked: Set<string>): boolean {
  let candidate = domain.toLowerCase();
  while (candidate.includes(".")) {
    if (blocked.has(candidate)) return true;
    candidate = candidate.slice(candidate.indexOf(".") + 1);
  }
  return blocked.has(candidate);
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
  mode: "check" | "attempt" | "success",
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
    console.error("Persistent signup rate limiter failed:", result.status);
    throw new Error("Account protection is temporarily unavailable. Please try again.");
  }
  const data = await result.json().catch(() => ({}));
  return { allowed: data?.allowed === true, retry_after: Math.max(0, Number(data?.retry_after) || 0) };
}

async function recordSignupFingerprint(userId: string, ipHash: string | null): Promise<void> {
  if (!userId) return;
  const result = await fetch(SUPABASE_URL + "/rest/v1/zc_signup_fingerprints", {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
      Prefer: "resolution=ignore-duplicates,return=minimal"
    },
    body: JSON.stringify({ user_id: userId, ip_hash: ipHash }),
    cache: "no-store"
  });
  if (!result.ok) console.error("Could not record signup risk fingerprint:", result.status);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return response({ ok: true });
  if (req.method !== "POST") return response({ error: "Method not allowed" }, 405);
  try {
    const ip = requestIp(req);
    const ipHash = ip ? await hmacHex("zc-signup-ip:v1:" + ip) : null;
    const body = await req.json().catch(() => ({}));
    const email = String(body?.email ?? "").trim().toLowerCase();
    const password = String(body?.password ?? "");
    const fullName = String(body?.full_name ?? "").trim().slice(0, 80);
    const challengeId = String(body?.challenge_id ?? "");
    const nonce = String(body?.nonce ?? "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return response({ error: "Enter a valid email address." }, 400);
    if (password.length < 8) return response({ error: "Password must be at least 8 characters." }, 400);
    if (!SUPABASE_URL || !SERVICE_KEY || !PUBLISHABLE_KEY) {
      return response({ error: "Account registration is not configured. Please try again later." }, 503);
    }

    const emailDomain = email.split("@").pop()!.toLowerCase();
    const domainUrl = new URL(SUPABASE_URL + "/rest/v1/zc_disposable_email_domains");
    domainUrl.searchParams.set("domain", "eq." + emailDomain);
    domainUrl.searchParams.set("select", "domain");
    const domainResponse = await fetch(domainUrl.toString(), {
      headers: { apikey: SERVICE_KEY, Authorization: "Bearer " + SERVICE_KEY },
      cache: "no-store"
    });
    if (!domainResponse.ok) {
      console.error("member-signup could not check disposable-email domains:", domainResponse.status);
      return response({ error: "Email security screening is temporarily unavailable. Please try again." }, 503);
    }
    const blockedDomains = await domainResponse.json().catch(() => []);
    if (blockedDomains.length) {
      return response({ error: "Temporary or disposable email addresses are not accepted. Please use a permanent email address." }, 400);
    }
    const updatedDisposableList = await getDisposableDomains();
    if (updatedDisposableList && matchesDisposableDomain(emailDomain, updatedDisposableList)) {
      return response({ error: "Temporary or disposable email addresses are not accepted. Please use a permanent email address." }, 400);
    }

    // Read the administrator-controlled email OTP requirement. Missing settings
    // default to ON so an incomplete configuration never disables verification.
    const otpSettingUrl = new URL(SUPABASE_URL + "/rest/v1/site_settings");
    otpSettingUrl.searchParams.set("setting_key", "eq.email_otp_required");
    otpSettingUrl.searchParams.set("select", "numeric_value");
    const otpSettingResponse = await fetch(otpSettingUrl.toString(), {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` }
    });
    if (!otpSettingResponse.ok) {
      console.error("member-signup could not read the email verification setting:", otpSettingResponse.status);
      return response({ error: "Signup settings are temporarily unavailable. Please try again." }, 503);
    }
    const otpSettingRows = await otpSettingResponse.json().catch(() => []);
    const requireEmailOtp = !otpSettingRows.length || Number(otpSettingRows[0]?.numeric_value ?? 1) !== 0;

    if (!/^[0-9a-f-]{36}$/i.test(challengeId)) return response({ error: "Please complete the CAPTCHA again." }, 400);

    // The image CAPTCHA is verified by captcha-verify. Only verified,
    // unused, unexpired challenges may authorize an account registration.
    const challengeUrl = new URL(SUPABASE_URL + "/rest/v1/captcha_challenges");
    challengeUrl.searchParams.set("id", "eq." + challengeId);
    challengeUrl.searchParams.set("select", "id,verified,used,created_at");
    const chRes = await fetch(challengeUrl.toString(), {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` }
    });
    const chRows = chRes.ok ? await chRes.json() : [];
    const ch = chRows[0];
    if (!ch) return response({ error: "CAPTCHA expired. Please verify the box again." }, 400);
    if (ch.used) return response({ error: "CAPTCHA already used. Please verify the box again." }, 400);
    if (!ch.verified) return response({ error: "Please complete the CAPTCHA verification first." }, 400);
    if (Date.now() - new Date(ch.created_at).getTime() > 600000) {
      return response({ error: "CAPTCHA expired. Please verify the box again." }, 400);
    }

    // Atomically consume the verified challenge so it cannot authorize
    // two registrations, even if two requests arrive at the same time.
    const consumeUrl = new URL(SUPABASE_URL + "/rest/v1/captcha_challenges");
    consumeUrl.searchParams.set("id", "eq." + challengeId);
    consumeUrl.searchParams.set("verified", "eq.true");
    consumeUrl.searchParams.set("used", "eq.false");
    const consume = await fetch(consumeUrl.toString(), {
      method: "PATCH",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify({ used: true })
    });
    const consumedRows = consume.ok ? await consume.json() : [];
    if (!consumedRows.length) return response({ error: "CAPTCHA expired or already used. Please verify again." }, 400);

    // Durable, database-backed attempt limits survive Edge Function restarts and scaling.
    const ipBucket = ipHash ? await persistentRateLimit(ipHash, "signup_ip", "attempt", 5, 600) : { allowed: true, retry_after: 0 };
    const emailBucketKey = await hmacHex("zc-signup-email:v1:" + email);
    const emailBucket = await persistentRateLimit(emailBucketKey, "signup_email", "attempt", 3, 3600);
    const blockedFor = Math.max(ipBucket.allowed ? 0 : ipBucket.retry_after, emailBucket.allowed ? 0 : emailBucket.retry_after);
    if (blockedFor > 0) {
      return response({
        ok: false,
        error: "Too many account-creation attempts. Please wait for the security timer before trying again.",
        retry_after: blockedFor
      }, 429, { "Retry-After": String(blockedFor) });
    }

    // When the admin disables email OTP, create an email-confirmed Auth user
    // through the server-only Admin API. The frontend then signs the user in.
    // This does not change Supabase's global email-confirmation configuration.
    if (!requireEmailOtp) {
      const createConfirmed = await fetch(SUPABASE_URL + "/auth/v1/admin/users", {
        method: "POST",
        headers: {
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          email,
          password,
          email_confirm: true,
          user_metadata: { full_name: fullName }
        })
      });
      const confirmedUser = await createConfirmed.json().catch(() => ({}));
      if (!createConfirmed.ok) {
        const message = String(confirmedUser?.msg ?? confirmedUser?.message ?? confirmedUser?.error_description ?? confirmedUser?.error ?? "");
        const friendly = /already|registered|exists/i.test(message)
          ? "This email may already have an account. Log in instead."
          : /disposable or temporary email/i.test(message)
            ? "Temporary or disposable email addresses are not accepted. Please use a permanent email address."
            : "Your account could not be created. Check your details and try again.";
        return response({ error: friendly }, 400);
      }
      await recordSignupFingerprint(String(confirmedUser?.id ?? ""), ipHash);
      return response({ ok: true, created_without_code: true, needs_confirmation: false });
    }

    // With email OTP enabled, use the public signup endpoint so the existing
    // SenderLiberty verification-code flow continues unchanged.
    const create = await fetch(SUPABASE_URL + "/auth/v1/signup", {
      method: "POST",
      headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, data: { full_name: fullName } }),
    });
    const created = await create.json().catch(() => ({}));
    if (!create.ok) {
      const message = String(created?.msg ?? created?.message ?? created?.error_description ?? created?.error ?? "");
      const friendly = /disposable|temporary email/i.test(message)
        ? "Temporary or disposable email addresses are not accepted. Please use a permanent email address."
        : /already|registered|exists/i.test(message)
          ? "This email may already have an account. Log in or request a new verification email."
          : /hook|unexpected_failure|email.*(send|deliver)|temporarily unavailable/i.test(message)
            ? "We could not send your verification email right now. Please try again in a moment. Your account has not been activated."
            : "Signup could not be completed. Check your details and try again.";
      return response({ error: friendly }, 400);
    }

    // Never allow signup to establish a session before the email OTP is verified.
    // If hosted Supabase email confirmation is disabled, signup auto-confirms the
    // user and returns a session. Delete that just-created user and fail closed.
    const session = created?.session;
    const createdUserId = String(created?.user?.id ?? "").trim();
    const isEmailConfirmed = Boolean(
      created?.user?.email_confirmed_at ??
      created?.user?.confirmed_at ??
      null
    );
    if ((session?.access_token && session?.refresh_token) || isEmailConfirmed) {
      if (createdUserId) {
        const remove = await fetch(
          SUPABASE_URL + "/auth/v1/admin/users/" + encodeURIComponent(createdUserId),
          {
            method: "DELETE",
            headers: {
              apikey: SERVICE_KEY,
              Authorization: `Bearer ${SERVICE_KEY}`,
            },
          }
        );
        if (!remove.ok) {
          console.error("member-signup could not remove an auto-confirmed user:", remove.status);
        }
      }
      return response({
        error: "Email confirmation is disabled in Supabase. Enable Confirm email under Authentication > Providers > Email, then try signing up again."
      }, 503);
    }

    await recordSignupFingerprint(String(created?.user?.id ?? ""), ipHash);
    return response({ ok: true, needs_confirmation: true });
  } catch (e) {
    console.error("member-signup error", e);
    return response({ error: "Signup failed. Please try again." }, 500);
  }
});
