(function () {
  'use strict';
  if (window.__zcWalletVerificationV1) return;
  window.__zcWalletVerificationV1 = true;

  function zcWvEsc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]);
    });
  }
  function zcWvMoney(value) {
    var number = Number(value || 0);
    return '$' + (Number.isFinite(number) ? number : 0).toLocaleString('en-US', {
      minimumFractionDigits: 2, maximumFractionDigits: 2
    });
  }
  function zcWvUserId() {
    try { return typeof currentUser !== 'undefined' && currentUser ? currentUser.id : null; }
    catch (_) { return null; }
  }
  function zcWvAdmin() {
    try { return typeof admin === 'function' && admin(); }
    catch (_) { return false; }
  }
  function zcWvSameAddress(left, right, network) {
    if (!left || !right) return false;
    if (['ERC20','BEP20','ETHEREUM'].indexOf(String(network || '').toUpperCase()) >= 0) {
      return String(left).toLowerCase() === String(right).toLowerCase();
    }
    return String(left) === String(right);
  }
  function zcWvSupported(asset, network) {
    asset = String(asset || '').toUpperCase();
    network = String(network || '').toUpperCase();
    return (asset === 'USDT' && ['TRC20','ERC20','BEP20'].indexOf(network) >= 0) ||
      (asset === 'ETH' && network === 'ETHEREUM') ||
      (asset === 'TRX' && network === 'TRON');
  }

  var oldStatusLabel = window.zcWithdrawalStatusLabel;
  if (typeof oldStatusLabel === 'function') {
    window.zcWithdrawalStatusLabel = function (status, customerView) {
      if (String(status || '').toLowerCase() === 'awaiting_wallet_verification') {
        return customerView ? 'Wallet verification pending' : 'Awaiting wallet verification';
      }
      return oldStatusLabel.apply(this, arguments);
    };
  }
  var oldStatusClass = window.zcWithdrawalStatusClass;
  if (typeof oldStatusClass === 'function') {
    window.zcWithdrawalStatusClass = function (status) {
      if (String(status || '').toLowerCase() === 'awaiting_wallet_verification') return 'warn';
      return oldStatusClass.apply(this, arguments);
    };
  }
  window.reserved = function () {
    try {
      return (withdrawals || []).filter(function (row) {
        return ['pending','under_review','approved','awaiting_wallet_verification'].indexOf(row.status) >= 0;
      }).reduce(function (sum, row) { return sum + Number(row.amount || 0); }, 0);
    } catch (_) { return 0; }
  };

  function zcWvModalContent(row) {
    var status = String(row.status || 'awaiting_deposit');
    var stateTitle = 'Wallet verification required';
    var stateMessage = 'Send one qualifying transfer from the exact withdrawal wallet shown below to the verification payment address shown below. The transfer is held for administrator review and is never credited to your Deposit Balance.';
    if (status === 'pending_admin') {
      stateTitle = 'Transfer received — awaiting admin review';
      stateMessage = row.verification_payment_matches
        ? 'The blockchain monitor detected the transfer and confirmed that its amount and sending wallet match your verification request. The funds are held for administrator review and have not been added to your Deposit Balance.'
        : 'A transfer was detected and held for administrator review, but its amount or sending wallet does not match the verification requirements. It has not been added to your Deposit Balance. Contact support or wait for the administrator’s review.';
      if (row.withdrawal_request_id) stateMessage += ' Your linked withdrawal remains reserved until the review is completed.';
      else stateMessage += ' You started this from Settings, so no withdrawal has been submitted.';
    } else if (status === 'approved') {
      stateTitle = 'Wallet verified';
      stateMessage = row.withdrawal_request_id
        ? 'Your wallet has been approved. The linked withdrawal is now in the normal administrator withdrawal queue for payout approval. The verification transfer was not credited to your Deposit Balance.'
        : 'Your payout wallet has been approved and saved to your account. You can use it for future withdrawals whenever wallet verification is required. The verification transfer was not credited to your Deposit Balance.';
    } else if (status === 'declined' || status === 'cancelled') {
      stateTitle = 'Verification not completed';
      stateMessage = 'This wallet verification request was declined or cancelled. Contact support before creating another withdrawal request.';
    }
    var canCopy = !!row.deposit_address && status === 'awaiting_deposit';
    return '<div class="card panel" style="width:100%;max-width:540px;max-height:92vh;overflow:auto;margin:16px auto;padding:20px">' +
      '<div class="eyebrow">ZENTRACHAIN · WALLET SECURITY</div>' +
      '<h2 style="margin:7px 0 8px;font-size:21px">' + zcWvEsc(stateTitle) + '</h2>' +
      '<p style="font-size:13px;line-height:1.65;color:var(--muted);margin:0 0 15px">' + zcWvEsc(stateMessage) + '</p>' +
      '<div class="notice warn" style="margin:0 0 12px">Qualifying amount: <b>' + zcWvMoney(row.required_amount_usd) + ' USD minimum</b>. Use the same asset and network shown here, and send from the exact withdrawal wallet address.</div>' +
      '<div class="field"><label>Withdrawal wallet to verify</label><div style="padding:12px;border:1px solid var(--line);border-radius:10px;overflow-wrap:anywhere;font-family:monospace;font-size:12px">' + zcWvEsc(row.withdrawal_address) + '</div></div>' +
      '<div class="field"><label>Verification payment destination · ' + zcWvEsc(row.asset_code) + ' / ' + zcWvEsc(row.network_code) + '</label><div id="zc-wv-deposit-address" style="padding:13px;border:1px solid var(--line);border-radius:10px;overflow-wrap:anywhere;font-family:monospace;font-size:13px;line-height:1.6">' + zcWvEsc(row.deposit_address) + '</div></div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:12px 0">' +
        (canCopy ? '<button class="btn primary" type="button" id="zc-wv-copy">Copy deposit address</button>' : '') +
        '<button class="btn" type="button" id="zc-wv-refresh">Refresh verification status</button>' +
        '<button class="btn" type="button" id="zc-wv-close">Close</button>' +
      '</div>' +
      (row.received_amount_usd != null ? '<p class="muted" style="font-size:12px">Qualifying deposit detected: <b>' + zcWvMoney(row.received_amount_usd) + '</b>' + (row.deposit_tx_hash ? ' · Transaction: <span style="overflow-wrap:anywhere">' + zcWvEsc(row.deposit_tx_hash) + '</span>' : '') + '</p>' : '') +
      '<p class="muted" style="font-size:11px;line-height:1.55;margin-bottom:0">Only use the exact network displayed. A transfer from a different wallet or on another network will not verify this payout wallet. Never share your recovery phrase or private key.</p>' +
    '</div>';
  }

  window.zcShowWalletVerificationModal = function (row) {
    if (!row) return;
    var overlay = document.getElementById('zc-wallet-verification-modal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'zc-wallet-verification-modal';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(2,8,16,.82);backdrop-filter:blur(5px);display:grid;place-items:center;padding:12px;overflow:auto';
      document.body.appendChild(overlay);
    }
    overlay.innerHTML = zcWvModalContent(row);
    var copy = overlay.querySelector('#zc-wv-copy');
    if (copy) {
      var originalCopyLabel = copy.textContent || 'Copy deposit address';
      var copyResetTimer = null;
      function showCopyButtonState(label) {
        copy.textContent = label;
        copy.setAttribute('aria-label', label === 'Copied' ? 'Deposit address copied' : label);
        copy.setAttribute('title', label === 'Copied' ? 'Deposit address copied' : label);
        if (copyResetTimer) clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(function () {
          if (!document.body.contains(copy)) return;
          copy.textContent = originalCopyLabel;
          copy.setAttribute('aria-label', originalCopyLabel);
          copy.removeAttribute('title');
        }, 2000);
      }
      function fallbackCopyAddress(value) {
        var field = document.createElement('textarea');
        field.value = value;
        field.setAttribute('readonly', '');
        field.style.position = 'fixed';
        field.style.opacity = '0';
        field.style.pointerEvents = 'none';
        document.body.appendChild(field);
        field.focus();
        field.select();
        field.setSelectionRange(0, field.value.length);
        var copied = false;
        try { copied = document.execCommand('copy'); } catch (_) {}
        field.remove();
        return copied;
      }
      copy.addEventListener('click', function () {
        var value = String(row.deposit_address || '');
        if (!value) {
          showCopyButtonState('Copy failed');
          return;
        }
        function copied() { showCopyButtonState('Copied'); }
        function failed() { showCopyButtonState('Copy failed'); }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(value).then(copied).catch(function () {
            if (fallbackCopyAddress(value)) copied();
            else failed();
          });
        } else if (fallbackCopyAddress(value)) {
          copied();
        } else {
          failed();
        }
      });
    }
    var refresh = overlay.querySelector('#zc-wv-refresh');
    if (refresh) refresh.addEventListener('click', function () {
      refresh.disabled = true;
      refresh.textContent = 'Checking…';
      db.from('wallet_verification_requests').select('*').eq('id', row.id).maybeSingle().then(function (result) {
        if (result.error) throw result.error;
        if (!result.data) throw new Error('Verification request could not be found.');
        window.zcShowWalletVerificationModal(result.data);
      }).catch(function (error) {
        if (typeof toast === 'function') toast(error.message || 'Could not refresh verification status.', true);
        refresh.disabled = false;
        refresh.textContent = 'Refresh verification status';
      });
    });
    var close = overlay.querySelector('#zc-wv-close');
    if (close) close.addEventListener('click', function () { overlay.remove(); });
  };

  function zcWvValidPayoutAddress(network, address) {
    network = String(network || '').toUpperCase();
    address = String(address || '').trim();
    if (['ERC20','BEP20','ETHEREUM'].indexOf(network) >= 0) return /^0x[a-fA-F0-9]{40}$/.test(address);
    if (['TRC20','TRON'].indexOf(network) >= 0) return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address);
    return false;
  }

  window.zcRenderWalletVerificationSettings = async function () {
    var host = document.getElementById('zc-settings-wallet-verification-content');
    if (!host) return;
    var settingsCard = host.closest('#zc-settings-wallet-verification');
    if (settingsCard) settingsCard.style.display = 'none';
    var userId = zcWvUserId();
    if (!userId) {
      host.innerHTML = '<div class="notice warn">Please sign in again to manage wallet verification.</div>';
      return;
    }

    host.innerHTML = '<p class="muted">Loading wallet verification…</p>';
    try {
      var results = await Promise.all([
        db.from('profiles')
          .select('wallet_verification_required,wallet_verified_address,wallet_verified_network,wallet_verified_at,wallet_verification_min_usd')
          .eq('id', userId).maybeSingle(),
        db.from('site_settings')
          .select('setting_key,numeric_value')
          .in('setting_key', ['wallet_verification_min_usd','minimum_deposit_usd']),
        db.from('crypto_asset_networks')
          .select('id,asset_code,network_code,asset_name,network_name,is_enabled')
          .eq('is_enabled', true)
          .in('id', ['usdt-trc20','usdt-erc20','usdt-bep20','eth-ethereum','trx-tron'])
          .order('asset_code', {ascending:true}),
        db.from('wallet_verification_requests')
          .select('*')
          .eq('user_id', userId)
          .in('status', ['awaiting_deposit','pending_admin'])
          .order('created_at', {ascending:false})
          .limit(1)
          .maybeSingle()
      ]);

      var profileResult = results[0];
      var settingResult = results[1];
      var networkResult = results[2];
      var activeResult = results[3];
      if (profileResult.error) throw profileResult.error;
      if (settingResult.error) throw settingResult.error;
      if (networkResult.error) throw networkResult.error;
      if (activeResult.error) throw activeResult.error;

      var member = profileResult.data || {};
      if (member.wallet_verification_required !== true) {
        host.innerHTML = '';
        return;
      }
      if (settingsCard) settingsCard.style.display = '';
      var globalMinimum = 25;
      var depositMinimum = 0.01;
      (settingResult.data || []).forEach(function (item) {
        if (item.setting_key === 'wallet_verification_min_usd') globalMinimum = Number(item.numeric_value);
        if (item.setting_key === 'minimum_deposit_usd') depositMinimum = Number(item.numeric_value);
      });
      if (!Number.isFinite(globalMinimum) || globalMinimum <= 0) globalMinimum = 25;
      if (!Number.isFinite(depositMinimum) || depositMinimum <= 0) depositMinimum = 0.01;
      var memberMinimum = member.wallet_verification_min_usd == null
        ? globalMinimum : Number(member.wallet_verification_min_usd);
      if (!Number.isFinite(memberMinimum) || memberMinimum < 0.01 || memberMinimum > 1000000) memberMinimum = globalMinimum;
      var requiredAmount = Math.max(memberMinimum, depositMinimum);
      var networks = (networkResult.data || []).filter(function (item) {
        return zcWvSupported(item.asset_code, item.network_code);
      });
      var active = activeResult.data || null;

      var verifiedHtml = member.wallet_verified_address && member.wallet_verified_network
        ? '<div class="notice good" style="margin:0 0 14px"><b>Verified payout wallet</b><div style="margin-top:6px;overflow-wrap:anywhere;font-family:monospace;font-size:12px">' + zcWvEsc(member.wallet_verified_address) + '</div><small style="display:block;margin-top:6px">' + zcWvEsc(member.wallet_verified_network) + (member.wallet_verified_at ? ' · Approved ' + zcWvEsc(new Date(member.wallet_verified_at).toLocaleString()) : '') + '</small></div>'
        : '<p class="muted" style="font-size:12px;margin:0 0 14px">You have not verified a payout wallet yet.</p>';

      var canEditActiveAddress = !!active &&
        active.status === 'awaiting_deposit' &&
        !active.blockchain_deposit_id &&
        active.received_amount_usd == null;
      var activeHtml = active
        ? '<div class="notice warn" style="margin:0 0 14px"><b>' + (active.status === 'pending_admin' ? 'Transfer received — awaiting administrator review' : 'Wallet verification in progress') + '</b>' +
          '<p style="margin:6px 0 8px;font-size:12px">Required transfer: <b>' + zcWvMoney(active.required_amount_usd) + '</b> · ' + zcWvEsc(active.asset_code) + ' ' + zcWvEsc(active.network_code) + '</p>' +
          (active.status === 'pending_admin' ? '<p style="margin:0 0 10px;font-size:11px">Your verification transfer is held for admin review and will not be credited to your Deposit Balance.</p>' : '') +
          '<p style="margin:0 0 10px;font-size:11px;overflow-wrap:anywhere">Payout address: <b style="font-family:monospace">' + zcWvEsc(active.withdrawal_address) + '</b></p>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" type="button" id="zc-wv-settings-open">Open verification details</button>' +
          (canEditActiveAddress ? '<button class="btn" type="button" id="zc-wv-settings-edit">Edit payout address</button>' : '') +
          '</div></div>' +
          (canEditActiveAddress
            ? '<div class="card panel" id="zc-wv-settings-edit-panel" style="margin:0 0 14px;display:none"><h4 style="margin:0 0 8px">Edit payout address</h4><p class="muted" style="font-size:11px;line-height:1.5">You can change this address until a matching verification transfer is detected. Keep the same network and send from the updated address.</p><div class="field"><label for="zc-wv-settings-edit-address">New payout address</label><input id="zc-wv-settings-edit-address" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" value="' + zcWvEsc(active.withdrawal_address) + '"></div><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px"><button class="btn primary" type="button" id="zc-wv-settings-edit-save">Save new address</button><button class="btn" type="button" id="zc-wv-settings-edit-cancel">Cancel</button></div></div>'
            : (active.status === 'pending_admin' ? '<p class="muted" style="font-size:11px;margin:0 0 14px">The payout address is locked because the matching transfer has already been detected and is awaiting review.</p>' : ''))
        : '';

      var formHtml = active ? '' : (
        networks.length
          ? '<div class="field"><label for="zc-wv-settings-network">Payout wallet network</label><select id="zc-wv-settings-network">' +
              networks.map(function (item) {
                return '<option value="' + zcWvEsc(item.id) + '">' +
                  zcWvEsc(item.asset_code + ' · ' + item.network_name) + '</option>';
              }).join('') +
            '</select></div>' +
            '<div class="field" style="margin-top:10px"><label for="zc-wv-settings-address">Payout wallet address</label><input id="zc-wv-settings-address" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="Enter the wallet you will send the verification transfer from"></div>' +
            '<div class="notice" style="margin:12px 0;font-size:12px;line-height:1.6">Minimum qualifying transfer: <b>' + zcWvMoney(requiredAmount) + ' USD</b>. Send it from the exact payout wallet address entered above, using the selected network. The transfer is held for admin review and is not credited to your Deposit Balance.</div>' +
            '<button class="btn primary" type="button" id="zc-wv-settings-start">Verify wallet</button>'
          : '<div class="notice warn">There are currently no supported wallet-verification networks enabled. Please contact support.</div>'
      );

      host.innerHTML = verifiedHtml + activeHtml + formHtml +
        '<p class="muted" style="font-size:11px;line-height:1.55;margin:12px 0 0">Wallet verification checks that you control the payout address. Never share your recovery phrase or private key.</p>';

      var openButton = host.querySelector('#zc-wv-settings-open');
      if (openButton) openButton.addEventListener('click', function () {
        window.zcShowWalletVerificationModal(active);
      });

      var editButton = host.querySelector('#zc-wv-settings-edit');
      var editPanel = host.querySelector('#zc-wv-settings-edit-panel');
      var editInput = host.querySelector('#zc-wv-settings-edit-address');
      var editSave = host.querySelector('#zc-wv-settings-edit-save');
      var editCancel = host.querySelector('#zc-wv-settings-edit-cancel');
      if (editButton && editPanel) {
        editButton.addEventListener('click', function () {
          editPanel.style.display = editPanel.style.display === 'none' ? 'block' : 'none';
          if (editPanel.style.display !== 'none' && editInput) {
            editInput.focus();
            editInput.select();
          }
        });
      }
      if (editCancel && editPanel) editCancel.addEventListener('click', function () {
        editPanel.style.display = 'none';
        if (editInput) editInput.value = active.withdrawal_address || '';
      });
      if (editSave) editSave.addEventListener('click', async function () {
        var nextAddress = String(editInput && editInput.value || '').trim();
        if (!zcWvValidPayoutAddress(active.network_code, nextAddress)) {
          if (typeof toast === 'function') toast('Enter a valid payout address for ' + active.network_code + '.', true);
          return;
        }
        if (zcWvSameAddress(active.withdrawal_address, nextAddress, active.network_code)) {
          if (typeof toast === 'function') toast('The payout address has not changed.', true);
          return;
        }
        editSave.disabled = true;
        editSave.textContent = 'Saving…';
        try {
          var updated = await db.rpc('update_wallet_verification_address', {
            p_request_id: active.id,
            p_new_address: nextAddress
          });
          if (updated.error) throw updated.error;
          var refreshed = await db.from('wallet_verification_requests')
            .select('*').eq('id', active.id).maybeSingle();
          if (refreshed.error) throw refreshed.error;
          if (!refreshed.data) throw new Error('The updated verification request could not be loaded.');
          if (typeof toast === 'function') toast('Payout verification address updated.');
          await window.zcRenderWalletVerificationSettings();
          window.zcShowWalletVerificationModal(refreshed.data);
        } catch (error) {
          if (typeof toast === 'function') toast(error.message || 'Could not update the payout address.', true);
          editSave.disabled = false;
          editSave.textContent = 'Save new address';
        }
      });

      var startButton = host.querySelector('#zc-wv-settings-start');
      if (startButton) startButton.addEventListener('click', async function () {
        var networkSelect = host.querySelector('#zc-wv-settings-network');
        var addressInput = host.querySelector('#zc-wv-settings-address');
        var networkId = String(networkSelect && networkSelect.value || '');
        var address = String(addressInput && addressInput.value || '').trim();
        var network = networks.find(function (item) { return item.id === networkId; });
        if (!network) {
          if (typeof toast === 'function') toast('Choose an available wallet network.', true);
          return;
        }
        if (!zcWvSupported(network.asset_code, network.network_code) || !zcWvValidPayoutAddress(network.network_code, address)) {
          if (typeof toast === 'function') toast('Enter a valid payout address for the selected network.', true);
          return;
        }
        if (member.wallet_verified_address &&
            String(member.wallet_verified_network || '').toUpperCase() === String(network.network_code).toUpperCase() &&
            zcWvSameAddress(member.wallet_verified_address, address, network.network_code)) {
          if (typeof toast === 'function') toast('This payout wallet is already verified.', true);
          return;
        }

        startButton.disabled = true;
        startButton.textContent = 'Preparing verification…';
        try {
          var addressResult = await db.functions.invoke('generate-deposit-address', {
            body: { asset_network_id: networkId, amount_usd: requiredAmount }
          });
          if (addressResult.error || !addressResult.data || !addressResult.data.address) {
            throw new Error((addressResult.data && addressResult.data.error) ||
              (addressResult.error && addressResult.error.message) ||
              'Could not prepare your personal verification deposit address.');
          }

          var created = await db.rpc('create_wallet_verification_request', {
            p_asset_network_id: networkId,
            p_withdrawal_address: address
          });
          if (created.error) throw created.error;
          var requestId = typeof created.data === 'string'
            ? created.data : (created.data && created.data.id);
          if (!requestId) throw new Error('The verification request was not returned. Please refresh and check Settings.');

          var requestResult = await db.from('wallet_verification_requests')
            .select('*').eq('id', requestId).maybeSingle();
          if (requestResult.error) throw requestResult.error;
          if (!requestResult.data) throw new Error('The verification request could not be loaded.');

          await window.zcRenderWalletVerificationSettings();
          window.zcShowWalletVerificationModal(requestResult.data);
        } catch (error) {
          if (typeof toast === 'function') toast(error.message || 'Could not start wallet verification.', true);
          startButton.disabled = false;
          startButton.textContent = 'Verify wallet';
        }
      });
    } catch (error) {
      host.innerHTML = '<div class="notice warn">Wallet verification could not be loaded: ' + zcWvEsc(error.message || 'Please refresh and try again.') + '</div>';
    }
  };

  window.zcReviewWalletVerification = async function (requestId, approve) {
    if (!zcWvAdmin()) return typeof toast === 'function' ? toast('Administrator access required.', true) : null;
    try {
      var requestInfo = await db.from('wallet_verification_requests')
        .select('withdrawal_request_id').eq('id', requestId).maybeSingle();
      if (requestInfo.error) throw requestInfo.error;
      var linkedWithdrawal = !!(requestInfo.data && requestInfo.data.withdrawal_request_id);
      var result = await db.rpc('admin_review_wallet_verification', {
        p_request_id: requestId, p_approve: !!approve, p_note: null
      });
      if (result.error) throw result.error;
      if (typeof toast === 'function') {
        toast(approve
          ? (linkedWithdrawal
            ? 'Wallet verification approved. The withdrawal is now in the payout queue.'
            : 'Wallet verification approved. The payout wallet has been saved to the member’s account.')
          : 'Wallet verification declined.');
      }
      if (typeof loadAdminData === 'function') await loadAdminData();
      if (typeof window.renderAdmin === 'function') await window.renderAdmin();
    } catch (error) {
      if (typeof toast === 'function') toast(error.message || 'Could not review wallet verification.', true);
    }
  };

  window.zcRenderWalletVerificationAdmin = async function () {
    if (!zcWvAdmin()) return;
    var root = document.getElementById('app-content');
    if (!root) return;
    var oldPanel = root.querySelector('#zc-wallet-verification-admin');
    if (oldPanel) oldPanel.remove();

    var results = await Promise.all([
      db.from('site_settings').select('numeric_value').eq('setting_key', 'wallet_verification_min_usd').maybeSingle(),
      db.from('wallet_verification_requests').select('id,user_id,withdrawal_request_id,asset_code,network_code,withdrawal_address,deposit_address,required_amount_usd,received_amount_usd,received_from_address,verification_payment_matches,blockchain_deposit_id,deposit_tx_hash,status,created_at').in('status', ['awaiting_deposit','pending_admin']).order('created_at', {ascending:false}).limit(100)
    ]);
    var settingResult = results[0], requestResult = results[1];
    var minimum = settingResult.data ? Number(settingResult.data.numeric_value) : 25;
    if (!Number.isFinite(minimum) || minimum <= 0) minimum = 25;
    var rows = requestResult.data || [];
    var users = {};
    if (rows.length) {
      var ids = Array.from(new Set(rows.map(function (x) { return x.user_id; })));
      var members = await db.from('profiles').select('id,full_name,email').in('id', ids);
      (members.data || []).forEach(function (x) { users[x.id] = x; });
    }
    var html = '<section class="card panel" id="zc-wallet-verification-admin" style="margin-top:16px">' +
      '<div class="eyebrow">WITHDRAWAL SECURITY</div><h3 style="margin:5px 0">Wallet verification</h3>' +
      '<p class="muted" style="font-size:12px;line-height:1.6">Set the minimum qualifying transfer and review proof that the member controls the payout wallet. Verification transfers are held for administrator approval and are never credited to the member’s Deposit Balance.</p>' +
      '<div style="display:flex;gap:10px;align-items:end;flex-wrap:wrap;margin:12px 0 18px">' +
        '<div class="field" style="max-width:220px;flex:1"><label for="zc-wv-minimum">Minimum qualifying transfer (USD)</label><input id="zc-wv-minimum" type="number" min="0.01" max="1000000" step="0.01" value="' + zcWvEsc(minimum) + '"></div>' +
        '<button class="btn primary" type="button" id="zc-wv-save-minimum">Save minimum</button>' +
      '</div>' +
      (settingResult.error ? '<div class="notice warn">Could not load the current minimum: ' + zcWvEsc(settingResult.error.message) + '</div>' : '') +
      (requestResult.error ? '<div class="notice warn">Could not load verification requests: ' + zcWvEsc(requestResult.error.message) + '</div>' :
        (rows.length ? '<div class="table-wrap"><table><thead><tr><th>Member</th><th>Payout wallet</th><th>Network</th><th>Required / received</th><th>Sending wallet</th><th>Transaction</th><th>Payment check</th><th>Status</th><th>Review</th></tr></thead><tbody>' +
        rows.map(function (row) {
          var person = users[row.user_id] || {};
          var pending = row.status === 'pending_admin';
          var matches = row.verification_payment_matches === true;
          return '<tr><td><b>' + zcWvEsc(person.full_name || 'Member') + '</b><small style="display:block;color:var(--muted)">' + zcWvEsc(person.email || row.user_id.slice(0,8)) + '</small></td>' +
            '<td style="max-width:180px;overflow-wrap:anywhere;font-family:monospace;font-size:11px">' + zcWvEsc(row.withdrawal_address) + '</td>' +
            '<td>' + zcWvEsc(row.asset_code) + ' · ' + zcWvEsc(row.network_code) + '</td>' +
            '<td>' + zcWvMoney(row.required_amount_usd) + (row.received_amount_usd != null ? '<small style="display:block;color:var(--muted)">Received ' + zcWvMoney(row.received_amount_usd) + '</small>' : '') + '</td>' +
            '<td style="max-width:180px;overflow-wrap:anywhere;font-family:monospace;font-size:11px">' + zcWvEsc(row.received_from_address || 'Not detected') + '</td>' +
            '<td style="max-width:170px;overflow-wrap:anywhere;font-size:11px">' + zcWvEsc(row.deposit_tx_hash || 'Waiting for transfer') + '</td>' +
            '<td><span class="zc-admin-status ' + (pending ? (matches ? 'good' : 'warn') : '') + '">' + (pending ? (matches ? 'Amount and sender match' : 'Does not meet requirements') : 'Waiting for payment') + '</span></td>' +
            '<td><span class="zc-admin-status ' + (pending ? 'warn' : '') + '">' + (pending ? 'Awaiting admin review' : 'Awaiting transfer') + '</span></td>' +
            '<td style="min-width:145px">' + (pending ? (matches ? '<button class="btn primary" type="button" data-wv-review="' + zcWvEsc(row.id) + '" data-wv-approve="true">Verify</button> ' : '') + '<button class="btn danger" type="button" data-wv-review="' + zcWvEsc(row.id) + '" data-wv-approve="false">Decline</button>' : '<button class="btn danger" type="button" data-wv-review="' + zcWvEsc(row.id) + '" data-wv-approve="false">Decline request</button>') + '</td></tr>';
        }).join('') + '</tbody></table></div>' : '<div class="empty">No wallet verification requests are waiting for review.</div>')) +
      '</section>';
    root.insertAdjacentHTML('beforeend', html);

    var saveButton = root.querySelector('#zc-wv-save-minimum');
    if (saveButton) saveButton.addEventListener('click', async function () {
      var input = root.querySelector('#zc-wv-minimum');
      var value = Number(input && input.value);
      if (!Number.isFinite(value) || value < 0.01 || value > 1000000) {
        if (typeof toast === 'function') toast('Enter a minimum between $0.01 and $1,000,000.', true);
        return;
      }
      saveButton.disabled = true;
      saveButton.textContent = 'Saving…';
      try {
        var saved = await db.rpc('admin_set_wallet_verification_minimum', {p_amount:value});
        if (saved.error) throw saved.error;
        if (typeof toast === 'function') toast('Wallet verification minimum updated to ' + zcWvMoney(saved.data) + '.');
      } catch (error) {
        if (typeof toast === 'function') toast(error.message || 'Could not save the minimum.', true);
      } finally {
        saveButton.disabled = false;
        saveButton.textContent = 'Save minimum';
      }
    });
    root.querySelectorAll('[data-wv-review]').forEach(function (button) {
      button.addEventListener('click', function () {
        window.zcReviewWalletVerification(button.getAttribute('data-wv-review'), button.getAttribute('data-wv-approve') === 'true');
      });
    });
  };

  var previousAdminRender = window.renderAdmin;
  if (typeof previousAdminRender === 'function') {
    window.renderAdmin = async function () {
      var result = await previousAdminRender.apply(this, arguments);
      if (zcWvAdmin()) {
        try { await window.zcRenderWalletVerificationAdmin(); }
        catch (error) { console.warn('Wallet verification admin panel could not load:', error); }
      }
      return result;
    };
  }

  var previousUserEdit = window.zcUserEditPage;
  if (typeof previousUserEdit === 'function') {
    window.zcUserEditPage = async function (userId) {
      var result = await previousUserEdit.apply(this, arguments);
      if (!zcWvAdmin()) return result;
      var modal = document.getElementById('zc-user-edit-modal');
      if (!modal || modal.querySelector('#zc-ue-wallet-verification')) return result;
      var profileResult = await db.from('profiles')
        .select('wallet_verification_required,wallet_verification_min_usd,wallet_verification_deposit_address,wallet_verification_deposit_network,wallet_verified_address,wallet_verified_network,wallet_verified_at')
        .eq('id', userId).maybeSingle();
      if (profileResult.error || !profileResult.data) {
        if (typeof toast === 'function') toast('Could not load wallet verification settings for this member.', true);
        return result;
      }
      var record = profileResult.data;
      var block = document.createElement('section');
      block.id = 'zc-ue-wallet-verification';
      block.className = 'card panel';
      block.style.cssText = 'margin:14px 0 0;padding:13px';
      block.innerHTML = '<div class="eyebrow">WITHDRAWAL SECURITY</div><h4 style="margin:5px 0 7px">Wallet verification requirement</h4>' +
        '<label style="display:flex;align-items:center;gap:10px;font-size:13px"><input id="zc-ue-wallet-required" type="checkbox" style="width:18px;height:18px;accent-color:var(--mint)"> Require this member to verify their payout wallet before withdrawing</label>' +
        '<div class="field" style="margin-top:12px"><label for="zc-ue-wallet-amount">Verification amount for this member (USD)</label><input id="zc-ue-wallet-amount" type="number" min="0.01" max="1000000" step="0.01" inputmode="decimal" placeholder="Use global default" value="' + (record.wallet_verification_min_usd == null ? '' : zcWvEsc(record.wallet_verification_min_usd)) + '"></div>' +
        '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px"><button class="btn primary" type="button" id="zc-ue-wallet-amount-save">Save verification amount</button><span id="zc-ue-wallet-amount-note" class="muted" style="font-size:11px"></span></div>' +
        '<div class="eyebrow" style="margin-top:16px">VERIFICATION PAYMENT ADDRESS</div>' +
        '<p class="muted" style="font-size:11px;line-height:1.5;margin:4px 0 8px">By default, verification payments go to this member’s assigned deposit address. Set a manual override to change the address used only for wallet verification. Normal deposits will always continue using the member’s assigned deposit address.</p>' +
        '<div class="field"><label for="zc-ue-wallet-deposit-network">Verification network</label><select id="zc-ue-wallet-deposit-network"><option value="">Use assigned deposit address (default)</option><option value="TRC20">USDT · TRC20</option><option value="ERC20">USDT · ERC20</option><option value="BEP20">USDT · BEP20</option><option value="ETHEREUM">ETH · Ethereum</option><option value="TRON">TRX · TRON</option></select></div>' +
        '<div class="field" style="margin-top:9px"><label for="zc-ue-wallet-deposit-address">Manual verification address</label><input id="zc-ue-wallet-deposit-address" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="Enter an override address for verification only"></div>' +
        '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px"><button class="btn primary" type="button" id="zc-ue-wallet-deposit-save">Save verification address</button><button class="btn" type="button" id="zc-ue-wallet-deposit-reset">Reset to assigned deposit address</button><span id="zc-ue-wallet-deposit-note" class="muted" style="font-size:11px"></span></div>' +
        '<p class="muted" style="font-size:10px;line-height:1.5;margin:8px 0 0">Saving or resetting also updates any open request that is still waiting for payment. A request with a payment already detected keeps its recorded destination.</p>' +
        '<p id="zc-ue-wallet-verified" class="muted" style="font-size:11px;line-height:1.55;margin:8px 0 0"></p>';
      var save = modal.querySelector('#zc-ue-save');
      if (save && save.parentNode) save.parentNode.insertBefore(block, save);
      else modal.querySelector('.card.panel')?.appendChild(block);
      var toggle = block.querySelector('#zc-ue-wallet-required');
      toggle.checked = !!record.wallet_verification_required;
      var verified = block.querySelector('#zc-ue-wallet-verified');
      var amountInput = block.querySelector('#zc-ue-wallet-amount');
      var amountSave = block.querySelector('#zc-ue-wallet-amount-save');
      var amountNote = block.querySelector('#zc-ue-wallet-amount-note');
      var depositNetworkInput = block.querySelector('#zc-ue-wallet-deposit-network');
      var depositAddressInput = block.querySelector('#zc-ue-wallet-deposit-address');
      var depositAddressSave = block.querySelector('#zc-ue-wallet-deposit-save');
      var depositAddressReset = block.querySelector('#zc-ue-wallet-deposit-reset');
      var depositAddressNote = block.querySelector('#zc-ue-wallet-deposit-note');
      if (record.wallet_verification_deposit_network) depositNetworkInput.value = record.wallet_verification_deposit_network;
      depositAddressInput.value = record.wallet_verification_deposit_address || '';
      function renderDepositAddressNote() {
        depositAddressNote.textContent = record.wallet_verification_deposit_address
          ? 'Verification-only override active for ' + record.wallet_verification_deposit_network + '. Normal deposits still use the member’s assigned deposit wallet.'
          : 'Default mode: verification uses the member’s assigned deposit address. Normal deposits use that same assigned address.';
        depositAddressReset.disabled = !record.wallet_verification_deposit_address;
      }
      renderDepositAddressNote();
      depositAddressSave.addEventListener('click', async function () {
        var network = String(depositNetworkInput.value || '').trim().toUpperCase();
        var address = String(depositAddressInput.value || '').trim();
        if (!address && network) {
          if (typeof toast === 'function') toast('Enter the verification payment address, or clear the network selection to use the member’s personal deposit address.', true);
          return;
        }
        if (address && !network) {
          if (typeof toast === 'function') toast('Select the payment network for this verification address.', true);
          return;
        }
        if (address && !zcWvValidPayoutAddress(network, address)) {
          if (typeof toast === 'function') toast('The verification payment address does not match the selected network.', true);
          return;
        }
        depositAddressSave.disabled = true;
        depositAddressSave.textContent = 'Saving…';
        try {
          var savedAddress = await db.rpc('admin_set_wallet_verification_deposit_address', {
            p_user_id: userId, p_network_code: address ? network : null, p_address: address || null
          });
          if (savedAddress.error) throw savedAddress.error;
          record.wallet_verification_deposit_network = address ? network : null;
          record.wallet_verification_deposit_address = address || null;
          renderDepositAddressNote();
          if (typeof toast === 'function') toast(address ? 'Verification-only address saved for ' + network + '. The normal deposit address was not changed.' : 'Verification address reset to the member’s assigned deposit address.');
        } catch (error) {
          if (typeof toast === 'function') toast(error.message || 'Could not save the verification address.', true);
        } finally {
          depositAddressSave.disabled = false;
          depositAddressSave.textContent = 'Save verification address';
        }
      });
      depositAddressReset.addEventListener('click', async function () {
        if (!record.wallet_verification_deposit_address) return;
        depositAddressReset.disabled = true;
        depositAddressReset.textContent = 'Resetting…';
        try {
          var resetAddress = await db.rpc('admin_set_wallet_verification_deposit_address', {
            p_user_id: userId, p_network_code: null, p_address: null
          });
          if (resetAddress.error) throw resetAddress.error;
          record.wallet_verification_deposit_network = null;
          record.wallet_verification_deposit_address = null;
          depositNetworkInput.value = '';
          depositAddressInput.value = '';
          renderDepositAddressNote();
          if (typeof toast === 'function') toast('Verification address reset to the member’s assigned deposit address. Normal deposits are unchanged.');
        } catch (error) {
          if (typeof toast === 'function') toast(error.message || 'Could not reset the verification address.', true);
        } finally {
          depositAddressReset.textContent = 'Reset to assigned deposit address';
          renderDepositAddressNote();
        }
      });
      function renderMemberAmountNote() {
        amountNote.textContent = record.wallet_verification_min_usd == null
          ? 'Uses the global verification amount.'
          : 'Custom amount: ' + zcWvMoney(record.wallet_verification_min_usd) + '.';
      }
      renderMemberAmountNote();
      amountSave.addEventListener('click', async function () {
        var rawAmount = String(amountInput.value || '').trim();
        var amount = rawAmount === '' ? null : Number(rawAmount);
        if (amount !== null && (!Number.isFinite(amount) || amount < 0.01 || amount > 1000000)) {
          if (typeof toast === 'function') toast('Enter an amount between $0.01 and $1,000,000, or leave it blank to use the global amount.', true);
          return;
        }
        amountSave.disabled = true;
        amountSave.textContent = 'Saving…';
        try {
          var savedAmount = await db.rpc('admin_set_wallet_verification_amount', {
            p_user_id: userId, p_amount: amount
          });
          if (savedAmount.error) throw savedAmount.error;
          record.wallet_verification_min_usd = amount;
          renderMemberAmountNote();
          if (typeof toast === 'function') toast(amount === null
            ? 'This member now uses the global wallet verification amount.'
            : 'Member wallet verification amount updated to ' + zcWvMoney(amount) + '.');
        } catch (error) {
          if (typeof toast === 'function') toast(error.message || 'Could not save the member verification amount.', true);
        } finally {
          amountSave.disabled = false;
          amountSave.textContent = 'Save verification amount';
        }
      });
      if (record.wallet_verified_address && record.wallet_verified_network) {
        verified.textContent = 'Last approved wallet: ' + record.wallet_verified_address + ' · ' + record.wallet_verified_network + (record.wallet_verified_at ? ' · ' + new Date(record.wallet_verified_at).toLocaleString() : '');
      } else {
        verified.textContent = 'No payout wallet has been approved yet.';
      }
      toggle.addEventListener('change', async function () {
        var next = !!toggle.checked;
        toggle.disabled = true;
        try {
          var saved = await db.rpc('admin_set_wallet_verification_required', {
            p_user_id: userId, p_required: next
          });
          if (saved.error) throw saved.error;
          if (typeof toast === 'function') toast(next ? 'Wallet verification is now required for this member.' : 'Wallet verification requirement disabled for this member.');
          verified.textContent = next ? 'Verification will be required for the member’s next withdrawal.' : 'Wallet verification is not required for this member.';
        } catch (error) {
          toggle.checked = !next;
          if (typeof toast === 'function') toast(error.message || 'Could not update wallet verification.', true);
        } finally {
          toggle.disabled = false;
        }
      });
      return result;
    };
  }

  var previousSubmitWithdrawal = window.submitWithdrawal;
  if (typeof previousSubmitWithdrawal === 'function') {
    window.submitWithdrawal = async function (event) {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      if (window.__zcWalletVerificationSubmitting) return;
      var userId = zcWvUserId();
      if (!userId) return previousSubmitWithdrawal.call(this, event);

      var profileResult = await db.from('profiles')
        .select('wallet_verification_required,wallet_verification_min_usd,wallet_verified_address,wallet_verified_network')
        .eq('id', userId).maybeSingle();
      if (profileResult.error || !profileResult.data) {
        return previousSubmitWithdrawal.call(this, event);
      }
      var member = profileResult.data;
      if (!member.wallet_verification_required) return previousSubmitWithdrawal.call(this, event);

      var networkId = String(document.getElementById('wd-network')?.value || '');
      var destination = String(document.getElementById('wd-address')?.value || '').trim();
      var amount = Number(document.getElementById('wd-amount')?.value || 0);
      var networkResult = await db.from('crypto_asset_networks')
        .select('id,asset_code,network_code,is_enabled')
        .eq('id', networkId).maybeSingle();
      var net = networkResult.data;
      if (networkResult.error || !net || !net.is_enabled) {
        if (typeof toast === 'function') toast('Choose an available withdrawal network.', true);
        return;
      }
      var asset = String(net.asset_code || '').toUpperCase();
      var chain = String(net.network_code || '').toUpperCase();
      if (!destination || destination.length < 20 || destination.length > 150) {
        if (typeof toast === 'function') toast('Enter a valid destination wallet address.', true);
        return;
      }
      if (!Number.isFinite(amount) || amount <= 0) {
        if (typeof toast === 'function') toast('Enter a valid withdrawal amount.', true);
        return;
      }
      if (typeof availableFundsUnlocked === 'function' && amount > availableFundsUnlocked()) {
        if (typeof toast === 'function') toast('Amount exceeds your Available Balance.', true);
        return;
      }
      var walletAlreadyVerified = !!member.wallet_verified_address &&
        String(member.wallet_verified_network || '').toUpperCase() === chain &&
        zcWvSameAddress(member.wallet_verified_address, destination, chain);
      if (walletAlreadyVerified) return previousSubmitWithdrawal.call(this, event);

      if (!zcWvSupported(asset, chain)) {
        if (typeof toast === 'function') toast('Wallet verification currently supports USDT TRC20/ERC20/BEP20, ETH Ethereum and TRX TRON, where the sending wallet can be checked on-chain. Please choose a supported network or contact support.', true);
        return;
      }

      var activeResult = await db.from('wallet_verification_requests').select('*')
        .eq('user_id', userId).in('status', ['awaiting_deposit','pending_admin'])
        .order('created_at', {ascending:false}).limit(1).maybeSingle();
      if (activeResult.data) {
        if (typeof window.zcShowWalletVerificationModal === 'function') window.zcShowWalletVerificationModal(activeResult.data);
        if (typeof toast === 'function' && (!zcWvSameAddress(activeResult.data.withdrawal_address, destination, chain) || String(activeResult.data.network_code).toUpperCase() !== chain)) {
          toast('A wallet verification request for another withdrawal is already in progress. Complete it or contact support first.', true);
        }
        return;
      }

      window.__zcWalletVerificationSubmitting = true;
      var submit = document.getElementById('wd-submit');
      if (submit) { submit.disabled = true; submit.textContent = 'Preparing verification…'; }
      try {
        var minimumResult = await db.from('site_settings').select('setting_key,numeric_value')
          .in('setting_key', ['wallet_verification_min_usd','minimum_deposit_usd']);
        var globalMinimum = 25, depositMinimum = 0.01;
        (minimumResult.data || []).forEach(function (setting) {
          if (setting.setting_key === 'wallet_verification_min_usd') globalMinimum = Number(setting.numeric_value);
          if (setting.setting_key === 'minimum_deposit_usd') depositMinimum = Number(setting.numeric_value);
        });
        if (!Number.isFinite(globalMinimum) || globalMinimum <= 0) globalMinimum = 25;
        var minimum = member.wallet_verification_min_usd == null
          ? globalMinimum : Number(member.wallet_verification_min_usd);
        if (!Number.isFinite(minimum) || minimum < 0.01 || minimum > 1000000) minimum = globalMinimum;
        if (!Number.isFinite(depositMinimum) || depositMinimum <= 0) depositMinimum = 0.01;

        var addressResult = await db.functions.invoke('generate-deposit-address', {
          body: {asset_network_id: networkId, amount_usd: Math.max(minimum, depositMinimum)}
        });
        if (addressResult.error || !addressResult.data || !addressResult.data.address) {
          throw new Error((addressResult.data && addressResult.data.error) || (addressResult.error && addressResult.error.message) || 'Could not prepare your personal verification deposit address.');
        }

        var quote = typeof zcCryptoAmount === 'function' ? zcCryptoAmount(amount, asset) : null;
        if (!quote && typeof zcLoadPriceMap === 'function') {
          await zcLoadPriceMap();
          quote = typeof zcCryptoAmount === 'function' ? zcCryptoAmount(amount, asset) : null;
        }
        if (!quote) throw new Error('Live ' + asset + ' conversion is unavailable. Please retry.');

        var withdrawalResult = await db.rpc('request_gforce_withdrawal_v2', {
          p_amount: amount,
          p_asset: asset,
          p_network: chain,
          p_destination: destination,
          p_crypto_amount: quote.amount,
          p_usd_price: quote.price
        });
        if (withdrawalResult.error) throw withdrawalResult.error;

        var withdrawalId = typeof withdrawalResult.data === 'string'
          ? withdrawalResult.data
          : (withdrawalResult.data && (withdrawalResult.data.id || withdrawalResult.data.request_id));
        if (typeof toast === 'function') toast('Withdrawal reserved. Complete wallet verification before it enters the administrator payout queue.');
        try { if (typeof refreshData === 'function') await refreshData(); } catch (_) {}
        try { if (typeof window.navigate === 'function') window.navigate('withdrawals'); } catch (_) {}

        var requestResult = withdrawalId
          ? await db.from('wallet_verification_requests').select('*').eq('withdrawal_request_id', withdrawalId).maybeSingle()
          : await db.from('wallet_verification_requests').select('*').eq('user_id', userId)
              .in('status', ['awaiting_deposit','pending_admin']).order('created_at', {ascending:false}).limit(1).maybeSingle();
        if (requestResult.data && typeof window.zcShowWalletVerificationModal === 'function') {
          window.zcShowWalletVerificationModal(requestResult.data);
        }
      } catch (error) {
        if (typeof toast === 'function') toast(error.message || 'Could not start wallet verification.', true);
      } finally {
        window.__zcWalletVerificationSubmitting = false;
        if (submit) { submit.disabled = false; submit.textContent = 'Withdraw'; }
      }
    };
  }
})();
