const fs = require('node:fs');
const path = require('node:path');

// Visitor plan rail behaviour (see visitor-plan-patch.js). If the patch file is
// ever missing, the page still serves unchanged instead of failing.
let applyVisitorPlanPatch = html => html;
try {
  applyVisitorPlanPatch = require('./visitor-plan-patch').applyVisitorPlanPatch;
} catch (error) {
  console.error('ZentraChain visitor plan patch could not be loaded:', error);
}

function loadSiteHtml() {
  const candidates = [
    path.join(__dirname, '..', 'site.html'),
    path.join(process.cwd(), 'site.html'),
    path.join(process.cwd(), 'src', 'site.html')
  ];
  for (const candidate of candidates) {
    try {
      return fs.readFileSync(candidate, 'utf8');
    } catch (_) {
      // Try the next deployment-root candidate.
    }
  }
  throw new Error('The deployed visitor page file could not be found.');
}

function applyBrandMetadata(html, req) {
  const forwardedHost = req.headers['x-forwarded-host'] || req.headers.host || 'zentrachain.vercel.app';
  const requestedHost = String(forwardedHost).split(',')[0].trim().toLowerCase();
  const host = /^[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(requestedHost)
    ? requestedHost
    : 'zentrachain.vercel.app';
  const origin = 'https://' + host;
  const iconTags = [
    '<link rel="icon" type="image/png" sizes="32x32" href="/api/favicon?size=32">',
    '<link rel="icon" type="image/png" sizes="192x192" href="/api/favicon">',
    '<link rel="apple-touch-icon" sizes="180x180" href="/api/favicon?size=180">',
    '<link rel="icon" type="image/svg+xml" href="/favicon.svg">'
  ].join('\n');
  const socialTags = [
    '<link rel="canonical" href="' + origin + '/">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="ZentraChain">',
    '<meta property="og:url" content="' + origin + '/">',
    '<meta property="og:title" content="ZentraChain | Digital Asset Platform">',
    '<meta property="og:description" content="ZentraChain digital asset account portal, market information and transaction management.">',
    '<meta property="og:image" content="' + origin + '/api/og-image">',
    '<meta property="og:image:secure_url" content="' + origin + '/api/og-image">',
    '<meta property="og:image:type" content="image/png">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="ZentraChain — Digital Asset Platform">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:title" content="ZentraChain | Digital Asset Platform">',
    '<meta name="twitter:description" content="ZentraChain digital asset account portal, market information and transaction management.">',
    '<meta name="twitter:image" content="' + origin + '/api/og-image">'
  ].join('\n');
  let result = String(html);
  result = result.replace(/<link\s+rel=["'](?:icon|shortcut icon|apple-touch-icon)["'][^>]*>/gi, '');
  result = result.replace(/<link\s+rel=["']canonical["'][^>]*>/gi, '');
  result = result.replace(/<meta\s+(?:property|name)=["'](?:og:[^"']+|twitter:[^"']+)["'][^>]*>/gi, '');
  return result.replace(/<\/head>/i, iconTags + '\n' + socialTags + '\n</head>');
}

function addBuildVersionWatcher(html) {
  const buildVersion = String(
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.VERCEL_DEPLOYMENT_ID ||
    'development'
  );
  const embeddedVersion = JSON.stringify(buildVersion);
  const watcher = `<script id="zc-build-auto-update">
window.__ZC_BUILD_VERSION__=${embeddedVersion};
(function(){
  'use strict';
  var current=window.__ZC_BUILD_VERSION__;
  if(!current||typeof window.fetch!=='function')return;
  var pending=false;
  var pendingAt=0;
  var lastActivity=Date.now();
  var banner=null;

  ['pointerdown','keydown','input','change','touchstart'].forEach(function(name){
    window.addEventListener(name,function(){lastActivity=Date.now();},true);
  });

  function editorFocused(){
    var active=document.activeElement;
    return !!(active&&active.matches&&active.matches('input,textarea,select,[contenteditable="true"]'));
  }

  function dialogOpen(){
    var items=document.querySelectorAll('[role="dialog"],[aria-modal="true"],.modal:not(.hidden),.modal-overlay:not(.hidden),#zc-wallet-verification-modal');
    for(var i=0;i<items.length;i++){
      var item=items[i];
      if(!item.getClientRects().length)continue;
      var style=window.getComputedStyle(item);
      if(style.display!=='none'&&style.visibility!=='hidden'&&Number(style.opacity||1)>0)return true;
    }
    return false;
  }

  function showUpdateNotice(){
    if(banner||!document.body)return;
    banner=document.createElement('div');
    banner.id='zc-build-update-notice';
    banner.textContent='A ZentraChain update is ready. Finish your current action and this page will update automatically.';
    banner.style.cssText='position:fixed;z-index:2147483000;left:12px;right:12px;bottom:12px;max-width:560px;margin:auto;padding:12px 16px;border:1px solid rgba(155,232,197,.35);border-radius:12px;background:#092218;color:#effaf4;box-shadow:0 10px 36px rgba(0,0,0,.35);font:13px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;text-align:center';
    document.body.appendChild(banner);
  }

  function attemptReload(){
    if(!pending||document.visibilityState==='hidden')return;
    if(editorFocused()||dialogOpen()||Date.now()-lastActivity<3500){
      if(Date.now()-pendingAt>12000)showUpdateNotice();
      return;
    }
    pending=false;
    window.location.reload();
  }

  async function checkVersion(){
    if(document.visibilityState==='hidden')return;
    try{
      var response=await window.fetch('/api/version?check='+Date.now(),{
        method:'GET',
        cache:'no-store',
        credentials:'same-origin',
        headers:{'Cache-Control':'no-cache','Pragma':'no-cache'}
      });
      if(!response.ok)return;
      var data=await response.json();
      if(data&&data.commit&&data.commit!==current){
        if(!pending){pending=true;pendingAt=Date.now();}
        attemptReload();
      }
    }catch(_){}
  }

  window.setInterval(checkVersion,15000);
  window.setInterval(attemptReload,1200);
  window.addEventListener('focus',function(){checkVersion();attemptReload();});
  document.addEventListener('visibilitychange',function(){
    if(!document.hidden){checkVersion();attemptReload();}
  });
  window.setTimeout(checkVersion,4000);
})();
</script>`;
  return String(html).replace(/<\\/head>/i, watcher + '\\n</head>');
}

module.exports = (req, res) => {
  try {
    const html = addBuildVersionWatcher(
      applyBrandMetadata(applyVisitorPlanPatch(loadSiteHtml()), req)
    );
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    res.setHeader('CDN-Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.statusCode = 200;
    res.end(html);
  } catch (error) {
    console.error('ZentraChain visitor page failed to load:', error);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    res.end('The ZentraChain visitor page is temporarily unavailable.');
  }
};