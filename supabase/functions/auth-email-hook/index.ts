import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").trim();
const HOOK_SECRET = (Deno.env.get("AUTH_EMAIL_HOOK_SECRET") ?? "").trim();
const SENDERLIBERTY_KEY = (Deno.env.get("SENDERLIBERTY_API_KEY") ?? Deno.env.get("SL_API_KEY") ?? "").trim();
const SENDERLIBERTY_FROM = (Deno.env.get("SENDERLIBERTY_FROM") ?? "").trim();
const MJ_KEY = (Deno.env.get("MAILJET_API_KEY") ?? "").trim();
const MJ_SECRET = (Deno.env.get("MAILJET_SECRET_KEY") ?? "").trim();

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, webhook-id, webhook-timestamp, webhook-signature",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[char] ?? char));
}

function shell(title: string, bodyHtml: string, footerHtml = ""): string {
  return '<div style="margin:0;background:#f2f6f3;padding:32px 12px;font-family:Arial,Helvetica,sans-serif;color:#173329">'
    + '<div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #dce8e0;border-radius:18px;overflow:hidden">'
    + '<div style="background:#06180f;padding:22px 26px;color:#9be8c5;font-size:16px;font-weight:800;letter-spacing:2px">ZENTRACHAIN</div>'
    + '<div style="padding:28px 26px">'
    + '<h2 style="margin:0 0 12px;font-size:22px;color:#102a1f">' + title + '</h2>'
    + bodyHtml
    + footerHtml
    + '<p style="margin:24px 0 0;color:#82938a;font-size:12px;line-height:1.5">If you did not request this email, you can safely ignore it. Never share your verification code or password.</p>'
    + '</div></div></div>';
}

async function verifyStandardWebhook(sigHeader: string, webhookId: string, timestamp: string, rawBody: string): Promise<boolean> {
  try {
    if (!HOOK_SECRET || !sigHeader || !webhookId || !timestamp) return false;
    const secretB64 = HOOK_SECRET.split("whsec_")[1] ?? "";
    if (!secretB64) return false;
    const keyBytes = Uint8Array.from(atob(secretB64), c => c.charCodeAt(0));
    const signed = webhookId + "." + timestamp + "." + rawBody;
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signed)));
    let expected = "";
    for (const b of mac) expected += String.fromCharCode(b);
    const expectedB64 = btoa(expected);
    return sigHeader.split(" ").some((part) => {
      const signature = part.startsWith("v1,") ? part.slice(3) : part;
      return signature === expectedB64;
    });
  } catch (error) {
    console.error("Auth email hook signature verification failed:", error);
    return false;
  }
}

