(() => {
  if (window.__zcLanguagePickerV1) return;
  window.__zcLanguagePickerV1 = true;

  const STORAGE_KEY = "zc-language-choice";
  const CACHE_KEY = "zc-language-translation-cache-offline-v8";
  const PACK_VERSION = "offline-pack-v12";
  let activePack = {lang:"en",translations:{}};
  const languages = [
    ["en","English","🇬🇧"],["zh","Chinese (Simplified)","🇨🇳"],["hi","Hindi","🇮🇳"],["es","Spanish","🇪🇸"],["ar","Arabic","🇸🇦"],
    ["fr","French","🇫🇷"],["bn","Bengali","🇧🇩"],["pt","Portuguese","🇧🇷"],["ru","Russian","🇷🇺"],["ur","Urdu","🇵🇰"],
    ["id","Indonesian","🇮🇩"],["de","German","🇩🇪"],["ja","Japanese","🇯🇵"],["sw","Swahili","🇰🇪"],["ko","Korean","🇰🇷"],
    ["tr","Turkish","🇹🇷"],["vi","Vietnamese","🇻🇳"],["fa","Persian","🇮🇷"],["it","Italian","🇮🇹"],["nl","Dutch","🇳🇱"],
    ["pl","Polish","🇵🇱"],["th","Thai","🇹🇭"],["ms","Malay","🇲🇾"],["uk","Ukrainian","🇺🇦"],["el","Greek","🇬🇷"],
    ["ro","Romanian","🇷🇴"],["sv","Swedish","🇸🇪"],["cs","Czech","🇨🇿"],["he","Hebrew","🇮🇱"],["ta","Tamil","🇮🇳"]
  ];
  const languageMap = new Map(languages.map(item => [item[0], item]));
  const originalText = new Map();
  const lastText = new Map();
  const originalAttrs = new Map();
  const lastAttrs = new Map();
  let chosen = "auto";
  let activeLanguage = "en";
  let generation = 0;
  let busy = false;
  let pending = false;
  let observer = null;
  let cache = {};
  try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}") || {}; } catch (_) { cache = {}; }

  function browserLanguage() {
    const candidates = Array.isArray(navigator.languages) && navigator.languages.length ? navigator.languages : [navigator.language || "en"];
    for (const candidate of candidates) {
      const code = String(candidate || "en").toLowerCase().split("-")[0];
      if (languageMap.has(code)) return code;
    }
    return "en";
  }
  function readChoice() {
    try {
      const value = localStorage.getItem(STORAGE_KEY);
      return value === "auto" || languageMap.has(value) ? value : "auto";
    } catch (_) { return "auto"; }
  }
  function getLanguage() { return chosen === "auto" ? browserLanguage() : chosen; }
  function selectedInfo() { return languageMap.get(getLanguage()) || languageMap.get("en"); }
  // Avoid emitting DOM mutations when the displayed language controls
  // already have the requested text. startObserver() watches the whole body
  // and calls addControls() after DOM changes; unconditional textContent
  // assignments here would otherwise retrigger that observer indefinitely.
  function setTextIfChanged(element, value) {
    if (element && element.textContent !== value) element.textContent = value;
  }

  function setControls() {
    const info = selectedInfo();
    const code = info[0].toUpperCase();
    const flag = chosen === "auto" ? "🌐" : info[2];
    const visitorFlag = document.getElementById("zc-language-visitor-flag");
    const visitorCode = document.getElementById("zc-language-visitor-code");
    const menuFlag = document.getElementById("zc-language-menu-flag");
    const menuCode = document.getElementById("zc-language-menu-current");
    setTextIfChanged(visitorFlag, flag);
    setTextIfChanged(visitorCode, code);
    setTextIfChanged(menuFlag, flag);
    setTextIfChanged(menuCode, code);
    const language = getLanguage();
    if (document.documentElement.lang !== language) {
      document.documentElement.lang = language;
    }
    const direction = ["ar","ur","fa","he"].includes(language) ? "rtl" : "ltr";
    if (document.documentElement.dir !== direction) {
      document.documentElement.dir = direction;
    }
  }
  function normalizeSourceText(value) {
    return String(value == null ? "" : value)
      .normalize("NFKC")
      .replace(/[\u2018\u2019\u201B]/g,"'")
      .replace(/[\u201C\u201D]/g,'"')
      .replace(/[\u2010-\u2015]/g,"-")
      .replace(/\u00a0/g," ")
      .replace(/^[^\p{L}\p{N}]+/u,"")
      .replace(/\s+/g," ")
      .trim()
      .toLocaleLowerCase("en");
  }
  function cacheId(lang, text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return lang + ":" + (hash >>> 0).toString(36) + ":" + text.length;
  }
  function saveCache() {
    try {
      const keys = Object.keys(cache);
      if (keys.length > 650) keys.slice(0, keys.length - 650).forEach(key => delete cache[key]);
      localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
    } catch (_) {}
  }
  function excluded(element) {
    if (!element || element.nodeType !== 1) return false;
    return !!element.closest("script,style,noscript,svg,canvas,code,pre,textarea,input,select,option,[contenteditable='true'],[data-zc-no-translate],.zc-language-trigger,#zc-language-modal,#zc-community-modal,#zc-community-message-menu");
  }
  function shouldTranslate(value) {
    const text = String(value || "").trim();
    if (!text || text.length > 700 || !/[A-Za-z]/.test(text)) return false;
    if (/^(https?:\/\/|www\.)/i.test(text) || /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/.test(text)) return false;
    if (/^(0x)?[a-f0-9]{30,}$/i.test(text.replace(/\s/g, ""))) return false;
    const compactCode = text.replace(/\s+/g,"");
    if (/^[A-Z0-9]{2,10}\/[A-Z0-9]{2,10}$/.test(compactCode)) return false;
    if (text.length < 2) return false;
    return true;
  }
  function collect() {
    const items = [];
    const root = document.body;
    if (!root) return items;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || excluded(parent)) return NodeFilter.FILTER_REJECT;
        const current = node.nodeValue || "";
        if (!shouldTranslate(current)) return NodeFilter.FILTER_REJECT;
        if (originalText.has(node) && lastText.get(node) === current) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let node;
    while ((node = walker.nextNode())) {
      const current = node.nodeValue || "";
      if (!originalText.has(node) || lastText.has(node) && lastText.get(node) !== current) originalText.set(node, current);
      const base = originalText.get(node);
      if (shouldTranslate(base)) items.push({kind:"text",node,source:base});
    }
    const nodes = root.querySelectorAll("input[placeholder],textarea[placeholder],button[title],a[title],[aria-label],[alt]");
    nodes.forEach(element => {
      if (excluded(element.parentElement)) return;
      ["placeholder","title","aria-label","alt"].forEach(attr => {
        if (!element.hasAttribute(attr)) return;
        const current = element.getAttribute(attr) || "";
        if (!shouldTranslate(current)) return;
        let map = originalAttrs.get(element);
        if (!map) { map = {}; originalAttrs.set(element,map); }
        const last = lastAttrs.get(element) || {};
        if (!(attr in map) || attr in last && last[attr] !== current) map[attr] = current;
        if (last[attr] === current) return;
        if (shouldTranslate(map[attr])) items.push({kind:"attr",element,attr,source:map[attr]});
      });
    });
    return items;
  }
  function restoreAll() {
    originalText.forEach((value,node) => {
      if (node && node.isConnected && node.nodeValue !== value) node.nodeValue = value;
    });
    lastText.clear();
    originalAttrs.forEach((attrs,element) => {
      if (!element || !element.isConnected) return;
      Object.keys(attrs).forEach(attr => {
        if (element.getAttribute(attr) !== attrs[attr]) element.setAttribute(attr,attrs[attr]);
      });
    });
    lastAttrs.clear();
  }
  async function loadLanguagePack(target) {
    if (target === "en") {
      activePack = {lang:"en",translations:{}};
      return activePack;
    }
    if (activePack.lang === target && activePack.translations && Object.keys(activePack.translations).length) return activePack;
    const storageKey = "zc-language-pack:" + target + ":" + PACK_VERSION;
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.language === target && parsed.version === 1 && parsed.translations && typeof parsed.translations === "object") {
          activePack = {lang:target,translations:parsed.translations};
          return activePack;
        }
      }
    } catch (_) {}

    // Fetch all small static packs together so the first language switch does
    // not wait through five sequential network round trips.
    const layers = [
      {folder:"language-packs",label:"base"},
      {folder:"language-packs-extra",label:"landing-page"},
      {folder:"language-packs-extra2",label:"account"},
      {folder:"language-packs-extra3",label:"admin"},
      {folder:"language-packs-extra4",label:"community"},
      {folder:"language-packs-extra5",label:"faq"},
      {folder:"language-packs-extra6",label:"core-pages",file:"all.json",multi:true}
    ];
    const loadedPacks = await Promise.all(layers.map(async layer => {
      let response;
      try {
        response = await fetch("/js/" + layer.folder + "/" + (layer.file || (encodeURIComponent(target) + ".json")), {
          method:"GET",
          credentials:"same-origin",
          cache:"force-cache",
          headers:{Accept:"application/json"}
        });
      } catch (_) {
        throw new Error("The " + layer.label + " " + target + " language pack could not be reached. Check your connection and try again.");
      }
      if (!response.ok) throw new Error("The " + layer.label + " " + target + " language pack could not be loaded (HTTP " + response.status + ").");
      let pack;
      try { pack = await response.json(); }
      catch (_) { throw new Error("The " + layer.label + " " + target + " language pack is not valid JSON."); }
      if (layer.multi) {
        const selected = pack && pack.version === 1 && pack.languages && pack.languages[target];
        if (!selected || typeof selected !== "object") {
          throw new Error("The " + layer.label + " " + target + " language pack is invalid. Please refresh and try again.");
        }
        pack = {language:target,version:1,translations:selected};
      }
      if (!pack || pack.language !== target || pack.version !== 1 || !pack.translations || typeof pack.translations !== "object") {
        throw new Error("The " + layer.label + " " + target + " language pack is invalid. Please refresh and try again.");
      }
      return pack;
    }));

    const mergedTranslations = Object.assign({},...loadedPacks.map(pack => pack.translations));
    const pack = {
      version:1,
      language:target,
      name:loadedPacks[0].name || target,
      translations:mergedTranslations
    };
    activePack = {lang:target,translations:mergedTranslations};
    try { localStorage.setItem(storageKey,JSON.stringify(pack)); } catch (_) {}
    return activePack;
  }
  async function requestSharedTranslation(texts,sourceLang,targetLang) {
    await loadLanguagePack(targetLang);
    const dictionary = activePack.translations || {};
    const normalizedDictionary = new Map();
    const prefixCandidates = [];
    Object.entries(dictionary).forEach(([source,translated]) => {
      const key = normalizeSourceText(source);
      if (key && !normalizedDictionary.has(key)) normalizedDictionary.set(key,translated);
      // Only long, complete English phrases are eligible for a dynamic suffix.
      // This prevents generic words such as "Plan" or "Account" matching unrelated text.
      if (key.length >= 22 && key.length === source.length && typeof translated === "string" && translated) {
        prefixCandidates.push({source,key,translated});
      }
    });
    prefixCandidates.sort((a,b)=>b.key.length-a.key.length);
    const translations = [];
    const failedIndexes = new Set();
    texts.forEach((value,index) => {
      const original = String(value == null ? "" : value);
      const trimmed = original.trim();
      const exact = Object.prototype.hasOwnProperty.call(dictionary,trimmed) ? dictionary[trimmed] : null;
      let translated = typeof exact === "string" && exact
        ? exact
        : normalizedDictionary.get(normalizeSourceText(trimmed));
      let appendedText = "";
      if (!translated) {
        const icon = (trimmed.match(/^[^\p{L}\p{N}]*/u) || [""])[0];
        const content = trimmed.slice(icon.length);
        const normalizedContent = normalizeSourceText(content);
        for (const candidate of prefixCandidates) {
          if (!normalizedContent.startsWith(candidate.key) || content.length <= candidate.source.length) continue;
          const remainder = content.slice(candidate.source.length);
          if (!/^[\s:·,;.!?—-]/u.test(remainder)) continue;
          translated = candidate.translated;
          appendedText = remainder;
          break;
        }
      }
      if (typeof translated === "string" && translated) {
        const leading = (original.match(/^\s*/) || [""])[0];
        const trailing = (original.match(/\s*$/) || [""])[0];
        const iconPrefix = (original.match(/^[^\p{L}\p{N}]*/u) || [""])[0];
        let finalText = translated + appendedText;
        if (original.trim() === original.trim().toLocaleUpperCase("en") && /[A-Z]/.test(original)) {
          try { finalText = finalText.toLocaleUpperCase(targetLang); } catch (_) {}
        }
        translations[index] = leading + iconPrefix + finalText + trailing;
      } else {
        translations[index] = original;
        failedIndexes.add(index);
      }
    });
    return {translations,failedIndexes,cacheHits:0};
  }
  window.zcTranslateBatch = requestSharedTranslation;
  window.zcTranslateText = async function(text,sourceLang,targetLang) {
    const value = String(text == null ? "" : text);
    if (!value.trim()) return value;
    if (sourceLang && sourceLang !== "auto" && sourceLang !== "autodetect" && sourceLang === targetLang) return value;
    const result = await requestSharedTranslation([value],sourceLang,targetLang);
    if (result.failedIndexes.has(0)) throw new Error("This text is not included in the saved language pack yet.");
    return result.translations[0];
  };

  async function translateTexts(target,texts,token) {
    const result = new Array(texts.length);
    const failedIndexes = new Set();
    const missing = [];
    texts.forEach((text,index) => {
      const key = cacheId(target,text);
      if (cache[key]) result[index] = cache[key];
      else missing.push({index,text,key});
    });
    for (let cursor=0; cursor<missing.length;) {
      if (token !== generation) throw new Error("Translation changed.");
      const batch = [];
      let total = 0;
      while (cursor < missing.length && batch.length < 10) {
        const item = missing[cursor];
        if (batch.length && total + item.text.length > 5000) break;
        batch.push(item);
        total += item.text.length;
        cursor++;
      }
      try {
        const response = await requestSharedTranslation(batch.map(item => item.text),"auto",target);
        response.failedIndexes.forEach(index => {
          if (batch[index]) failedIndexes.add(batch[index].index);
        });
        batch.forEach((item,index) => {
          result[item.index] = response.translations[index];
          if (!response.failedIndexes.has(index)) cache[item.key] = response.translations[index];
        });
        saveCache();
      } catch (error) {
        console.warn("ZentraChain shared Google translation unavailable:",error);
        batch.forEach(item => {
          result[item.index] = item.text;
          failedIndexes.add(item.index);
        });
      }
    }
    return {translations:result,failedIndexes};
  }
  async function applyTranslation() {
    if (busy) {
      await new Promise(resolve => {
        const waitForCurrentRun = () => busy ? setTimeout(waitForCurrentRun,80) : resolve();
        waitForCurrentRun();
      });
      return applyTranslation();
    }
    const target = getLanguage();
    const token = generation;
    if (target === "en") {
      restoreAll();
      activeLanguage = "en";
      setControls();
      return {ok:true,failedCount:0,error:""};
    }
    busy = true;
    try {
      await loadLanguagePack(target);
      const items = collect();
      const unique = [];
      const indexMap = [];
      const seen = new Map();
      items.forEach(item => {
        if (!seen.has(item.source)) {
          seen.set(item.source,unique.length);
          unique.push(item.source);
        }
        indexMap.push(seen.get(item.source));
      });
      if (!unique.length) {
        if (activeLanguage === target) return {ok:true,failedCount:0,error:""};
        throw new Error("No page text was found to translate. Please try again.");
      }
      const translated = await translateTexts(target,unique,token);
      if (token !== generation || target !== getLanguage()) {
        return {ok:false,failedCount:0,error:"The language selection changed. Please select it again."};
      }
      let appliedCount = 0;
      items.forEach((item,index) => {
        const sourceIndex = indexMap[index];
        if (translated.failedIndexes.has(sourceIndex)) return;
        const value = translated.translations[sourceIndex];
        if (item.kind === "text") {
          item.node.nodeValue = value;
          lastText.set(item.node,value);
        } else {
          item.element.setAttribute(item.attr,value);
          let values = lastAttrs.get(item.element);
          if (!values) { values = {}; lastAttrs.set(item.element,values); }
          values[item.attr] = value;
        }
        appliedCount++;
      });
      const failedCount = translated.failedIndexes.size;
      activeLanguage = target;
      setControls();
      updateSelectedRows();
      return {ok:true,failedCount,error:""};
    } catch (error) {
      const detail = error && error.message ? String(error.message) : "Please try again.";
      if (token === generation) showStatus("Translation failed. " + detail);
      console.warn("ZentraChain language translation:",error);
      return {ok:false,failedCount:0,error:detail};
    } finally {
      busy = false;
      if (pending) { pending = false; scheduleTranslation(80); }
    }
  }
  let scheduleTimer = null;
  function scheduleTranslation(delay) {
    if (scheduleTimer) clearTimeout(scheduleTimer);
    scheduleTimer = setTimeout(() => { scheduleTimer = null; applyTranslation(); }, delay == null ? 350 : delay);
  }
  function showStatus(message) {
    const status = document.getElementById("zc-language-status");
    if (status) status.textContent = message;
  }
  function showAppliedNotice(message) {
    let notice = document.getElementById("zc-language-applied-notice");
    if (!notice) {
      notice = document.createElement("div");
      notice.id = "zc-language-applied-notice";
      notice.setAttribute("role","status");
      notice.setAttribute("aria-live","polite");
      notice.style.cssText = "position:fixed;top:calc(env(safe-area-inset-top, 0px) + 14px);left:50%;transform:translateX(-50%);z-index:2147483000;width:max-content;max-width:calc(100vw - 28px);box-sizing:border-box;padding:12px 16px;border:1px solid var(--line,#34475a);border-radius:14px;background:var(--panel2,#182532);color:var(--text,#f5f7fa);font-size:12px;font-weight:700;line-height:1.45;text-align:center;box-shadow:0 12px 34px rgba(0,0,0,.32);";
      document.body.appendChild(notice);
    }
    notice.textContent = message;
    if (notice._zcTimer) clearTimeout(notice._zcTimer);
    notice._zcTimer = setTimeout(() => {
      if (notice && notice.isConnected) notice.remove();
    },4500);
  }
  function closePicker() {
    const modal = document.getElementById("zc-language-modal");
    if (modal) modal.classList.remove("open");
    document.body.classList.remove("zc-language-modal-open");
  }
  function updateSelectedRows() {
    const current = chosen;
    document.querySelectorAll("#zc-language-options [data-zc-language]").forEach(button => {
      const code = button.getAttribute("data-zc-language");
      const selected = code === current || code === "auto" && current === "auto";
      button.classList.toggle("selected",selected);
      button.setAttribute("aria-pressed",selected ? "true" : "false");
    });
  }
  function renderRows(query) {
    const list = document.getElementById("zc-language-options");
    if (!list) return;
    const q = String(query || "").trim().toLowerCase();
    const choices = [["auto","Automatic","🌐"],...languages].filter(item => !q || item[0].toLowerCase().includes(q) || item[1].toLowerCase().includes(q) || (item[0] === "auto" && "browser detect".includes(q)));
    list.textContent = "";
    choices.forEach(item => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "zc-language-option";
      button.setAttribute("data-zc-language",item[0]);
      button.setAttribute("aria-pressed",item[0] === chosen ? "true" : "false");
      const flag = document.createElement("span");
      flag.className = "zc-language-option-flag";
      flag.textContent = item[2];
      const label = document.createElement("span");
      label.className = "zc-language-option-name";
      label.textContent = item[0] === "auto" ? "Automatic · Browser language" : item[1];
      const code = document.createElement("small");
      code.textContent = item[0] === "auto" ? "AUTO" : item[0].toUpperCase();
      button.append(flag,label,code);
      button.addEventListener("click",() => chooseLanguage(item[0]));
      list.appendChild(button);
    });
    updateSelectedRows();
    const empty = document.getElementById("zc-language-empty");
    if (empty) empty.hidden = choices.length > 0;
  }
  function ensureModal() {
    if (document.getElementById("zc-language-modal")) return;
    const style = document.createElement("style");
    style.id = "zc-language-picker-styles";
    style.textContent = `
      .zc-language-trigger{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:61px;height:34px;padding:0 9px;border:1px solid var(--line,#34475a);border-radius:11px;background:var(--panel2,#182532);color:var(--text,#f5f7fa);font-size:11px;font-weight:850;letter-spacing:.35px;cursor:pointer;white-space:nowrap;flex:0 0 auto}
      .zc-language-trigger span:first-child{font-size:15px;line-height:1}.zc-language-trigger:focus-visible{outline:2px solid var(--green,#2ed59a);outline-offset:2px}
      .zc-worldmap .section-head{position:relative!important;align-items:flex-start!important}
      .zc-worldmap .section-head>div:first-child{
        position:relative!important;display:block!important;min-width:0;flex:1 1 auto!important;width:100%!important;
      }
      .zc-worldmap .section-head>div:first-child>.eyebrow{max-width:calc(100% - 96px)}
      @property --zc-language-edge-angle{
        syntax:"<angle>";
        inherits:false;
        initial-value:0deg;
      }
      @keyframes zcLanguageEdgeRun{
        to{--zc-language-edge-angle:360deg}
      }
      @keyframes zcLanguageEdgeGlow{
        0%,100%{opacity:.34;filter:drop-shadow(0 0 2px var(--green,#2ed59a))}
        50%{opacity:.9;filter:drop-shadow(0 0 6px var(--green,#2ed59a))}
      }
      #zc-public-language-trigger.zc-visitor-language-trigger{
        position:absolute!important;top:-22px!important;right:0!important;bottom:auto!important;left:auto!important;
        z-index:6;transform:none!important;float:none!important;
        display:inline-flex!important;flex-direction:row!important;flex-wrap:nowrap!important;
        align-items:center!important;justify-content:center!important;gap:5px!important;
        box-sizing:border-box!important;width:76px!important;min-width:76px!important;max-width:76px!important;
        height:36px!important;min-height:36px!important;max-height:36px!important;
        margin:0!important;padding:0 7px!important;
        border:1px solid var(--green,#2ed59a)!important;border-radius:11px!important;
        background:linear-gradient(145deg,var(--panel2,#182532),var(--panel,#111b26))!important;
        color:var(--text,#f5f7fa)!important;
        box-shadow:0 4px 13px rgba(0,0,0,.24),0 0 5px color-mix(in srgb,var(--green,#2ed59a) 32%,transparent),inset 0 1px 0 rgba(255,255,255,.09)!important;
        font-size:10px!important;font-weight:850!important;line-height:1!important;
        letter-spacing:.2px!important;white-space:nowrap!important;
        appearance:none!important;-webkit-appearance:none!important;
        overflow:hidden!important;isolation:isolate!important;
      }
      #zc-public-language-trigger.zc-visitor-language-trigger::before{
        content:"";position:absolute;inset:-1px;padding:1.6px;border-radius:inherit;
        background:conic-gradient(from var(--zc-language-edge-angle),transparent 0deg 250deg,var(--green,#2ed59a) 292deg,var(--mint,#b8d9ff) 326deg,transparent 360deg);
        -webkit-mask:linear-gradient(#fff 0 0) content-box,linear-gradient(#fff 0 0);
        -webkit-mask-composite:xor;mask-composite:exclude;
        filter:drop-shadow(0 0 3px var(--green,#2ed59a));
        animation:zcLanguageEdgeRun 2.6s linear infinite;
        pointer-events:none;z-index:1;
      }
      #zc-public-language-trigger.zc-visitor-language-trigger::after{
        content:"";position:absolute;inset:0;border:1px solid var(--green,#2ed59a);
        border-radius:inherit;box-shadow:0 0 7px color-mix(in srgb,var(--green,#2ed59a) 45%,transparent),inset 0 0 5px color-mix(in srgb,var(--green,#2ed59a) 20%,transparent);
        opacity:.5;animation:zcLanguageEdgeGlow 1.9s ease-in-out infinite;
        pointer-events:none;z-index:1;
      }
      #zc-public-language-trigger.zc-visitor-language-trigger>span{
        position:relative;z-index:2;
        display:inline-flex!important;flex:0 0 auto!important;align-items:center!important;
        justify-content:center!important;white-space:nowrap!important;line-height:1!important;
      }
      #zc-public-language-trigger.zc-visitor-language-trigger>span:first-child{font-size:14px!important}
      #zc-public-language-trigger.zc-visitor-language-trigger>span:last-child{display:inline-flex!important;font-size:10px!important}
      #zc-public-language-trigger.zc-visitor-language-trigger:focus-visible{outline:2px solid var(--green,#2ed59a)!important;outline-offset:3px!important}
      @media(prefers-reduced-motion:reduce){
        #zc-public-language-trigger.zc-visitor-language-trigger::before,
        #zc-public-language-trigger.zc-visitor-language-trigger::after{animation:none!important}
      }
      .zc-user-menu-panel .zc-language-menu-item{color:var(--text,#f5f7fa);margin-top:5px}
      .zc-language-menu-item>small{margin-left:auto;font-size:10px;color:var(--muted,#9aabbc);font-weight:800}
      .zc-language-menu-item>small+small{margin-left:0;font-size:15px}
      #zc-language-modal{position:fixed;inset:0;z-index:100000;display:none;align-items:center;justify-content:center;padding:18px;background:rgba(0,7,13,.74);backdrop-filter:blur(9px);-webkit-backdrop-filter:blur(9px)}
      #zc-language-modal.open{display:flex}
      #zc-language-modal .zc-language-dialog{width:min(520px,100%);max-height:min(82vh,760px);display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--line,#34475a);border-radius:22px;background:var(--panel,#111b26);color:var(--text,#f5f7fa);box-shadow:0 26px 90px rgba(0,0,0,.6)}
      .zc-language-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:20px 20px 14px;border-bottom:1px solid var(--line,#34475a)}
      .zc-language-modal-head h3{margin:0 0 5px;font-size:21px;font-weight:850;letter-spacing:-.5px}
      .zc-language-modal-head p{margin:0;color:var(--muted,#9aabbc);font-size:12px;line-height:1.5}
      .zc-language-close{width:34px;height:34px;border:1px solid var(--line,#34475a);border-radius:10px;background:var(--panel2,#182532);color:var(--text,#f5f7fa);font-size:20px;line-height:1;cursor:pointer}
      .zc-language-search-wrap{padding:14px 18px 10px}
      #zc-language-search{width:100%;height:44px;padding:0 13px;border:1px solid var(--line,#34475a);border-radius:12px;background:var(--bg,#0a111b);color:var(--text,#f5f7fa);font-size:14px;outline:none}
      #zc-language-search:focus{border-color:var(--green,#2ed59a);box-shadow:0 0 0 3px rgba(46,213,154,.12)}
      #zc-language-options{display:grid;grid-template-columns:1fr 1fr;gap:6px;overflow:auto;padding:0 18px 16px;overscroll-behavior:contain}
      .zc-language-option{display:flex;align-items:center;gap:9px;min-width:0;padding:10px;border:1px solid transparent;border-radius:11px;background:transparent;color:var(--text,#f5f7fa);text-align:left;cursor:pointer}
      .zc-language-option:hover{background:var(--panel2,#182532)}
      .zc-language-option.selected{border-color:var(--green,#2ed59a);background:rgba(46,213,154,.09)}
      .zc-language-option-flag{font-size:19px;line-height:1}.zc-language-option-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:750;flex:1}
      .zc-language-option small{font-size:9px;color:var(--muted,#9aabbc);font-weight:850}
      #zc-language-empty{padding:16px;text-align:center;color:var(--muted,#9aabbc);font-size:12px}
      #zc-language-status{min-height:18px;padding:0 19px 12px;color:var(--muted,#9aabbc);font-size:11px}
      .zc-language-modal-open{overflow:hidden!important}
      @media(max-width:480px){#zc-language-modal{padding:10px}.zc-language-modal-head{padding:17px 16px 12px}#zc-language-options{padding-inline:12px;gap:4px}.zc-language-option{padding:9px 6px;gap:6px}.zc-language-option-name{font-size:11px}}
      @media(max-width:700px){.zc-worldmap .section-head{align-items:flex-start!important;gap:9px!important}.zc-visitor-language-trigger{margin-top:0}.zc-visitor-language-trigger span:last-child{display:none}}
    `;
    document.head.appendChild(style);
    const modal = document.createElement("div");
    modal.id = "zc-language-modal";
    modal.setAttribute("role","presentation");
    modal.innerHTML = '<div class="zc-language-dialog" role="dialog" aria-modal="true" aria-labelledby="zc-language-title"><div class="zc-language-modal-head"><div><h3 id="zc-language-title">Choose your language</h3></div><button class="zc-language-close" type="button" aria-label="Close language selector">×</button></div><div class="zc-language-search-wrap"><input id="zc-language-search" type="search" autocomplete="off" placeholder="Search languages…" aria-label="Search languages"></div><div id="zc-language-options" data-zc-no-translate="true" role="listbox" aria-label="Available languages"></div><div id="zc-language-empty" hidden>No matching languages.</div><div id="zc-language-status" aria-live="polite"></div></div>';
    modal.addEventListener("click",event => { if (event.target === modal) closePicker(); });
    modal.querySelector(".zc-language-close").addEventListener("click",closePicker);
    modal.querySelector("#zc-language-search").addEventListener("input",event => renderRows(event.target.value));
    document.addEventListener("keydown",event => { if(event.key === "Escape") closePicker(); });
    document.body.appendChild(modal);
    renderRows("");
  }
  function openPicker() {
    ensureModal();
    const modal = document.getElementById("zc-language-modal");
    if (!modal) return;
    renderRows("");
    const search = document.getElementById("zc-language-search");
    if (search) search.value = "";
    showStatus("");
    modal.classList.add("open");
    document.body.classList.add("zc-language-modal-open");
    setTimeout(() => { if(search) search.focus(); },40);
  }
  async function chooseLanguage(code) {
    if (code !== "auto" && !languageMap.has(code)) return;
    const previousChoice = chosen;
    chosen = code;
    try { localStorage.setItem(STORAGE_KEY,code); } catch (_) {}
    generation++;
    pending = false;
    restoreAll();
    setControls();
    updateSelectedRows();
    const info = selectedInfo();
    showStatus(getLanguage() === "en" ? "Applying English…" : "Loading saved " + info[1] + " language pack…");
    const result = await applyTranslation();
    if (result && result.ok) {
      closePicker();
      const notice = result.failedCount > 0
        ? info[1] + " selected. Some page text remains in English because it is not included in the offline pack yet."
        : info[1] + " selected.";
      showAppliedNotice(notice);
      return;
    }
    chosen = previousChoice;
    try { localStorage.setItem(STORAGE_KEY,previousChoice); } catch (_) {}
    generation++;
    restoreAll();
    setControls();
    updateSelectedRows();
    const reason = result && result.error ? result.error : "Please try again.";
    showStatus("The page was not changed. " + reason);
  }
  window.zcOpenLanguagePicker = openPicker;

  function addControls() {
    const publicHead = document.querySelector("#network .section-head");
    if (publicHead) {
      const publicCopy = publicHead.querySelector(":scope > div:first-child") || publicHead;
      let button = document.getElementById("zc-public-language-trigger");
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.id = "zc-public-language-trigger";
        button.className = "zc-language-trigger zc-visitor-language-trigger";
        button.setAttribute("aria-label","Choose language");
        button.setAttribute("aria-haspopup","dialog");
        button.innerHTML = '<span id="zc-language-visitor-flag">🌐</span><span id="zc-language-visitor-code">EN</span><span aria-hidden="true">⌄</span>';
        button.addEventListener("click",openPicker);
      }
      if (button.parentElement !== publicCopy) publicCopy.appendChild(button);
    }
    const panel = document.getElementById("zc-user-menu-panel");
    const settings = panel && panel.querySelector('button[onclick*="navigate(\'profile\')"]');
    if (panel && settings && !document.getElementById("zc-language-menu-item")) {
      const button = document.createElement("button");
      button.type = "button";
      button.id = "zc-language-menu-item";
      button.className = "zc-user-menu-logout zc-language-menu-item";
      button.setAttribute("role","menuitem");
      button.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20"/></svg><span id="zc-language-menu-label">Language</span><small id="zc-language-menu-current">EN</small><small id="zc-language-menu-flag">🌐</small>';
      button.addEventListener("click",() => {
        if (typeof window.zcCloseUserMenu === "function") window.zcCloseUserMenu();
        openPicker();
      });
      panel.insertBefore(button,settings);
    }
    setControls();
  }
  function startObserver() {
    if (!window.MutationObserver || !document.body || observer) return;
    observer = new MutationObserver(records => {
      let hasNew = false;
      for (const record of records) {
        const changedElement = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        if (changedElement && changedElement.closest("#zc-language-modal")) continue;
        if (record.type === "childList" && (record.addedNodes.length || record.removedNodes.length)) { hasNew = true; break; }
        if (record.type === "characterData" && record.target.nodeType === 3) {
          const node = record.target;
          if (lastText.has(node) && lastText.get(node) === node.nodeValue) continue;
          hasNew = true; break;
        }
      }
      if (hasNew && getLanguage() !== "en") scheduleTranslation(500);
      addControls();
    });
    observer.observe(document.body,{childList:true,subtree:true,characterData:true});
  }
  function init() {
    chosen = readChoice();
    ensureModal();
    setControls();
    addControls();
    startObserver();
    if (getLanguage() !== "en") scheduleTranslation(900);
    const publicHead = document.querySelector("#network .section-head");
    if (publicHead && !document.getElementById("zc-public-language-trigger")) {
      const timer = setInterval(() => {
        addControls();
        if (document.getElementById("zc-public-language-trigger")) clearInterval(timer);
      },500);
      setTimeout(() => clearInterval(timer),10000);
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded",init,{once:true});
  else init();
})();