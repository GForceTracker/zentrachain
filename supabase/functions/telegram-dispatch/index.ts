import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").trim();
const SERVICE_KEY = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
function str(value: unknown, max = 500): string {
  return String(value ?? "").trim().slice(0, max);
}
function escapeHtml(value: unknown): string {
  return str(value, 4000).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c] ?? c));
}
function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
async function rpc(name: string, body: Record<string, unknown>) {
  const response = await fetch(SUPABASE_URL + "/rest/v1/rpc/" + name, {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(str(data?.message || data?.details || data?.hint, 350) || name + " failed (" + response.status + ")");
  return data;
}
async function rest(path: string, init: RequestInit = {}) {
  const response = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    ...init,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: init.signal ?? AbortSignal.timeout(12000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error("Database request failed (" + response.status + "): " + text.slice(0, 250));
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}
async function telegram(token: string, method: string, body: Record<string, unknown> = {}) {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.ok !== true) throw new Error(str(data?.description, 300) || "Telegram API returned HTTP " + response.status);
  return data.result;
}
function amount(value: unknown): string {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? "$" + number.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "$0.00";
}
async function referralLabel(userId: string): Promise<string> {
  try {
    const referralRows = await rest("referrals?select=referrer_id&referred_id=eq." + encodeURIComponent(userId) + "&limit=1") as Array<Record<string, unknown>>;
    const referrerId = str(referralRows?.[0]?.referrer_id, 80);
    if (!referrerId) return "No referral recorded";
    const profiles = await rest("profiles?select=full_name,email&id=eq." + encodeURIComponent(referrerId) + "&limit=1") as Array<Record<string, unknown>>;
    const referrer = profiles?.[0] ?? {};
    const name = str(referrer.full_name, 100) || "Member";
    const email = str(referrer.email, 150);
    return email ? name + " (" + email + ")" : name;
  } catch (error) {
    console.warn("Telegram signup referral lookup failed:", str((error as Error)?.message || error, 150));
    return "Could not verify referral";
  }
}
function inlineKeyboard(buttons: Array<Array<{ text: string; callback_data: string }>>) {
  return { inline_keyboard: buttons };
}
function notificationText(eventType: string, payload: Record<string, any>, referral: string) {
  const name = escapeHtml(payload.full_name || "Member");
  const email = escapeHtml(payload.email || "Not available");
  if (eventType === "signup") {
    return "🆕 <b>NEW USER SIGNUP</b>\n\n<b>Name:</b> " + name +
      "\n<b>Email:</b> " + email +
      "\n<b>Referred by:</b> " + escapeHtml(referral) +
      "\n<b>Joined:</b> " + escapeHtml(new Date().toLocaleString("en-US", { timeZone: "UTC" }) + " UTC");
  }
  if (eventType === "signup_referral_linked") {
    return "👥 <b>REFERRAL LINKED TO NEW SIGNUP</b>\n\n<b>New member:</b> " + name +
      "\n<b>Email:</b> " + email +
      "\n<b>Referred by:</b> " + escapeHtml(payload.referrer_name || "Member") +
      (payload.referrer_email ? " (" + escapeHtml(payload.referrer_email) + ")" : "");
  }
  if (eventType === "deposit_request") {
    return "💰 <b>NEW DEPOSIT REQUEST</b>\n\n<b>Member:</b> " + name +
      "\n<b>Email:</b> " + email +
      "\n<b>Amount:</b> " + escapeHtml(amount(payload.amount) + " " + (payload.asset || "USDT")) +
      "\n<b>Network:</b> " + escapeHtml(payload.network || "—") +
      "\n<b>Status:</b> " + escapeHtml(payload.status || "pending") +
      "\n<b>Transaction hash:</b> " + escapeHtml(payload.tx_hash || "Not supplied");
  }
  if (eventType === "withdrawal_request" || eventType === "tap_earn_withdrawal_request") {
    const title = eventType === "tap_earn_withdrawal_request" ? "NEW TAP TO EARN WITHDRAWAL REQUEST" : "NEW WITHDRAWAL REQUEST";
    return "🏧 <b>" + title + "</b>\n\n<b>Member:</b> " + name +
      "\n<b>Email:</b> " + email +
      "\n<b>Amount:</b> " + escapeHtml(amount(payload.amount) + " " + (payload.asset || "USDT")) +
      "\n<b>Network:</b> " + escapeHtml(payload.network || "—") +
      "\n<b>Status:</b> " + escapeHtml(payload.status || "pending") +
      "\n<b>Destination:</b> <code>" + escapeHtml(payload.destination_address || "Not available") + "</code>";
  }
  if (eventType === "direct_chat_message") {
    return "💬 <b>NEW DIRECT ADMIN CHAT MESSAGE</b>\n\n<b>From:</b> " + name +
      "\n<b>Email:</b> " + email +
      "\n\n" + escapeHtml(payload.message || "");
  }
  if (eventType === "group_chat_message") {
    return "👥 <b>NEW GROUP CHAT MESSAGE</b>\n\n<b>From:</b> " + name +
      "\n<b>Email:</b> " + email +
      "\n\n" + escapeHtml(payload.message || "");
  }
  if (eventType === "free_plan_claimed") {
    return "🎁 <b>FREE PLAN CLAIMED</b>\n\n<b>Member:</b> " + name +
      "\n<b>Email:</b> " + email +
      "\n<b>Plan:</b> " + escapeHtml(payload.plan_name || "Free plan") +
      "\n<b>Credit:</b> " + escapeHtml(amount(payload.amount));
  }
  if (eventType === "plan_purchased") {
    return "📈 <b>NEW PLAN PURCHASE</b>\n\n<b>Member:</b> " + name +
      "\n<b>Email:</b> " + email +
      "\n<b>Plan:</b> " + escapeHtml(payload.plan_name || "Investment plan") +
      "\n<b>Amount:</b> " + escapeHtml(amount(payload.amount)) +
      "\n<b>Rate:</b> " + escapeHtml(String(payload.rate ?? "—")) + "%";
  }
  return "🔔 <b>ZentraChain activity</b>\n\n" + escapeHtml(JSON.stringify(payload).slice(0, 1200));
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!SUPABASE_URL || !SERVICE_KEY) return json({ error: "Server configuration is missing" }, 503);

  let eventId = "";
  try {
    const body = await req.json().catch(() => ({}));
    eventId = str(body?.event_id, 80);
    if (!/^[0-9a-f-]{36}$/i.test(eventId)) return json({ error: "Invalid event ID" }, 400);

    const config = await rpc("zc_telegram_runtime_config", {});
    const suppliedSecret = req.headers.get("x-zc-telegram-dispatch-secret") ?? "";
    if (!config?.configured || !config?.enabled || !config?.bot_token ||
        !sameSecret(suppliedSecret, str(config.webhook_secret, 128))) {
      return json({ error: "Not authorized" }, 401);
    }

    const claimed = await rpc("zc_telegram_claim_event", { p_event_id: eventId });
    if (!claimed?.claimed) return json({ ok: true, duplicate: true });

    const payload = (claimed.payload ?? {}) as Record<string, any>;
    let referral = "";
    if (claimed.event_type === "signup") {
      // Referral linking is performed immediately after signup; brief delay lets the link_referral RPC finish first.
      await new Promise(resolve => setTimeout(resolve, 1100));
      referral = await referralLabel(str(payload.user_id, 80));
    }

    const message = notificationText(str(claimed.event_type, 80), payload, referral);
    const buttons: Array<Array<{ text: string; callback_data: string }>> = [];
    if (claimed.event_type === "direct_chat_message" && /^[0-9a-f-]{36}$/i.test(str(payload.conversation_id, 80))) {
      buttons.push([{ text: "↩ Reply to direct chat", callback_data: "reply:" + payload.conversation_id }]);
    } else if (claimed.event_type === "group_chat_message") {
      buttons.push([{ text: "↩ Reply to Group Chat", callback_data: "group_reply" }]);
    } else if (claimed.event_type === "signup" || claimed.event_type === "signup_referral_linked") {
      buttons.push([{ text: "👥 View new users", callback_data: "users:0" }]);
    }

    const recipients = Array.isArray(config.admin_users) && config.admin_users.length
      ? config.admin_users
      : [{ telegram_user_id: config.admin_telegram_user_id, chat_id: config.admin_chat_id }];
    const deliveries = await Promise.allSettled(recipients.map((recipient: Record<string, unknown>) =>
      telegram(config.bot_token, "sendMessage", {
        chat_id: str(recipient.chat_id || recipient.telegram_user_id, 40),
        text: message,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(buttons.length ? { reply_markup: inlineKeyboard(buttons) } : {}),
      })
    ));
    const delivered = deliveries.filter(item => item.status === "fulfilled").length;
    const failed = deliveries.length - delivered;
    if (!delivered) {
      throw new Error("Telegram notification could not be delivered to any authorized manager.");
    }
    if (failed) {
      console.warn("Telegram notification reached " + delivered + " manager(s); " + failed + " delivery(ies) failed.");
    }
    await rpc("zc_telegram_finish_event", { p_event_id: eventId, p_error: null });
    return json({ ok: true, delivered, failed });
  } catch (error) {
    const message = str((error as Error)?.message || error, 500);
    console.error("telegram-dispatch failed:", message);
    if (eventId) {
      try { await rpc("zc_telegram_finish_event", { p_event_id: eventId, p_error: message }); } catch (finishError) {
        console.error("telegram-dispatch could not record event failure:", str((finishError as Error)?.message || finishError, 180));
      }
    }
    return json({ error: "Telegram notification could not be delivered." }, 500);
  }
});