import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").trim();
const SERVICE_KEY = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
const PUBLISHABLE_KEY = (() => {
  const legacy = (Deno.env.get("SUPABASE_ANON_KEY") ?? "").trim();
  if (legacy) return legacy;
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}");
    const value = keys?.default ?? Object.values(keys ?? {})[0];
    return typeof value === "string" ? value.trim() : "";
  } catch { return ""; }
})();

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers });
}
function str(value: unknown, max = 500): string {
  return String(value ?? "").trim().slice(0, max);
}
function isChatId(value: string): boolean {
  return /^-?[0-9]{4,20}$/.test(value);
}
function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(36));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function telegram(token: string, method: string, body: Record<string, unknown> = {}) {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.ok !== true) {
    const description = str(data?.description, 300) || "Telegram API returned HTTP " + response.status;
    throw new Error(description);
  }
  return data.result;
}
async function rpc(name: string, body: Record<string, unknown>, authorization: string, apiKey: string) {
  const response = await fetch(SUPABASE_URL + "/rest/v1/rpc/" + name, {
    method: "POST",
    headers: {
      apikey: apiKey,
      Authorization: authorization,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(str(data?.message || data?.details || data?.hint, 350) || name + " failed (" + response.status + ")");
  return data;
}
async function requireAdmin(req: Request) {
  if (!SUPABASE_URL || !SERVICE_KEY || !PUBLISHABLE_KEY) throw new Error("Telegram integration is not configured on the server.");
  const authorization = req.headers.get("authorization") ?? "";
  if (!authorization.startsWith("Bearer ")) throw new Error("Please sign in as an administrator.");
  const userResponse = await fetch(SUPABASE_URL + "/auth/v1/user", {
    headers: { apikey: PUBLISHABLE_KEY, Authorization: authorization },
    signal: AbortSignal.timeout(10000),
  });
  if (!userResponse.ok) throw new Error("Your administrator session is invalid or expired. Sign in again.");
  const user = await userResponse.json().catch(() => ({}));
  if (!user?.id) throw new Error("Could not verify your administrator account.");

  const profileUrl = new URL(SUPABASE_URL + "/rest/v1/profiles");
  profileUrl.searchParams.set("id", "eq." + user.id);
  profileUrl.searchParams.set("select", "id,role");
  profileUrl.searchParams.set("limit", "1");
  const profileResponse = await fetch(profileUrl, {
    headers: { apikey: SERVICE_KEY, Authorization: "Bearer " + SERVICE_KEY },
    signal: AbortSignal.timeout(10000),
  });
  const profiles = profileResponse.ok ? await profileResponse.json().catch(() => []) : [];
  if (!profiles?.[0] || profiles[0].role !== "admin") throw new Error("Administrator access required.");
  return { userId: String(user.id), authorization, apiKey: PUBLISHABLE_KEY };
}
function normalizeChoice(update: Record<string, any>) {
  const message = update.message ?? update.edited_message ?? update.channel_post;
  if (!message?.chat?.id || !message?.from?.id || message.chat.type !== "private") return null;
  if (String(message.chat.id) !== String(message.from.id)) return null;
  const text = str(message.text, 100);
  if (!/^\/start(?:@\w+)?(?:\s|$)/i.test(text)) return null;
  return {
    chat_id: String(message.chat.id),
    admin_telegram_user_id: String(message.from.id),
    chat_type: str(message.chat.type, 30),
    chat_title: str(message.chat.title || [message.chat.first_name, message.chat.last_name].filter(Boolean).join(" ") || message.chat.username, 100),
    from_name: str([message.from.first_name, message.from.last_name].filter(Boolean).join(" ") || message.from.username, 100),
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const admin = await requireAdmin(req);
    const body = await req.json().catch(() => ({}));
    const action = str(body?.action, 30);
    const authorization = admin.authorization;

    if (action === "discover") {
      const token = str(body?.bot_token, 200);
      if (!/^[0-9]{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) return json({ error: "Paste the bot token from BotFather first." }, 400);
      const bot = await telegram(token, "getMe");
      const updates = await telegram(token, "getUpdates", {
        limit: 100,
        timeout: 0,
        allowed_updates: ["message", "edited_message", "channel_post"],
      });
      const choices = new Map<string, ReturnType<typeof normalizeChoice>>();
      for (const update of (Array.isArray(updates) ? updates : [])) {
        const choice = normalizeChoice(update);
        if (choice) choices.set(choice.chat_id + ":" + choice.admin_telegram_user_id, choice);
      }
      return json({
        ok: true,
        bot_username: str(bot?.username, 32),
        choices: Array.from(choices.values()).filter(Boolean),
        instruction: choices.size ? "" : "Open your bot in Telegram, press Start or send /start, then tap Detect chat again.",
      });
    }

    if (action === "save") {
      let token = str(body?.bot_token, 200);
      const adminTelegramUserId = str(body?.admin_telegram_user_id, 32);
      // Telegram private-chat destination is the administrator's numeric User ID.
      const chatId = adminTelegramUserId;
      if (!/^[0-9]{4,20}$/.test(adminTelegramUserId)) {
        return json({ error: "Enter your numeric Telegram User ID (4–20 digits)." }, 400);
      }

      // Read the previous bot securely. It remains untouched until the replacement
      // has passed token validation, private-chat validation and webhook setup.
      const previousConfig = await rpc("zc_telegram_runtime_config", {}, "Bearer " + SERVICE_KEY, SERVICE_KEY);
      if (previousConfig?.configured && previousConfig.admin_user_id !== admin.userId) {
        return json({ error: "This Telegram bot is connected by another administrator." }, 403);
      }

      // An empty token means reconnect/update the existing saved bot. A new token
      // replaces it automatically after the new bot has passed all preflight checks.
      if (!token) {
        if (!previousConfig?.configured || !previousConfig.bot_token) {
          return json({ error: "Enter the new BotFather token to connect a Telegram bot." }, 400);
        }
        token = str(previousConfig.bot_token, 200);
      }
      if (!/^[0-9]{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) {
        return json({ error: "The Telegram bot token format is invalid. Copy the current token from BotFather." }, 400);
      }

      const bot = await telegram(token, "getMe");
      if (!bot?.is_bot || !bot?.username) throw new Error("The supplied token does not identify a Telegram bot.");

      // Check that Telegram will allow this bot to reach the selected private chat
      // BEFORE replacing the old Vault token. Telegram requires the admin to open
      // the bot and press Start at least once.
      try {
        await telegram(token, "sendChatAction", { chat_id: chatId, action: "typing" });
      } catch (error) {
        throw new Error(
          "Telegram verified @" + str(bot.username, 32) +
          ", but it cannot message this Telegram User ID yet. Open the new bot in Telegram, press Start, then try again. Telegram response: " +
          str((error as Error)?.message || error, 220)
        );
      }

      const secret = randomSecret();
      const webhookUrl = SUPABASE_URL + "/functions/v1/telegram-bot-webhook";
      let webhookPrepared = false;
      let configSaved = false;
      let saved: unknown = null;

      try {
        await telegram(token, "setWebhook", {
          url: webhookUrl,
          secret_token: secret,
          allowed_updates: ["message", "callback_query"],
          drop_pending_updates: false,
        });
        webhookPrepared = true;

        // This RPC atomically swaps the encrypted token and deletes the old Vault
        // secret only after all Telegram preflight checks have succeeded.
        saved = await rpc("zc_save_telegram_config", {
          p_bot_token: token,
          p_admin_chat_id: chatId,
          p_admin_telegram_user_id: adminTelegramUserId,
          p_webhook_secret: secret,
          p_bot_username: str(bot.username, 32),
        }, authorization, admin.apiKey);
        configSaved = true;

        await rpc("zc_set_telegram_config_enabled", { p_enabled: true }, authorization, admin.apiKey);
      } catch (error) {
        if (!configSaved && webhookPrepared) {
          // Restore the previous webhook secret when reconnecting the same bot;
          // otherwise remove the uncommitted replacement bot's webhook.
          try {
            if (previousConfig?.bot_token && previousConfig.bot_token === token && previousConfig.webhook_secret) {
              await telegram(token, "setWebhook", {
                url: webhookUrl,
                secret_token: str(previousConfig.webhook_secret, 128),
                allowed_updates: ["message", "callback_query"],
                drop_pending_updates: false,
              });
            } else {
              await telegram(token, "deleteWebhook", { drop_pending_updates: false });
            }
          } catch { /* best-effort rollback */ }
        }

        if (configSaved) {
          throw new Error(
            "The new bot was saved, but activation did not finish. Use Send test message to retry activation. " +
            str((error as Error)?.message || error, 220)
          );
        }
        throw new Error(
          "The new bot was not saved, so the previous bot configuration was kept. " +
          str((error as Error)?.message || error, 260)
        );
      }

      // The new bot is now active. Remove the old bot's webhook only after the
      // database points to the new bot; a cleanup failure must not undo the switch.
      if (previousConfig?.bot_token && previousConfig.bot_token !== token) {
        try {
          await telegram(previousConfig.bot_token, "deleteWebhook", { drop_pending_updates: false });
        } catch (error) {
          console.warn("Old Telegram webhook cleanup failed:", str((error as Error)?.message || error, 150));
        }
      }

      const keyboard = {
        keyboard: [
          [{ text: "📊 Dashboard" }, { text: "👥 New Users" }],
          [{ text: "💬 Support Inbox" }, { text: "👥 Group Chat" }],
          [{ text: "🏧 Withdrawals" }],
          [{ text: "🔄 Refresh" }],
        ],
        resize_keyboard: true,
        is_persistent: true,
        input_field_placeholder: "Choose an admin action or reply to a chat",
      };
      try {
        await telegram(token, "sendMessage", {
          chat_id: chatId,
          text: "✅ <b>ZentraChain admin bot connected</b>\n\nYou will receive account alerts here. Use the keyboard below to review withdrawals, view new users, manage support conversations and open your dashboard.",
          parse_mode: "HTML",
          reply_markup: keyboard,
        });
      } catch (error) {
        // The private-chat preflight already succeeded; a welcome message failure
        // should not roll back an otherwise healthy bot registration.
        console.warn("Telegram welcome message could not be delivered:", str((error as Error)?.message || error, 180));
      }

      return json({
        ok: true,
        bot_username: str(bot.username, 32),
        admin_chat_id: chatId,
        enabled: true,
        replaced: Boolean(previousConfig?.configured && previousConfig.bot_token !== token),
        saved,
      });
    }

    if (action === "test") {
      const config = await rpc("zc_telegram_runtime_config", {}, "Bearer " + SERVICE_KEY, SERVICE_KEY);
      if (!config?.configured || !config?.bot_token || config.admin_user_id !== admin.userId) {
        return json({ error: "No Telegram bot is configured for this administrator. Enter a BotFather token and connect it first." }, 409);
      }

      // This action also repairs a saved-but-disabled configuration and re-enables
      // it after the webhook and private chat have both passed verification.
      const webhookUrl = SUPABASE_URL + "/functions/v1/telegram-bot-webhook";
      const webhookInfo = await telegram(config.bot_token, "getWebhookInfo");
      if (str(webhookInfo?.url, 500) !== webhookUrl) {
        await telegram(config.bot_token, "setWebhook", {
          url: webhookUrl,
          secret_token: str(config.webhook_secret, 128),
          allowed_updates: ["message", "callback_query"],
          drop_pending_updates: false,
        });
      }

      await telegram(config.bot_token, "sendMessage", {
        chat_id: config.admin_chat_id,
        text: "✅ <b>ZentraChain Telegram connection verified</b>\nYour private admin bot is ready. The webhook is active and queued Telegram messages can now be processed.",
        parse_mode: "HTML",
        reply_markup: {
          keyboard: [
            [{ text: "📊 Dashboard" }, { text: "👥 New Users" }],
            [{ text: "💬 Support Inbox" }, { text: "👥 Group Chat" }],
            [{ text: "🏧 Withdrawals" }],
            [{ text: "🔄 Refresh" }],
          ],
          resize_keyboard: true,
          is_persistent: true,
        },
      });
      await rpc("zc_set_telegram_config_enabled", { p_enabled: true }, authorization, admin.apiKey);
      return json({ ok: true, message: "Webhook verified, test message sent and Telegram bot activated.", webhook_url: webhookUrl });
    }

    if (action === "add-admin") {
      const telegramUserId = str(body?.telegram_user_id, 32);
      if (!/^[0-9]{4,20}$/.test(telegramUserId)) {
        return json({ error: "Enter a numeric Telegram User ID (4–20 digits)." }, 400);
      }
      const config = await rpc("zc_telegram_runtime_config", {}, "Bearer " + SERVICE_KEY, SERVICE_KEY);
      if (!config?.configured || !config?.bot_token || config.admin_user_id !== admin.userId) {
        return json({ error: "Connect your Telegram bot before adding managers." }, 409);
      }
      const existing = Array.isArray(config.admin_users) ? config.admin_users : [];
      if (existing.some((item: Record<string, unknown>) => String(item.telegram_user_id) === telegramUserId)) {
        return json({ ok: true, already_exists: true, telegram_user_id: telegramUserId });
      }

      // This confirms the Telegram user has opened the private bot chat and can
      // receive admin messages before their ID is added to the allow-list.
      try {
        await telegram(config.bot_token, "sendChatAction", { chat_id: telegramUserId, action: "typing" });
      } catch (error) {
        throw new Error(
          "Telegram cannot contact this User ID yet. Ask the person to open @" +
          str(config.bot_username, 32) + " and press Start, then add the ID again. " +
          str((error as Error)?.message || error, 180)
        );
      }

      const saved = await rpc("zc_add_telegram_admin", {
        p_telegram_user_id: telegramUserId,
      }, authorization, admin.apiKey);

      try {
        await telegram(config.bot_token, "sendMessage", {
          chat_id: telegramUserId,
          text: "✅ <b>You have been added as a ZentraChain Telegram bot manager.</b>\n\nYou can now use the admin keyboard to review withdrawals, view dashboard information, new users, Support Inbox and Group Chat.",
          parse_mode: "HTML",
          reply_markup: {
            keyboard: [
              [{ text: "📊 Dashboard" }, { text: "👥 New Users" }],
              [{ text: "💬 Support Inbox" }, { text: "👥 Group Chat" }],
              [{ text: "🏧 Withdrawals" }],
              [{ text: "🔄 Refresh" }],
            ],
            resize_keyboard: true,
            is_persistent: true,
          },
        });
      } catch (error) {
        // Do not leave a manager entry behind if the invitation message cannot
        // be delivered after the private-chat preflight.
        try {
          await rpc("zc_remove_telegram_admin", { p_telegram_user_id: telegramUserId }, authorization, admin.apiKey);
        } catch { /* best-effort rollback */ }
        throw new Error("The User ID was not added because the welcome message could not be delivered: " +
          str((error as Error)?.message || error, 180));
      }

      return json({ ok: true, added: true, telegram_user_id: telegramUserId, saved });
    }

    if (action === "remove-admin") {
      const telegramUserId = str(body?.telegram_user_id, 32);
      if (!/^[0-9]{4,20}$/.test(telegramUserId)) {
        return json({ error: "Select a valid Telegram User ID to remove." }, 400);
      }
      const removed = await rpc("zc_remove_telegram_admin", {
        p_telegram_user_id: telegramUserId,
      }, authorization, admin.apiKey);
      return json({ ok: true, removed: Boolean(removed?.removed), telegram_user_id: telegramUserId });
    }

    if (action === "disconnect") {
      const config = await rpc("zc_telegram_runtime_config", {}, "Bearer " + SERVICE_KEY, SERVICE_KEY);
      if (config?.configured && config.admin_user_id !== admin.userId) {
        return json({ error: "Only the administrator who connected this bot can delete it." }, 403);
      }

      // Delete the database row, every authorized Telegram User ID, saved sessions
      // and the encrypted Vault token in one database transaction. The SQL function
      // uses an explicit WHERE predicate when clearing sessions (required by the
      // project's database safety guard).
      await rpc("zc_delete_telegram_config", {}, authorization, admin.apiKey);

      // The saved config is already removed. Webhook cleanup is best-effort and
      // cannot leave the bot's token or IDs in the database if Telegram is offline.
      if (config?.configured && config?.bot_token) {
        try {
          await telegram(config.bot_token, "deleteWebhook", { drop_pending_updates: false });
        } catch (error) {
          console.warn("Telegram webhook cleanup after deletion reported an issue:", str((error as Error)?.message || error, 180));
        }
      }

      return json({ ok: true, deleted: true, message: "Telegram bot, saved API token and all authorized User IDs were deleted." });
    }

    return json({ error: "Unsupported Telegram configuration action." }, 400);
  } catch (error) {
    const message = str((error as Error)?.message || error, 400) || "Telegram settings could not be saved.";
    const status = /Administrator access|required|session is invalid|sign in/i.test(message) ? 403 : /No Telegram bot is configured/i.test(message) ? 409 : /Telegram verified|Telegram API|bot token/i.test(message) ? 422 : 400;
    console.error("telegram-admin-config failed:", message);
    return json({ error: message }, status);
  }
});