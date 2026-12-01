// ZentraChain backend switch.
// Local development stays isolated in the sandbox. Any deployed hostname
// (including the Vercel production domain) uses the production Supabase project.
// Never place service-role keys, wallet seeds, or other private secrets here.
(function () {
  var host = (window.location && window.location.hostname || '').toLowerCase();
  var isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  window.ZC_CONFIG = {
    MODE: isLocal ? 'sandbox' : 'cloud',
    sandbox: {
      SUPABASE_URL: 'https://mdpdcpxvohbcdlhirtdp.supabase.co',
      SUPABASE_KEY: 'sb_publishable_hySEI1W9BQV0AKny0THJsg_mOp8YsDF'
    },
    cloud: {
      SUPABASE_URL: 'https://ltowdrhwebaitbrrupks.supabase.co',
      SUPABASE_KEY: 'sb_publishable_mLgEtnFl6FnOzbykh6tWPw_14T_c8nS'
    }
  };
  var active = window.ZC_CONFIG[window.ZC_CONFIG.MODE];
  window.ZC_ENV = {
    SUPABASE_URL: active.SUPABASE_URL,
    SUPABASE_KEY: active.SUPABASE_KEY
  };
})();

// Telegram admin: expose only the Bot Token and the authorized Telegram User ID.
// The private chat destination is derived from that same user ID.
(function () {
  'use strict';
  if (window.__zcTelegramSingleUserIdV1) return;
  window.__zcTelegramSingleUserIdV1 = true;

  function patchTelegramSettings() {
    var userId = document.getElementById('zc-telegram-admin-id');
    var card = userId && userId.closest('.zc-admin-settings-card');
    if (!userId || !card || card.dataset.zcSingleUserIdPatched === '1') return;

    var detect = document.getElementById('zc-telegram-detect');
    if (detect && detect.parentElement) detect.parentElement.remove();

    var choice = document.getElementById('zc-telegram-chat-choice');
    if (choice && choice.closest('.field')) choice.closest('.field').remove();

    var oldChat = document.getElementById('zc-telegram-chat-id');
    if (oldChat && oldChat.closest('.field')) oldChat.closest('.field').remove();

    var fields = userId.closest('.zc-admin-settings-fields');
    if (fields) {
      fields.style.display = 'grid';
      fields.style.gridTemplateColumns = 'minmax(0, 1fr)';
    }

    var field = userId.closest('.field');
    if (field) {
      var label = field.querySelector('label');
      if (label) label.textContent = 'Your Telegram User ID';
      userId.placeholder = 'Enter your numeric Telegram User ID';
      userId.setAttribute('spellcheck', 'false');
      if (!field.querySelector('[data-zc-single-id-help]')) {
        var help = document.createElement('small');
        help.className = 'muted';
        help.dataset.zcSingleIdHelp = '1';
        help.textContent = 'Only this Telegram account can control the admin bot and receive private alerts.';
        field.appendChild(help);
      }
    }

    // Preserve compatibility with the existing save handler: it still expects
    // admin_chat_id, but this hidden value is always copied from the one visible ID.
    var hiddenChat = document.createElement('input');
    hiddenChat.type = 'hidden';
    hiddenChat.id = 'zc-telegram-chat-id';
    card.appendChild(hiddenChat);

    var syncId = function () {
      hiddenChat.value = String(userId.value || '').trim();
    };
    userId.addEventListener('input', syncId);
    userId.addEventListener('change', syncId);
    syncId();

    var save = document.getElementById('zc-telegram-save');
    if (save && !save.dataset.zcSingleIdSyncBound) {
      save.addEventListener('click', syncId, true);
      save.dataset.zcSingleIdSyncBound = '1';
    }

    var intro = card.querySelector('p.muted');
    if (intro) {
      intro.textContent = 'Create a bot with BotFather, then enter your bot token once and your numeric Telegram User ID. Your token stays encrypted and hidden after saving. Only this private Telegram account can control the admin bot and receive alerts.';
    }

    var details = document.getElementById('zc-telegram-connection-details');
    if (details && !details.dataset.zcSingleIdLabelObserver) {
      var renameDetails = function () {
        var next = details.textContent.replace(/Chat ID:/g, 'Telegram User ID:');
        if (next !== details.textContent) details.textContent = next;
      };
      new MutationObserver(renameDetails).observe(details, {
        childList: true, characterData: true, subtree: true
      });
      details.dataset.zcSingleIdLabelObserver = '1';
      renameDetails();
    }

    card.dataset.zcSingleUserIdPatched = '1';
  }

  function start() {
    var root = document.getElementById('app-content') || document.body;
    if (!root) return;
    new MutationObserver(patchTelegramSettings).observe(root, {
      childList: true, subtree: true
    });
    patchTelegramSettings();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();


// Show the live referral reward settings everywhere the signed-in referral card appears.
// Values are read from site_settings so the text stays in sync with Admin > Referrals.
(function () {
  'use strict';
  if (window.__zcReferralRewardCopyV1) return;
  if (!window.ZC_CONFIG || window.ZC_CONFIG.MODE !== 'cloud') return;
  window.__zcReferralRewardCopyV1 = true;

  var rewardPromise = null;

  function formatUsd(value) {
    return '$' + Number(value).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  }

  function formatPercent(value) {
    return Number(value).toLocaleString('en-US', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2
    }) + '%';
  }

  function readReferralRewards() {
    if (rewardPromise) return rewardPromise;
    rewardPromise = (async function () {
      var client = null;
      try {
        if (typeof db !== 'undefined' && db && typeof db.from === 'function') {
          client = db;
        }
      } catch (_) {}
      if (!client) throw new Error('Account database is not ready.');

      var result = await client
        .from('site_settings')
        .select('setting_key,numeric_value')
        .in('setting_key', ['referral_signup_bonus_usd', 'referral_reward_percent']);
      if (result.error) throw result.error;

      var values = {};
      (result.data || []).forEach(function (row) {
        values[row.setting_key] = Number(row.numeric_value);
      });

      if (!Object.prototype.hasOwnProperty.call(values, 'referral_signup_bonus_usd') ||
          !Object.prototype.hasOwnProperty.call(values, 'referral_reward_percent') ||
          !Number.isFinite(values.referral_signup_bonus_usd) ||
          !Number.isFinite(values.referral_reward_percent)) {
        throw new Error('Referral reward settings are incomplete.');
      }
      return values;
    })().catch(function (error) {
      rewardPromise = null;
      throw error;
    });
    return rewardPromise;
  }

  function applyReferralRewardCopy() {
    var cards = document.querySelectorAll('#zc-referral-card');
    Array.prototype.forEach.call(cards, function (card) {
      var intro = card.querySelector('.app-hero-row p.muted');
      if (!intro || intro.getAttribute('data-zc-referral-reward-copy')) return;

      intro.setAttribute('data-zc-referral-reward-copy', 'loading');
      intro.textContent = 'Loading current referral rewards…';

      readReferralRewards().then(function (values) {
        if (!document.body.contains(intro)) return;
        intro.textContent =
          'Share your link. Earn ' + formatUsd(values.referral_signup_bonus_usd) +
          ' when an invited member signs up through it, plus ' +
          formatPercent(values.referral_reward_percent) +
          ' of each deposit they make once it is credited. Both rewards go straight to your Bonus Balance.';
        intro.setAttribute('data-zc-referral-reward-copy', 'ready');
      }).catch(function () {
        if (!document.body.contains(intro)) return;
        intro.textContent = 'Referral reward rates could not be loaded. Refresh this page to try again.';
        intro.setAttribute('data-zc-referral-reward-copy', 'error');
      });
    });
  }

  function start() {
    if (!document.body) return;
    var observer = new MutationObserver(applyReferralRewardCopy);
    observer.observe(document.body, { childList: true, subtree: true });
    applyReferralRewardCopy();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
