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
function esc(value: unknown): string {
  return str(value, 3500).replace(/[&<>"']/g, c => ({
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
const menuKeyboard = {
  keyboard: [
    [{ text: "📊 Dashboard" }, { text: "👥 New Users" }],
    [{ text: "💬 Support Inbox" }, { text: "👥 Group Chat" }],
    [{ text: "🏧 Withdrawals" }],
    [{ text: "💳 Load User Account" }],
    [{ text: "🔄 Refresh" }],
  ],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: "Choose an admin action or reply to a chat",
};
async function send(config: Record<string, any>, text: string, replyMarkup?: Record<string, unknown>) {
  return await telegram(config.bot_token, "sendMessage", {
    chat_id: config.admin_chat_id,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}
async function answerCallback(config: Record<string, any>, id: string, text = "") {
  try { await telegram(config.bot_token, "answerCallbackQuery", { callback_query_id: id, text: str(text, 180) }); }
  catch (error) { console.warn("Could not answer Telegram callback:", str((error as Error)?.message || error, 150)); }
}
async function setMode(chatId: string, mode: "idle" | "support" | "group", conversationId: string | null = null) {
  await rpc("zc_telegram_set_session", {
    p_chat_id: chatId,
    p_mode: mode,
    p_conversation_id: conversationId,
  });
}
async function getMode(chatId: string) {
  return await rpc("zc_telegram_get_session", { p_chat_id: chatId });
}
function fmtDate(value: unknown) {
  const date = new Date(String(value ?? ""));
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("en-US", { timeZone: "UTC" }) + " UTC";
}
function fmtMoney(value: unknown) {
  const n = Number(value ?? 0);
  return "$" + (Number.isFinite(n) ? n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "0.00");
}

async function telegramBalanceAction(
  telegramUserId: string,
  chatId: string,
  action: string,
  extra: Record<string, unknown> = {}
) {
  return await rpc("zc_telegram_balance_action", {
    p_telegram_user_id: telegramUserId,
    p_chat_id: chatId,
    p_action: action,
    ...extra,
  }) as Record<string, any>;
}
function parseBalanceAmount(input: string): number {
  const value = String(input || "").trim();
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) {
    throw new Error("Enter a normal number such as 100, +100 or -100. Commas and up to 2 decimal places are allowed.");
  }
  const amount = Number(value.replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount === 0 || !Number.isSafeInteger(Math.round(Math.abs(amount) * 100))) {
    throw new Error("Enter a non-zero amount with no more than 2 decimal places.");
  }
  return amount;
}
function balanceBucketLabel(bucket: string): string {
  return bucket === "deposit" ? "Deposit Balance" : "Available Funds (withdrawal balance)";
}
async function startTelegramBalanceFlow(
  config: Record<string, any>,
  telegramUserId: string,
  chatId: string,
  memberCode = ""
) {
  await setMode(chatId, "idle", null);
  if (memberCode) {
    const result = await telegramBalanceAction(telegramUserId, chatId, "lookup", {
      p_member_code: memberCode,
    });
    await sendTelegramBalanceAccount(config, result);
    return;
  }
  const result = await telegramBalanceAction(telegramUserId, chatId, "begin");
  await send(
    config,
    "💳 <b>LOAD USER ACCOUNT</b>\n\n" +
    "Send the member's unique Member ID.\n\n" +
    "Example: <code>ZC-12AB34CD56EF</code>\n\n" +
    "You can copy the ID from the user's ZentraChain profile menu or from New Users.\n\n" +
    "Send /cancel to stop.",
    menuKeyboard
  );
}
async function sendTelegramBalanceAccount(config: Record<string, any>, result: Record<string, any>) {
  const token = str(result.session_token, 80);
  if (!token) throw new Error("The account was found, but a secure adjustment session could not be created.");
  const text =
    "👤 <b>USER ACCOUNT FOUND</b>\n\n" +
    "<b>Name:</b> " + esc(result.full_name || "Member") + "\n" +
    "<b>Email:</b> " + esc(result.email || "Not available") + "\n" +
    "<b>Member ID:</b> <code>" + esc(result.member_code || "") + "</code>\n\n" +
    "<b>Deposit Balance:</b> " + esc(fmtMoney(result.deposit_balance)) + "\n" +
    "<b>Available Funds:</b> " + esc(fmtMoney(result.available_funds)) + "\n" +
    "<b>Bonus Balance:</b> " + esc(fmtMoney(result.bonus_balance)) + "\n\n" +
    "Choose which balance you want to adjust.";
  await send(config, text, {
    inline_keyboard: [
      [{ text: "💰 Deposit Balance", callback_data: "bal:bucket:deposit:" + token }],
      [{ text: "🏧 Available Funds (withdrawals)", callback_data: "bal:bucket:available:" + token }],
      [{ text: "✖ Cancel", callback_data: "bal:cancel:" + token }],
    ],
  });
}
async function sendTelegramBalanceAmountPrompt(config: Record<string, any>, result: Record<string, any>) {
  const token = str(result.session_token, 80);
  await send(
    config,
    "💳 <b>" + esc(balanceBucketLabel(str(result.bucket, 20))) + "</b>\n\n" +
    "<b>Member:</b> " + esc(result.full_name || "Member") + "\n" +
    "<b>Member ID:</b> <code>" + esc(result.member_code || "") + "</code>\n" +
    "<b>Current balance:</b> " + esc(fmtMoney(result.current_balance)) + "\n\n" +
    "Now send the amount:\n" +
    "• <code>100</code> or <code>+100</code> = add $100\n" +
    "• <code>-100</code> = subtract $100\n\n" +
    "You may use decimals, e.g. <code>+25.50</code> or <code>-10.25</code>.\n" +
    "Send /cancel to stop.",
    { inline_keyboard: [[{ text: "✖ Cancel", callback_data: "bal:cancel:" + token }]] }
  );
}
async function sendTelegramBalancePreview(config: Record<string, any>, result: Record<string, any>) {
  const token = str(result.session_token, 80);
  const amount = Number(result.amount);
  const addition = amount > 0;
  const direction = addition ? "ADD" : "SUBTRACT";
  const text =
    "⚠️ <b>CONFIRM BALANCE ADJUSTMENT</b>\n\n" +
    "<b>Member:</b> " + esc(result.full_name || "Member") + "\n" +
    "<b>Member ID:</b> <code>" + esc(result.member_code || "") + "</code>\n" +
    "<b>Balance:</b> " + esc(balanceBucketLabel(str(result.bucket, 20))) + "\n" +
    "<b>Action:</b> " + direction + "\n" +
    "<b>Amount:</b> " + (addition ? "+" : "−") + esc(fmtMoney(Math.abs(amount))) + "\n" +
    "<b>Balance before:</b> " + esc(fmtMoney(result.current_balance)) + "\n" +
    "<b>Balance after:</b> <b>" + esc(fmtMoney(result.new_balance)) + "</b>\n\n" +
    "<b>Deposit Balance after:</b> " + esc(fmtMoney(result.deposit_balance)) + "\n" +
    "<b>Available Funds after:</b> " + esc(fmtMoney(result.available_funds)) + "\n\n" +
    "No funds have changed yet. Confirm only if the member, balance type and amount are correct.";
  await send(config, text, {
    inline_keyboard: [
      [{ text: "✅ Confirm adjustment", callback_data: "bal:confirm:" + token }],
      [{ text: "✖ Cancel adjustment", callback_data: "bal:cancel:" + token }],
    ],
  });
}
async function finishTelegramBalanceAdjustment(
  config: Record<string, any>,
  telegramUserId: string,
  chatId: string,
  token: string
) {
  const result = await telegramBalanceAction(telegramUserId, chatId, "confirm", {
    p_session_token: token,
  });
  const amount = Number(result.amount);
  const operation = amount > 0 ? "added to" : "subtracted from";
  await setMode(chatId, "idle", null);
  await send(
    config,
    (result.already_applied ? "ℹ️ <b>This adjustment was already applied.</b>" : "✅ <b>BALANCE UPDATED SUCCESSFULLY</b>") +
    "\n\n<b>Member:</b> " + esc(result.full_name || "Member") +
    "\n<b>Member ID:</b> <code>" + esc(result.member_code || "") + "</code>" +
    "\n<b>Change:</b> " + esc(fmtMoney(Math.abs(amount))) + " " + operation + " " + esc(balanceBucketLabel(str(result.bucket, 20))) +
    "\n\n<b>Deposit Balance:</b> " + esc(fmtMoney(result.deposit_balance)) +
    "\n<b>Available Funds:</b> " + esc(fmtMoney(result.available_funds)) +
    "\n<b>Bonus Balance:</b> " + esc(fmtMoney(result.bonus_balance)) +
    "\n\nThe adjustment is recorded in the account ledger and administrator audit log.",
    menuKeyboard
  );
}
async function handleTelegramBalanceCallback(
  data: string,
  config: Record<string, any>,
  telegramUserId: string,
  chatId: string
) {
  const bucketMatch = data.match(/^bal:bucket:(deposit|available):([0-9a-f-]{36})$/i);
  if (bucketMatch) {
    const result = await telegramBalanceAction(telegramUserId, chatId, "bucket", {
      p_bucket: bucketMatch[1].toLowerCase(),
      p_session_token: bucketMatch[2],
    });
    await sendTelegramBalanceAmountPrompt(config, result);
    return;
  }
  const confirmMatch = data.match(/^bal:confirm:([0-9a-f-]{36})$/i);
  if (confirmMatch) {
    await finishTelegramBalanceAdjustment(config, telegramUserId, chatId, confirmMatch[1]);
    return;
  }
  const cancelMatch = data.match(/^bal:cancel:([0-9a-f-]{36})$/i);
  if (cancelMatch) {
    await telegramBalanceAction(telegramUserId, chatId, "cancel", {
      p_session_token: cancelMatch[1],
    });
    await setMode(chatId, "idle", null);
    await send(config, "✖ <b>Balance adjustment cancelled.</b>\nNo balance was changed.", menuKeyboard);
    return;
  }
  const lookupMatch = data.match(/^bal:lookup:(ZC-[0-9A-F]{12})$/i);
  if (lookupMatch) {
    await startTelegramBalanceFlow(config, telegramUserId, chatId, lookupMatch[1].toUpperCase());
    return;
  }
  await send(config, "⚠️ That balance action is not valid. Start again with /balance.", menuKeyboard);
}
async function sendMenu(config: Record<string, any>) {
  await send(config, "🤖 <b>ZentraChain Admin Bot</b>\nChoose an action below. When you open a customer chat or Group Chat, your next message will be sent as an administrator reply.", menuKeyboard);
}
async function dashboard(config: Record<string, any>) {
  const count = async (path: string) => {
    const response = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
      method: "HEAD",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: "Bearer " + SERVICE_KEY,
        Prefer: "count=exact",
        Range: "0-0",
      },
    });
    if (!response.ok) throw new Error("Could not read admin counts (" + response.status + ")");
    const contentRange = response.headers.get("content-range") ?? "";
    const match = contentRange.match(/\/(\d+)$/);
    return match ? Number(match[1]) : 0;
  };
  const results = await Promise.all([
    count("profiles?select=id"),
    count("deposit_requests?select=id&status=eq.pending"),
    count("withdrawal_requests?select=id&status=in.(pending,under_review,approved)"),
    count("support_conversations?select=id&status=eq.open"),
  ]);
  await send(config,
    "📊 <b>ZENTRACHAIN ADMIN OVERVIEW</b>\n\n" +
    "👥 Registered users: <b>" + results[0] + "</b>\n" +
    "💰 Pending deposits: <b>" + results[1] + "</b>\n" +
    "🏧 Pending withdrawals: <b>" + results[2] + "</b>\n" +
    "💬 Open support chats: <b>" + results[3] + "</b>",
    menuKeyboard
  );
}
async function newUsers(config: Record<string, any>, offset = 0) {
  const safeOffset = Math.max(0, Math.min(1000000, Math.trunc(offset)));
  const rows = await rest(
    "profiles?select=id,member_code,full_name,email,created_at&order=created_at.desc&limit=10&offset=" + safeOffset
  ) as Array<Record<string, any>>;
  if (!rows?.length) {
    await send(config, "👥 <b>NEW USERS</b>\n\nNo users were found on this page.", menuKeyboard);
    return;
  }
  const text = rows.map((user, i) =>
    "<b>" + (safeOffset + i + 1) + ". " + esc(user.full_name || "Member") + "</b>\n" +
    "✉ " + esc(user.email || "No email") + "\n" +
    "🆔 Member ID: <code>" + esc(user.member_code || "Not assigned") + "</code>\n" +
    "🕒 " + esc(fmtDate(user.created_at))
  ).join("\n\n");
  const nav: Array<Array<{ text: string; callback_data: string }>> = [];
  rows.forEach(user => {
    if (/^ZC-[0-9A-F]{12}$/i.test(String(user.member_code || ""))) {
      nav.push([{ text: "💳 Load " + String(user.full_name || user.email || "Member").slice(0, 28), callback_data: "bal:lookup:" + String(user.member_code).toUpperCase() }]);
    }
  });
  if (safeOffset > 0) nav.push([{ text: "← Previous", callback_data: "users:" + Math.max(0, safeOffset - 10) }]);
  if (rows.length === 10) nav.push([{ text: "Next →", callback_data: "users:" + (safeOffset + 10) }]);
  await send(config, "👥 <b>NEW USERS</b>\nShowing users " + (safeOffset + 1) + "–" + (safeOffset + rows.length) + "\n\n" + text,
    nav.length ? { inline_keyboard: nav } : menuKeyboard);
}
async function supportInbox(config: Record<string, any>, offset = 0) {
  const safeOffset = Math.max(0, Math.min(1000000, Math.trunc(offset)));
  const rows = await rest(
    "support_conversations?select=id,user_id,status,last_message_preview,last_message_at&order=last_message_at.desc&limit=8&offset=" + safeOffset
  ) as Array<Record<string, any>>;
  if (!rows?.length) {
    await send(config, "💬 <b>SUPPORT INBOX</b>\n\nNo customer conversations were found.", menuKeyboard);
    return;
  }
  const ids = rows.map(x => String(x.user_id)).filter(Boolean);
  const idFilter = "in.(" + ids.join(",") + ")";
  const userRows = await rest("profiles?select=id,full_name,email&id=" + encodeURIComponent(idFilter)) as Array<Record<string, any>>;
  const users = Object.fromEntries((userRows || []).map(x => [x.id, x]));
  const buttons = rows.map(conversation => {
    const user = users[conversation.user_id] || {};
    const label = String(user.full_name || user.email || "Customer").slice(0, 45);
    const newMessage = String(conversation.last_message_preview || "").slice(0, 70);
    return [{ text: "↩ " + label, callback_data: "reply:" + conversation.id }];
  });
  buttons.push([{ text: "Refresh inbox", callback_data: "inbox:" + safeOffset }]);
  await send(config, "💬 <b>SUPPORT INBOX</b>\nSelect a customer to open the reply mode.\n\n" +
    rows.map((conversation, i) => {
      const user = users[conversation.user_id] || {};
      return "<b>" + (safeOffset + i + 1) + ". " + esc(user.full_name || user.email || "Customer") + "</b>\n" +
        esc(conversation.last_message_preview || "No message preview") + "\n" +
        "Status: " + esc(conversation.status || "open") + " · " + esc(fmtDate(conversation.last_message_at));
    }).join("\n\n"),
    { inline_keyboard: buttons });
}
async function groupChat(config: Record<string, any>) {
  const rows = await rest("community_messages?select=id,sender_id,author_name,body,created_at,deleted_at&deleted_at=is.null&order=created_at.desc&limit=8") as Array<Record<string, any>>;
  const body = (rows || []).reverse().map(row =>
    "<b>" + esc(row.author_name || "Member") + "</b> · " + esc(fmtDate(row.created_at)) + "\n" +
    esc(row.body || "[Photo or attachment]")
  ).join("\n\n");
  await send(config, "👥 <b>GROUP CHAT</b>\n\n" + (body || "No group messages yet.") +
    "\n\nUse the button below to reply to the website group chat.",
    { inline_keyboard: [[{ text: "↩ Reply to Group Chat", callback_data: "group_reply" }]] });
}
async function withdrawalQueue(config: Record<string, any>, offset = 0) {
  const pageSize = 5;
  const safeOffset = Math.max(0, Math.min(1000000, Math.trunc(offset)));
  const rows = await rest(
    "withdrawal_requests?select=id,user_id,amount,asset,network,destination_address,status,created_at,crypto_amount,payout_reference" +
    "&status=in.(pending,under_review,approved)&order=created_at.asc&limit=" + pageSize + "&offset=" + safeOffset
  ) as Array<Record<string, any>>;

  if (!rows?.length) {
    await send(config, "🏧 <b>WITHDRAWAL REVIEW</b>\n\nThere are no pending or approved withdrawal requests waiting for action.", menuKeyboard);
    return;
  }

  const userIds = Array.from(new Set(rows.map(row => String(row.user_id || "")).filter(Boolean)));
  const userFilter = "in.(" + userIds.join(",") + ")";
  const userRows = userIds.length
    ? (await rest("profiles?select=id,full_name,email&id=" + encodeURIComponent(userFilter))) as Array<Record<string, any>>
    : [];
  const users = Object.fromEntries((userRows || []).map(user => [String(user.id), user]));

  const details = rows.map((row, index) => {
    const user = users[String(row.user_id)] || {};
    const asset = String(row.asset || "USDT").toUpperCase();
    const cryptoAmount = Number(row.crypto_amount);
    const quote = Number.isFinite(cryptoAmount) && cryptoAmount > 0
      ? "\nPayout quote: <b>" + esc(cryptoAmount.toLocaleString("en-US", { maximumFractionDigits: 8 })) + " " + esc(asset) + "</b>"
      : "";
    const reference = row.payout_reference
      ? "\nPayout reference: <code>" + esc(row.payout_reference) + "</code>"
      : "";
    return (
      "<b>" + (safeOffset + index + 1) + ". " + esc(user.full_name || user.email || ("Member " + String(row.user_id || "").slice(0, 8))) + "</b>\n" +
      "Request: <code>" + esc(row.id) + "</code>\n" +
      "Amount: <b>" + esc(fmtMoney(row.amount)) + " USD</b>" + quote + "\n" +
      "Network: <b>" + esc(row.network || "—") + "</b> · Asset: <b>" + esc(asset) + "</b>\n" +
      "Destination: <code>" + esc(row.destination_address || "—") + "</code>\n" +
      "Status: <b>" + esc(String(row.status || "pending").replace(/_/g, " ")) + "</b>\n" +
      "Requested: " + esc(fmtDate(row.created_at)) + reference
    );
  });

  const buttons: Array<Array<{ text: string; callback_data: string }>> = [];
  rows.forEach(row => {
    const id = String(row.id || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return;
    buttons.push([
      { text: "✅ Approve", callback_data: "wd:approve:" + id },
      { text: "❌ Decline", callback_data: "wd:decline:" + id },
      { text: "🚫 Ignore", callback_data: "wd:ignore:" + id },
    ]);
  });
  if (safeOffset > 0) {
    buttons.push([{ text: "← Previous", callback_data: "withdrawals:" + Math.max(0, safeOffset - pageSize) }]);
  }
  if (rows.length === pageSize) {
    buttons.push([{ text: "Next →", callback_data: "withdrawals:" + (safeOffset + pageSize) }]);
  }

  await send(
    config,
    "🏧 <b>WITHDRAWAL REVIEW</b>\n" +
    "Showing requests " + (safeOffset + 1) + "–" + (safeOffset + rows.length) + ".\n\n" +
    details.join("\n\n──────────────\n\n") +
    "\n\n<b>Actions</b>\n" +
    "✅ Approve creates a payout reference and changes the status to Approved. It does not send crypto or mark the request Paid.\n" +
    "❌ Decline releases the reserved amount to the customer's Available Funds.\n" +
    "🚫 Ignore voids the request and does not return the reserved amount.",
    { inline_keyboard: buttons }
  );
}

async function reviewTelegramWithdrawal(
  config: Record<string, any>,
  telegramUserId: string,
  requestId: string,
  action: "approve" | "decline" | "ignore"
) {
  const result = await rpc("zc_telegram_review_withdrawal", {
    p_telegram_user_id: telegramUserId,
    p_request_id: requestId,
    p_action: action,
  }) as Record<string, any>;

  if (!result || result.ok !== true) throw new Error("The withdrawal action was not confirmed by the database.");

  if (action === "approve") {
    const reference = str(result.payout_reference, 120);
    if (!reference) throw new Error("The request was approved, but no payout reference was returned. Refresh the queue and check its status.");
    await send(
      config,
      "✅ <b>Withdrawal approved</b>\nPayout reference: <code>" + esc(reference) + "</code>\nStatus: <b>Approved</b>. No cryptocurrency has been sent and the request is not marked Paid.",
      menuKeyboard
    );
  } else if (action === "decline") {
    await send(
      config,
      "❌ <b>Withdrawal declined</b>\nThe request status is now Declined. The reserved amount has been released back to the customer's Available Funds.",
      menuKeyboard
    );
  } else {
    await send(
      config,
      "🚫 <b>Withdrawal ignored</b>\nThe request is now voided. The reserved amount has not been returned to the customer's Available Funds.",
      menuKeyboard
    );
  }
}

async function processDirectReply(config: Record<string, any>, conversationId: string, adminId: string, text: string) {
  const conversations = await rest("support_conversations?select=id,user_id&id=eq." + encodeURIComponent(conversationId) + "&limit=1") as Array<Record<string, any>>;
  if (!conversations?.[0]) throw new Error("That support conversation no longer exists.");
  const now = new Date().toISOString();
  await rest("support_messages", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ conversation_id: conversationId, sender_id: adminId, body: text }),
  });
  const updateResponse = await fetch(SUPABASE_URL + "/rest/v1/support_conversations?id=eq." + encodeURIComponent(conversationId), {
    method: "PATCH",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify({
      status: "open",
      last_message_preview: text.slice(0, 160),
      last_message_at: now,
      last_message_sender_id: adminId,
      admin_last_read_at: now,
      updated_at: now,
    }),
  });
  if (!updateResponse.ok) throw new Error("The reply was saved but the support thread could not be refreshed.");
}
async function processGroupReply(config: Record<string, any>, adminId: string, adminName: string, text: string) {
  await rest("community_messages", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      sender_id: adminId,
      author_name: adminName,
      body: text,
      language_code: "en",
    }),
  });
}
async function adminProfile(adminId: string) {
  const rows = await rest("profiles?select=full_name,email&id=eq." + encodeURIComponent(adminId) + "&limit=1") as Array<Record<string, any>>;
  return rows?.[0] ?? {};
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ ok: true });
  if (!SUPABASE_URL || !SERVICE_KEY) return json({ error: "Server configuration is missing" }, 503);
  let errorConfig: Record<string, any> | null = null;
  let errorChatId = "";
  try {
    const config = await rpc("zc_telegram_runtime_config", {});
    errorConfig = config;
    const suppliedSecret = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
    if (!config?.configured || !config?.enabled || !config?.bot_token ||
        !sameSecret(suppliedSecret, str(config.webhook_secret, 128))) {
      return json({ ok: true });
    }

    const update = await req.json().catch(() => ({}));
    const message = update?.message;
    const callback = update?.callback_query;
    const sourceChat = callback?.message?.chat ?? message?.chat;
    const sender = callback?.from ?? message?.from;
    const chatId = str(sourceChat?.id, 40);
    const senderId = str(sender?.id, 40);
    errorChatId = chatId;
    const allowedAdmins = Array.isArray(config.admin_users) && config.admin_users.length
      ? config.admin_users
      : [{ telegram_user_id: config.admin_telegram_user_id, chat_id: config.admin_chat_id }];
    const authorizedChat = allowedAdmins.some((item: Record<string, unknown>) =>
      String(item?.telegram_user_id ?? "") === senderId &&
      String(item?.chat_id ?? "") === chatId
    );
    if (!chatId || !senderId || chatId !== senderId || !authorizedChat) {
      return json({ ok: true });
    }

    // All replies and keyboard responses in this update must go back to the
    // manager who sent it, not always to the original/primary manager.
    config.admin_chat_id = chatId;
    config.admin_telegram_user_id = senderId;

    const admin = await adminProfile(str(config.admin_user_id, 80));
    const adminName = str(admin.full_name, 100) || "ZentraChain Admin";

    if (callback?.id) {
      const data = str(callback.data, 64);
      await answerCallback(config, str(callback.id, 100));
      if (data.startsWith("bal:")) {
        await handleTelegramBalanceCallback(data, config, senderId, chatId);
      } else if (data.startsWith("reply:")) {
        const conversationId = data.slice(6);
        if (!/^[0-9a-f-]{36}$/i.test(conversationId)) return json({ ok: true });
        await setMode(chatId, "support", conversationId);
        await send(config, "↩ <b>Reply mode enabled</b>\nYour next text message will be sent to that customer in the website's direct support chat.\n\nSend /cancel to leave reply mode.", menuKeyboard);
      } else if (data === "group_reply") {
        await setMode(chatId, "group", null);
        await send(config, "↩ <b>Group reply mode enabled</b>\nYour next text message will be published in the website Group Chat as an administrator.\n\nSend /cancel to leave reply mode.", menuKeyboard);
      } else if (data === "withdrawals") {
        await setMode(chatId, "idle", null);
        await withdrawalQueue(config, 0);
      } else if (data.startsWith("withdrawals:")) {
        await setMode(chatId, "idle", null);
        await withdrawalQueue(config, Number(data.slice(12)) || 0);
      } else if (data.startsWith("wd:")) {
        const match = data.match(/^wd:(approve|decline|ignore):([0-9a-f-]{36})$/i);
        if (!match) {
          await send(config, "⚠️ Invalid withdrawal action. Open the withdrawal queue and try again.", menuKeyboard);
        } else {
          await setMode(chatId, "idle", null);
          await reviewTelegramWithdrawal(config, senderId, match[2], match[1].toLowerCase() as "approve" | "decline" | "ignore");
          await withdrawalQueue(config, 0);
        }
      } else if (data.startsWith("users:")) {
        await newUsers(config, Number(data.slice(6)) || 0);
      } else if (data.startsWith("inbox:")) {
        await supportInbox(config, Number(data.slice(6)) || 0);
      } else if (data === "dashboard") {
        await dashboard(config);
      } else if (data === "menu") {
        await setMode(chatId, "idle", null);
        await sendMenu(config);
      }
      return json({ ok: true });
    }

    if (!message?.text) return json({ ok: true });
    const text = str(message.text, 3000);
    const lower = text.toLowerCase();

    if (lower === "/start" || lower.startsWith("/start@") || lower === "/menu" || lower === "menu") {
      await setMode(chatId, "idle", null);
      await sendMenu(config);
      return json({ ok: true });
    }
    if (lower === "/cancel" || lower === "cancel") {
      const balanceSession = await telegramBalanceAction(senderId, chatId, "status");
      if (balanceSession?.state && balanceSession.state !== "idle") {
        await telegramBalanceAction(senderId, chatId, "cancel", {
          p_session_token: balanceSession.session_token,
        });
      }
      await setMode(chatId, "idle", null);
      await send(config, "Reply or balance adjustment mode cancelled. No pending balance change was applied.", menuKeyboard);
      return json({ ok: true });
    }

    const balanceCommand = text.match(/^\/balance(?:@\w+)?(?:\s+(ZC-[0-9A-F]{12}))?$/i);
    if (balanceCommand || text === "💳 Load User Account") {
      const memberCode = balanceCommand?.[1] ? balanceCommand[1].toUpperCase() : "";
      await startTelegramBalanceFlow(config, senderId, chatId, memberCode);
      return json({ ok: true });
    }
    if (text === "📊 Dashboard" || lower === "/dashboard") {
      await setMode(chatId, "idle", null); await dashboard(config); return json({ ok: true });
    }
    if (text === "👥 New Users" || lower === "/newusers" || lower === "/users") {
      await setMode(chatId, "idle", null); await newUsers(config, 0); return json({ ok: true });
    }
    if (text === "💬 Support Inbox" || lower === "/inbox") {
      await setMode(chatId, "idle", null); await supportInbox(config, 0); return json({ ok: true });
    }
    if (text === "🏧 Withdrawals" || lower === "/withdrawals" || lower === "/withdraw") {
      await setMode(chatId, "idle", null); await withdrawalQueue(config, 0); return json({ ok: true });
    }
    if (text === "👥 Group Chat" || lower === "/group") {
      await setMode(chatId, "idle", null); await groupChat(config); return json({ ok: true });
    }
    if (text === "🔄 Refresh") {
      await setMode(chatId, "idle", null); await dashboard(config); return json({ ok: true });
    }

    const session = await getMode(chatId);
    if (session?.mode === "support" && session?.conversation_id) {
      await processDirectReply(config, str(session.conversation_id, 80), str(config.admin_user_id, 80), text);
      await setMode(chatId, "idle", null);
      await send(config, "✅ Reply sent to the customer.", menuKeyboard);
      return json({ ok: true });
    }
    if (session?.mode === "group") {
      await processGroupReply(config, str(config.admin_user_id, 80), adminName, text);
      await setMode(chatId, "idle", null);
      await send(config, "✅ Your message was published in the website Group Chat.", menuKeyboard);
      return json({ ok: true });
    }

    const balanceSession = await telegramBalanceAction(senderId, chatId, "status");
    if (balanceSession?.state === "awaiting_member_code") {
      const code = text.trim().toUpperCase();
      if (!/^ZC-[0-9A-F]{12}$/.test(code)) {
        await send(config, "⚠️ Enter the exact Member ID, for example <code>ZC-12AB34CD56EF</code>. Send /cancel to stop.");
        return json({ ok: true });
      }
      const account = await telegramBalanceAction(senderId, chatId, "lookup", { p_member_code: code });
      await sendTelegramBalanceAccount(config, account);
      return json({ ok: true });
    }
    if (balanceSession?.state === "awaiting_amount") {
      let amount: number;
      try {
        amount = parseBalanceAmount(text);
      } catch (error) {
        await send(config, "⚠️ " + esc((error as Error)?.message || "Enter a valid amount.") + "\n\nExamples: <code>100</code>, <code>+100</code>, <code>-100</code>.");
        return json({ ok: true });
      }
      try {
        const preview = await telegramBalanceAction(senderId, chatId, "prepare", {
          p_amount: amount,
          p_session_token: balanceSession.session_token,
        });
        await sendTelegramBalancePreview(config, preview);
      } catch (error) {
        await send(config, "⚠️ " + esc((error as Error)?.message || "That amount could not be prepared.") + "\n\nYour selected account and balance type are still active. Enter another amount or send /cancel.");
      }
      return json({ ok: true });
    }
    if (balanceSession?.state === "awaiting_confirmation") {
      await send(config, "⚠️ This adjustment is waiting for confirmation. Use the Confirm or Cancel button on the preview before starting another adjustment.");
      return json({ ok: true });
    }
    if (balanceSession?.state === "completed") {
      await send(config, "This balance adjustment is complete. Start another with /balance or choose Load User Account.", menuKeyboard);
      return json({ ok: true });
    }

    await send(config, "Choose an option from the admin keyboard, or use /balance to load a user account.", menuKeyboard);
    return json({ ok: true });
  } catch (error) {
    const message = str((error as Error)?.message || error, 320);
    console.error("telegram-bot-webhook error:", message);
    // Make unexpected admin-action errors visible instead of silently leaving the
    // Telegram keyboard appearing unresponsive. Ignore a secondary delivery error.
    if (errorConfig?.bot_token && errorChatId === str(errorConfig.admin_chat_id, 40)) {
      try {
        await send(errorConfig, "⚠️ <b>That bot action could not be completed.</b>\\n" + esc(message), menuKeyboard);
      } catch (sendError) {
        console.warn("Could not send Telegram admin error notice:", str((sendError as Error)?.message || sendError, 180));
      }
    }
    // Always acknowledge valid Telegram webhook requests to prevent repeated delivery loops.
    return json({ ok: true });
  }
});