async function sendViaSenderLiberty(to: string, subject: string, html: string, text: string): Promise<{ ok: boolean; error?: string; status?: number }> {
  if (!SENDERLIBERTY_KEY) return { ok: false, error: "SENDERLIBERTY_API_KEY is not configured" };
  try {
    const payload: Record<string, unknown> = { to, subject, html, text };
    if (SENDERLIBERTY_FROM) payload.from = SENDERLIBERTY_FROM;
    const result = await fetch("https://sendliberty.com/api/send", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + SENDERLIBERTY_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(4200)
    });
    const body = await result.text().catch(() => "");
    let data: Record<string, unknown> = {};
    try { data = body ? JSON.parse(body) : {}; } catch { /* Keep the provider response text for diagnostics. */ }
    if (!result.ok) {
      const detail = data?.message ?? data?.error ?? data?.detail ?? body.trim() ?? ("HTTP " + result.status);
      return { ok: false, status: result.status, error: String(detail).slice(0, 300) || ("HTTP " + result.status) };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
}

async function sendViaMailjet(to: string, subject: string, html: string, text: string): Promise<{ ok: boolean; error?: string; status?: number }> {
  if (!MJ_KEY || !MJ_SECRET) return { ok: false, error: "Mailjet credentials are not configured" };
  try {
    const result = await fetch("https://api.mailjet.com/v3.1/send", {
      method: "POST",
      headers: {
        "Authorization": "Basic " + btoa(MJ_KEY + ":" + MJ_SECRET),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        Messages: [{
          From: { Email: "zentrachain@hotmail.com", Name: "ZentraChain" },
          To: [{ Email: to, Name: to }],
          Subject: subject,
          HTMLPart: html,
          TextPart: text
        }]
      }),
      signal: AbortSignal.timeout(4200)
    });
    const body = await result.text().catch(() => "");
    let data: Record<string, any> = {};
    try { data = body ? JSON.parse(body) : {}; } catch { /* Keep the provider response text for diagnostics. */ }
    if (!result.ok) {
      const detail = data?.ErrorMessage ?? data?.Messages?.[0]?.Errors?.[0]?.ErrorMessage ?? body.trim() ?? ("HTTP " + result.status);
      return { ok: false, status: result.status, error: String(detail).slice(0, 300) || ("HTTP " + result.status) };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
}

async function deliverAuthenticationEmail(
  to: string,
  subject: string,
  html: string,
  text: string
): Promise<{ ok: boolean; error?: string }> {
  if (SENDERLIBERTY_KEY) {
    const primary = await sendViaSenderLiberty(to, subject, html, text);
    if (primary.ok) return primary;

    console.error("SenderLiberty authentication email failed:", primary.error ?? ("HTTP " + primary.status));

    // Use Mailjet as a backup only when both credentials are present.
    // A failed primary send must never cause Supabase to issue an unverified session.
    if (MJ_KEY && MJ_SECRET) {
      console.warn("SenderLiberty failed; trying the configured Mailjet fallback.");
      const fallback = await sendViaMailjet(to, subject, html, text);
      if (fallback.ok) {
        console.warn("Authentication email was delivered through the Mailjet fallback.");
        return fallback;
      }
      console.error("Mailjet authentication email fallback failed:", fallback.error ?? ("HTTP " + fallback.status));
      return { ok: false, error: "SenderLiberty and Mailjet delivery both failed." };
    }

    return { ok: false, error: primary.error ?? ("SenderLiberty HTTP " + primary.status) };
  }

  return await sendViaMailjet(to, subject, html, text);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return response({ ok: true });
  if (req.method !== "POST") return response({ error: "Method not allowed" }, 405);

  try {
    const rawBody = await req.text();
    const validSignature = await verifyStandardWebhook(
      req.headers.get("webhook-signature") ?? "",
      req.headers.get("webhook-id") ?? "",
      req.headers.get("webhook-timestamp") ?? "",
      rawBody
    );
    if (!validSignature) return response({ error: "Invalid hook signature" }, 401);

    const payload = JSON.parse(rawBody || "{}");
    const user = payload?.user ?? {};
    const emailData = payload?.email_data ?? {};
    const recipient = String(user?.email ?? emailData?.email ?? "").trim().toLowerCase();
    const action = String(emailData?.email_action_type ?? "signup");
    if (!recipient || !SUPABASE_URL) return response({ error: "Missing recipient or Supabase URL" }, 400);

    const safeName = escapeHtml(String(user?.user_metadata?.full_name ?? "").trim() || "there");
    const safeEmail = escapeHtml(recipient);
    let subject = "Your ZentraChain account code";
    let html = "";
    let text = "";

    if (action === "signup") {
      const code = String(emailData?.token ?? "").trim();
      if (!/^\d{6,8}$/.test(code)) return response({ error: "Supabase did not provide a valid email OTP" }, 400);
      subject = "Verify your ZentraChain account";
      html = shell(
        "Verify your email address",
        '<p style="margin:0 0 18px;color:#5c7267;line-height:1.6">Hi ' + safeName + ', use this one-time code to finish creating your ZentraChain account.</p>'
        + '<div style="margin:22px 0;padding:20px 12px;text-align:center;background:#eff9f2;border:1px solid #d6eee0;border-radius:14px">'
        + '<div style="font-size:12px;color:#668071;letter-spacing:1px;font-weight:700">YOUR VERIFICATION CODE</div>'
        + '<div style="margin-top:9px;color:#087b49;font-size:34px;font-weight:800;letter-spacing:9px">' + escapeHtml(code) + '</div>'
        + '</div><p style="margin:0;color:#5c7267;font-size:13px;line-height:1.6">Enter this code on the ZentraChain sign-up screen. This code can only be used once.</p>',
        '<p style="margin:16px 0 0;color:#82938a;font-size:12px">Account: ' + safeEmail + '</p>'
      );
      text = "Hi " + String(user?.user_metadata?.full_name ?? "there") + ", your ZentraChain email verification code is " + code + ". Enter it on the sign-up screen to finish creating your account. Never share this code.";
    } else {
      const token = String(emailData?.token_hash ?? emailData?.token ?? "");
      const redirectTo = String(emailData?.redirect_to ?? "");
      const site = String(emailData?.site_url ?? SUPABASE_URL);
      let linkType = action;
      let heading = "Confirm your email address";
      if (action === "recovery") {
        heading = "Password reset requested";
        subject = "Reset your ZentraChain password";
        linkType = "recovery";
      } else if (action === "magiclink") {
        heading = "Your sign-in link";
        subject = "Your ZentraChain login link";
      } else if (action === "invite") {
        heading = "You have been invited";
        subject = "You are invited to ZentraChain";
      } else if (action === "email_change") {
        heading = "Confirm your new email address";
        subject = "Confirm your new ZentraChain email address";
      } else {
        subject = "Confirm your ZentraChain email address";
      }
      const link = site + "/auth/v1/verify?token=" + encodeURIComponent(token)
        + "&type=" + encodeURIComponent(linkType)
        + (redirectTo ? "&redirect_to=" + encodeURIComponent(redirectTo) : "");
      html = shell(
        heading,
        '<p style="margin:0 0 18px;color:#5c7267;line-height:1.6">Hi ' + safeName + ', use the secure button below to continue.</p>'
        + '<p style="color:#5c7267;font-size:13px">Account: <strong>' + safeEmail + '</strong></p>',
        '<a href="' + escapeHtml(link) + '" style="display:inline-block;margin-top:8px;background:#20c783;color:#06180f;font-weight:800;padding:14px 24px;border-radius:10px;text-decoration:none">Continue securely</a>'
      );
      text = "Hi " + String(user?.user_metadata?.full_name ?? "there") + ", continue securely: " + link;
    }

    // SenderLiberty is primary. Mailjet is attempted only as a configured backup.
    const delivery = await deliverAuthenticationEmail(recipient, subject, html, text);
    if (!delivery.ok) {
      console.error("Authentication email delivery failed:", delivery.error);
      return response({ error: "Authentication email could not be delivered. Please retry." }, 503);
    }

    return response({ handled: true, sent: true });
  } catch (error) {
    console.error("auth-email-hook error:", error);
    return response({ error: "Authentication email hook failed" }, 500);
  }
});
