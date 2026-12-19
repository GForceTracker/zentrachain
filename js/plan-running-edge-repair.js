(function(){
  'use strict';
  if(window.__zcPlanRunningEdgeControllerV1)return;
  window.__zcPlanRunningEdgeControllerV1=true;
  var css = \`
@property --zc-zentra-edge-angle{syntax:"<angle>";inherits:false;initial-value:0deg}
#public-plan-cards>.gf-plan-compact-card,#dash-cards>.gf-plan-compact-card{position:relative!important;isolation:isolate!important}
#public-plan-cards>.gf-plan-compact-card::after,#dash-cards>.gf-plan-compact-card::after{
 content:""!important;position:absolute!important;inset:-1px!important;z-index:20!important;pointer-events:none!important;border-radius:inherit!important;padding:3px!important;
 background:conic-gradient(from var(--zc-zentra-edge-angle,0deg),transparent 0deg,transparent 218deg,color-mix(in srgb,var(--green) 30%,transparent) 242deg,var(--green) 263deg,var(--mint) 280deg,#fff 287deg,var(--mint) 295deg,var(--green) 311deg,color-mix(in srgb,var(--green) 30%,transparent) 330deg,transparent 350deg,transparent 360deg)!important;
 -webkit-mask:linear-gradient(#fff 0 0) content-box,linear-gradient(#fff 0 0)!important;-webkit-mask-composite:xor!important;mask-composite:exclude!important;opacity:0!important;animation:none!important;transition:opacity .18s ease!important
}
#public-plan-cards>.gf-plan-compact-card.zc-edge-running-active::after,#dash-cards>.gf-plan-compact-card.zc-edge-running-active::after{opacity:1!important;animation:zcZentraPlanEdgeOrbit 2.6s linear infinite!important}
@keyframes zcZentraPlanEdgeOrbit{to{--zc-zentra-edge-angle:360deg}}
#public-plan-cards .gf-plan-artwork .zc-plan-flow-line path,#dash-cards .gf-plan-artwork .zc-plan-flow-line path,
#public-plan-cards .gf-plan-artwork .zc-plan-edge-v9 path,#dash-cards .gf-plan-artwork .zc-plan-edge-v9 path,
#public-plan-cards .gf-plan-artwork .zc-plan-carve-divider .zc-plan-carve-stroke,#dash-cards .gf-plan-artwork .zc-plan-carve-divider .zc-plan-carve-stroke{
 stroke-dasharray:46 20 9 20!important;stroke-dashoffset:0!important;animation:zcZentraPlanContourRun 3.2s linear infinite!important;will-change:stroke-dashoffset
}
@keyframes zcZentraPlanContourRun{to{stroke-dashoffset:-190}}
@media(hover:hover) and (pointer:fine){#public-plan-cards>.gf-plan-compact-card:hover::after,#dash-cards>.gf-plan-compact-card:hover::after{opacity:1!important;animation:zcZentraPlanEdgeOrbit 2.6s linear infinite!important}}
@media(prefers-reduced-motion:reduce){
 #public-plan-cards>.gf-plan-compact-card.zc-edge-running-active::after,#dash-cards>.gf-plan-compact-card.zc-edge-running-active::after,
 #public-plan-cards .gf-plan-artwork .zc-plan-flow-line path,#dash-cards .gf-plan-artwork .zc-plan-flow-line path,
 #public-plan-cards .gf-plan-artwork .zc-plan-edge-v9 path,#dash-cards .gf-plan-artwork .zc-plan-edge-v9 path,
 #public-plan-cards .gf-plan-artwork .zc-plan-carve-divider .zc-plan-carve-stroke,#dash-cards .gf-plan-artwork .zc-plan-carve-divider .zc-plan-carve-stroke{animation-duration:3.2s!important;animation-iteration-count:infinite!important}
}\`;
  var style=document.createElement('style');style.id='zc-plan-running-edge-repair-v1';style.textContent=css;document.head.appendChild(style);
  var rails=new WeakSet();
  var raf=window.requestAnimationFrame?window.requestAnimationFrame.bind(window):function(fn){return setTimeout(fn,16)};
  function getCards(rail){return Array.prototype.filter.call(rail.children,function(node){return node.classList&&node.classList.contains('gf-plan-compact-card')})}
  function attach(rail){
    if(!rail||rails.has(rail))return;rails.add(rail);
    var frame=0;
    function update(){
      frame=0;var list=getCards(rail),active=null,best=Infinity;
      if(!document.hidden&&list.length){
        var rr=rail.getBoundingClientRect(),horizontal=rail.id==='public-plan-cards';
        if(rr.width>0&&rr.height>0&&rr.bottom>0&&rr.top<window.innerHeight){
          var center=horizontal?rr.left+rail.clientLeft+rail.clientWidth/2:Math.max(0,Math.min(window.innerHeight,rr.top+rr.height/2));
          list.forEach(function(card){
            var r=card.getBoundingClientRect();
            var visible=horizontal?r.right>rr.left&&r.left<rr.right&&r.bottom>0&&r.top<window.innerHeight:r.bottom>0&&r.top<window.innerHeight;
            if(!visible||r.width<=0||r.height<=0)return;
            var d=horizontal?Math.abs((r.left+r.right)/2-center):Math.abs((r.top+r.bottom)/2-center);
            if(d<best){best=d;active=card}
          });
        }
      }
      list.forEach(function(card){card.classList.toggle('zc-edge-running-active',card===active)});
    }
    function schedule(){if(!frame)frame=raf(update)}
    rail.addEventListener('scroll',schedule,{passive:true});window.addEventListener('scroll',schedule,{passive:true,capture:true});
    window.addEventListener('resize',schedule,{passive:true});window.addEventListener('orientationchange',schedule,{passive:true});
    document.addEventListener('visibilitychange',schedule);
    if(window.ResizeObserver){var ro=new ResizeObserver(schedule);ro.observe(rail)}
    new MutationObserver(schedule).observe(rail,{childList:true,subtree:true});schedule();window.addEventListener('load',schedule,{once:true});
  }
  function scan(){var v=document.getElementById('public-plan-cards'),m=document.getElementById('dash-cards');if(v)attach(v);if(m)attach(m)}
  function init(){scan();if(window.MutationObserver)new MutationObserver(scan).observe(document.body,{childList:true,subtree:true});window.addEventListener('load',scan,{once:true})}
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();