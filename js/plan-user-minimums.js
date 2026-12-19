(function () {
  'use strict';
  if (window.__zcUserPlanMinimumsV1) return;
  window.__zcUserPlanMinimumsV1 = true;

  var SECTION = 'plan-user-minimums';
  var FREE_PLAN_ID = 'f0000000-0000-4000-8000-000000000001';
  var pageData = { users: [], plans: [], overrides: [] };

  function isAdmin() {
    return typeof profile !== 'undefined' && profile && profile.role === 'admin';
  }
  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }
  function usd(value) {
    var n = Number(value || 0);
    return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function notify(message, isError) {
    if (typeof window.toast === 'function') window.toast(message, !!isError);
    else if (isError) console.error(message);
  }

  function ensureMenuItem() {
    var group = document.getElementById('zc-admin-access-group');
    var submenu = document.getElementById('zc-admin-access-subnav') ||
      (group && group.querySelector('.zc-admin-subnav'));
    if (!submenu || submenu.querySelector('[data-zc-admin-section="' + SECTION + '"]')) return;

    var button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('data-zc-admin-section', SECTION);
    button.textContent = '⇵ User Plan Minimums';
    button.addEventListener('click', function () {
      if (typeof window.zcOpenAdminSection === 'function') window.zcOpenAdminSection(SECTION);
    });

    var anchor = submenu.querySelector('[data-zc-admin-section="investment-plans"]');
    if (anchor && anchor.parentNode === submenu) anchor.insertAdjacentElement('afterend', button);
    else submenu.appendChild(button);
  }

  function pageHeader() {
    return '<div class="zc-admin-page-head">' +
      '<button type="button" class="zc-admin-back" aria-label="Back" onclick="zcAdminBackToMenu()">' +
      '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/><path d="M20 12H9"/></svg>' +
      '</button><div class="zc-admin-page-copy"><div class="eyebrow">ADMIN ACCESS</div>' +
      '<h1>User Plan Minimums</h1><p class="muted">Set a different minimum deposit for one member on one plan.</p></div>' +
      '<span class="zc-admin-status good">Administrator</span></div>';
  }

  function selectedPlan() {
    var id = document.getElementById('zc-upm-plan') && document.getElementById('zc-upm-plan').value;
    return pageData.plans.find(function (plan) { return plan.id === id; }) || null;
  }
  function selectedOverride() {
    var userId = document.getElementById('zc-upm-user') && document.getElementById('zc-upm-user').value;
    var planId = document.getElementById('zc-upm-plan') && document.getElementById('zc-upm-plan').value;
    return pageData.overrides.find(function (item) {
      return item.user_id === userId && item.plan_id === planId;
    }) || null;
  }
  function updatePlanHint() {
    var plan = selectedPlan();
    var userSelect = document.getElementById('zc-upm-user');
    var amount = document.getElementById('zc-upm-amount');
    var hint = document.getElementById('zc-upm-general-hint');
    var clear = document.getElementById('zc-upm-clear');
    if (!plan || !userSelect || !userSelect.value) {
      if (hint) hint.textContent = 'Choose a member and plan to see the normal plan limits.';
      if (clear) clear.disabled = true;
      return;
    }
    var override = selectedOverride();
    if (hint) {
      hint.textContent = 'General plan minimum: ' + usd(plan.min_amount) +
        ' · Plan maximum: ' + usd(plan.max_amount) +
        (override ? ' · Current custom minimum: ' + usd(override.minimum_amount) : ' · No custom minimum is set');
    }
    if (amount) amount.value = override ? Number(override.minimum_amount).toFixed(2) : '';
    if (amount) {
      amount.placeholder = override ? 'Current custom minimum' : 'Enter a custom minimum';
      amount.max = String(plan.max_amount);
    }
    if (clear) clear.disabled = !override;
  }

  function renderOverrides() {
    var box = document.getElementById('zc-upm-table');
    if (!box) return;
    var userMap = new Map(pageData.users.map(function (u) { return [u.id, u]; }));
    var planMap = new Map(pageData.plans.map(function (p) { return [p.id, p]; }));
    var rows = pageData.overrides.filter(function (x) {
      return userMap.has(x.user_id) && planMap.has(x.plan_id);
    });
    if (!rows.length) {
      box.innerHTML = '<div class="empty">No member-specific plan minimums have been set.</div>';
      return;
    }
    box.innerHTML = '<div class="table-wrap zc-admin-mobile-table"><table><thead><tr>' +
      '<th>Member</th><th>Plan</th><th>Custom minimum</th><th>General minimum</th><th>Maximum</th><th>Action</th>' +
      '</tr></thead><tbody>' + rows.map(function (item) {
        var user = userMap.get(item.user_id), plan = planMap.get(item.plan_id);
        return '<tr><td><b>' + escapeHtml(user.full_name || 'Member') + '</b><div class="muted">' +
          escapeHtml(user.email || '—') + '</div></td><td>' + escapeHtml(plan.name) +
          '</td><td><b>' + usd(item.minimum_amount) + '</b></td><td>' + usd(plan.min_amount) +
          '</td><td>' + usd(plan.max_amount) + '</td><td><button type="button" class="btn" ' +
          'onclick="zcEditUserPlanMinimum(&quot;' + item.user_id + '&quot;,&quot;' + item.plan_id + '&quot;)">Edit</button> ' +
          '<button type="button" class="btn danger" onclick="zcRemoveUserPlanMinimum(&quot;' +
          item.user_id + '&quot;,&quot;' + item.plan_id + '&quot;)">Remove</button></td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  async function openPage() {
    if (!isAdmin()) {
      notify('Administrator access required.', true);
      return;
    }
    var root = document.getElementById('app-content');
    if (!root) return;
    root.innerHTML = pageHeader() +
      '<section class="card panel"><h3>Set a member-specific minimum</h3>' +
      '<p class="notice">This setting applies only to the selected member and plan. The plan’s general minimum remains unchanged for every other member.</p>' +
      '<div class="form" style="max-width:760px">' +
      '<div class="field"><label for="zc-upm-user">Member</label><select id="zc-upm-user"><option value="">Loading members…</option></select></div>' +
      '<div class="field"><label for="zc-upm-plan">Investment plan</label><select id="zc-upm-plan"><option value="">Loading plans…</option></select></div>' +
      '<div class="notice" id="zc-upm-general-hint">Choose a member and plan to see the normal plan limits.</div>' +
      '<div class="field"><label for="zc-upm-amount">Custom minimum deposit (USDT)</label><input id="zc-upm-amount" type="number" inputmode="decimal" min="0.01" step="0.01" placeholder="Enter a custom minimum"></div>' +
      '<div style="display:flex;gap:10px;flex-wrap:wrap"><button type="button" class="btn primary" id="zc-upm-save" onclick="zcSaveUserPlanMinimum()">Save minimum</button>' +
      '<button type="button" class="btn danger" id="zc-upm-clear" onclick="zcClearSelectedUserPlanMinimum()" disabled>Remove custom minimum</button></div>' +
      '<p class="muted" style="margin:0">Removing the override returns that member to the plan’s normal minimum.</p></div></section>' +
      '<section class="card panel"><h3>Current member-specific minimums</h3><p class="muted">Only members listed here have a custom minimum. Everyone else uses the general plan minimum.</p><div id="zc-upm-table">Loading overrides…</div></section>';

    var results = await Promise.all([
      db.from('profiles').select('id,full_name,email,role').order('created_at', { ascending: false }),
      db.from('gforce_investment_plans').select('id,name,min_amount,max_amount,is_active,sort_order')
        .eq('is_active', true).order('sort_order'),
      db.from('user_plan_minimums').select('user_id,plan_id,minimum_amount,updated_at')
        .order('updated_at', { ascending: false })
    ]);
    results.forEach(function (result) { if (result.error) throw result.error; });
    pageData.users = results[0].data || [];
    pageData.plans = (results[1].data || []).filter(function (p) { return p.id !== FREE_PLAN_ID; });
    pageData.overrides = results[2].data || [];

    var userSelect = document.getElementById('zc-upm-user');
    var planSelect = document.getElementById('zc-upm-plan');
    if (!userSelect || !planSelect) return;
    userSelect.innerHTML = '<option value="">Select a member</option>' + pageData.users.map(function (u) {
      var name = u.full_name || u.email || 'Member';
      var label = name + (u.email && u.full_name ? ' · ' + u.email : '');
      return '<option value="' + escapeHtml(u.id) + '">' + escapeHtml(label) + '</option>';
    }).join('');
    planSelect.innerHTML = '<option value="">Select a plan</option>' + pageData.plans.map(function (p) {
      return '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.name) +
        ' · General min ' + usd(p.min_amount) + '</option>';
    }).join('');
    userSelect.addEventListener('change', updatePlanHint);
    planSelect.addEventListener('change', updatePlanHint);
    if (pageData.users.length) userSelect.value = pageData.users[0].id;
    if (pageData.plans.length) planSelect.value = pageData.plans[0].id;
    updatePlanHint();
    renderOverrides();
    if (!pageData.users.length || !pageData.plans.length) {
      var hint = document.getElementById('zc-upm-general-hint');
      if (hint) hint.textContent = !pageData.users.length ? 'No member accounts were found.' : 'No active paid plans are available.';
    }
  }

  window.zcEditUserPlanMinimum = function (userId, planId) {
    var userSelect = document.getElementById('zc-upm-user');
    var planSelect = document.getElementById('zc-upm-plan');
    if (!userSelect || !planSelect) return;
    userSelect.value = userId;
    planSelect.value = planId;
    updatePlanHint();
    var amount = document.getElementById('zc-upm-amount');
    if (amount) amount.focus();
    var top = document.getElementById('zc-upm-amount');
    if (top) top.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  window.zcSaveUserPlanMinimum = async function () {
    if (!isAdmin()) return notify('Administrator access required.', true);
    var userId = document.getElementById('zc-upm-user') && document.getElementById('zc-upm-user').value;
    var planId = document.getElementById('zc-upm-plan') && document.getElementById('zc-upm-plan').value;
    var amount = Number(document.getElementById('zc-upm-amount') && document.getElementById('zc-upm-amount').value);
    var plan = selectedPlan();
    if (!userId || !planId || !plan) return notify('Choose a member and a plan first.', true);
    if (!Number.isFinite(amount) || amount <= 0 || amount > Number(plan.max_amount)) {
      return notify('Enter a custom minimum above zero and no higher than the plan maximum.', true);
    }
    var button = document.getElementById('zc-upm-save');
    if (button) { button.disabled = true; button.textContent = 'Saving…'; }
    try {
      var result = await db.rpc('admin_set_user_plan_minimum', {
        p_user_id: userId,
        p_plan_id: planId,
        p_minimum_amount: amount
      });
      if (result.error) throw result.error;
      notify('Custom plan minimum saved. Other members keep the general plan minimum.');
      await openPage();
      if (typeof window.zcApplyUserPlanMinimums === 'function' &&
          typeof currentUser !== 'undefined' && currentUser && currentUser.id === userId) {
        await window.zcApplyUserPlanMinimums();
      }
    } catch (error) {
      notify('Could not save the custom minimum: ' + (error.message || 'Please retry.'), true);
    } finally {
      var current = document.getElementById('zc-upm-save');
      if (current) { current.disabled = false; current.textContent = 'Save minimum'; }
    }
  };

  window.zcRemoveUserPlanMinimum = async function (userId, planId) {
    if (!isAdmin()) return notify('Administrator access required.', true);
    if (!window.confirm('Remove this member’s custom minimum and restore the general plan minimum?')) return;
    try {
      var result = await db.rpc('admin_clear_user_plan_minimum', {
        p_user_id: userId,
        p_plan_id: planId
      });
      if (result.error) throw result.error;
      notify('Custom minimum removed. The member now uses the general plan minimum.');
      await openPage();
      if (typeof window.zcApplyUserPlanMinimums === 'function' &&
          typeof currentUser !== 'undefined' && currentUser && currentUser.id === userId) {
        await window.zcApplyUserPlanMinimums();
      }
    } catch (error) {
      notify('Could not remove the custom minimum: ' + (error.message || 'Please retry.'), true);
    }
  };

  window.zcClearSelectedUserPlanMinimum = async function () {
    var userId = document.getElementById('zc-upm-user') && document.getElementById('zc-upm-user').value;
    var planId = document.getElementById('zc-upm-plan') && document.getElementById('zc-upm-plan').value;
    var override = selectedOverride();
    if (!userId || !planId || !override) return notify('There is no custom minimum to remove for this selection.', true);
    await window.zcRemoveUserPlanMinimum(userId, planId);
  };

  var previousOpen = window.zcOpenAdminSection;
  window.zcOpenAdminSection = async function (id) {
    if (id !== SECTION) {
      return typeof previousOpen === 'function'
        ? previousOpen.apply(this, arguments)
        : undefined;
    }
    if (!isAdmin()) return notify('Administrator access required.', true);
    ensureMenuItem();
    document.querySelectorAll('[data-zc-admin-section]').forEach(function (button) {
      button.classList.toggle('active', button.getAttribute('data-zc-admin-section') === SECTION);
    });
    if (typeof window.closeDrawer === 'function') window.closeDrawer();
    return openPage().catch(function (error) {
      console.error('User Plan Minimums section failed:', error);
      var root = document.getElementById('app-content');
      if (root) root.innerHTML = pageHeader() +
        '<section class="card panel"><h3>Could not load user plan minimums</h3>' +
        '<p class="muted">' + escapeHtml(error.message || 'Please retry.') + '</p>' +
        '<button type="button" class="btn primary" onclick="zcOpenAdminSection(\'' + SECTION + '\')">Retry</button></section>';
      notify('Could not load User Plan Minimums: ' + (error.message || 'Please retry.'), true);
    });
  };

  // Keep each signed-in member's custom minimum in the plan cards/calculator.
  function redrawPlanCards() {
    if (typeof gfPlans === 'undefined' || !Array.isArray(gfPlans)) return;
    [['public-plan-cards', 'pub'], ['dash-cards', 'dash']].forEach(function (entry) {
      var container = document.getElementById(entry[0]);
      if (container && typeof window.gfCard === 'function') {
        container.innerHTML = gfPlans.length
          ? gfPlans.map(function (plan) { return window.gfCard(plan, entry[1]); }).join('')
          : '<div class="empty card">No active plans are available.</div>';
        if (window.lucide && typeof window.lucide.createIcons === 'function') {
          window.lucide.createIcons({ root: container });
        }
      }
    });
    if (typeof window.gfFill === 'function') {
      if (document.getElementById('pub-select')) window.gfFill('pub');
      if (document.getElementById('dash-select')) window.gfFill('dash');
    }
  }

  function restoreGeneralMinimums() {
    if (typeof gfPlans === 'undefined' || !Array.isArray(gfPlans)) return;
    gfPlans.forEach(function (plan) {
      if (typeof plan._zcGeneralMinimum === 'undefined') {
        plan._zcGeneralMinimum = Number(plan.min_amount);
      }
      plan.min_amount = Number(plan._zcGeneralMinimum);
      delete plan._zcUserMinimumOverride;
    });
  }

  async function applyMemberMinimums() {
    if (typeof gfPlans === 'undefined' || !Array.isArray(gfPlans)) return;
    restoreGeneralMinimums();
    if (typeof currentUser === 'undefined' || !currentUser || !currentUser.id ||
        typeof db === 'undefined' || !db) {
      redrawPlanCards();
      return;
    }
    try {
      var result = await db.from('user_plan_minimums').select('plan_id,minimum_amount')
        .eq('user_id', currentUser.id);
      if (result.error) throw result.error;
      var map = new Map((result.data || []).map(function (row) {
        return [row.plan_id, Number(row.minimum_amount)];
      }));
      gfPlans.forEach(function (plan) {
        var customMinimum = map.get(plan.id);
        if (Number.isFinite(customMinimum) && customMinimum > 0 &&
            customMinimum <= Number(plan.max_amount)) {
          plan.min_amount = customMinimum;
          plan._zcUserMinimumOverride = true;
        }
      });
    } catch (error) {
      // The global plan limits remain in place if the migration is not installed yet.
      console.warn('Member-specific plan minimums could not be loaded:', error.message || error);
    }
    redrawPlanCards();
  }
  window.zcApplyUserPlanMinimums = applyMemberMinimums;

  if (typeof window.gfCard === 'function' && !window.gfCard.__zcUserMinimumWrapped) {
    var previousCard = window.gfCard;
    var wrappedCard = function (plan) {
      var html = previousCard.apply(this, arguments);
      if (plan && plan._zcUserMinimumOverride) {
        html = html.replace('Min deposit:', 'Your minimum deposit:');
      }
      return html;
    };
    wrappedCard.__zcUserMinimumWrapped = true;
    window.gfCard = wrappedCard;
  }

  if (typeof window.gfLoadPlans === 'function' && !window.gfLoadPlans.__zcUserMinimumWrapped) {
    var previousLoadPlans = window.gfLoadPlans;
    var wrappedLoadPlans = async function () {
      var result = await previousLoadPlans.apply(this, arguments);
      await applyMemberMinimums();
      return result;
    };
    wrappedLoadPlans.__zcUserMinimumWrapped = true;
    window.gfLoadPlans = wrappedLoadPlans;
  }

  if (typeof window.showApp === 'function' && !window.showApp.__zcUserMinimumWrapped) {
    var previousShowApp = window.showApp;
    var wrappedShowApp = function () {
      var result = previousShowApp.apply(this, arguments);
      applyMemberMinimums().catch(function (error) {
        console.warn('Could not refresh member-specific minimums:', error.message || error);
      });
      return result;
    };
    wrappedShowApp.__zcUserMinimumWrapped = true;
    window.showApp = wrappedShowApp;
  }

  if (typeof window.showPublic === 'function' && !window.showPublic.__zcUserMinimumWrapped) {
    var previousShowPublic = window.showPublic;
    var wrappedShowPublic = function () {
      restoreGeneralMinimums();
      redrawPlanCards();
      return previousShowPublic.apply(this, arguments);
    };
    wrappedShowPublic.__zcUserMinimumWrapped = true;
    window.showPublic = wrappedShowPublic;
  }

  ensureMenuItem();
  if (document.body && window.MutationObserver) {
    new MutationObserver(ensureMenuItem).observe(document.body, { childList: true, subtree: true });
  }
})();

/* Load the shared running-edge repair after the page's legacy plan styles/controllers. */
(function(){
  var s=document.createElement('script');
  s.src='js/plan-running-edge-repair.js?v=1';
  s.async=false;
  document.head.appendChild(s);
})();
