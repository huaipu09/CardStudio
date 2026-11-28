(() => {
  "use strict";

  /* ========================================================================
     Constants and small helpers
     ======================================================================== */

  const STORAGE_KEY = "cardstudio.v1";
  const LEGACY_STORAGE_KEYS = ["cardstock.v1"];
  const DATA_VERSION = 1;
  const MAX_WORD_LENGTH = 64;
  const PAPER = {
    a4: { width: 210, height: 297, label: "A4" },
    letter: { width: 215.9, height: 279.4, label: "US Letter" },
  };
  const DEFAULT_PRINT = {
    mode: "duplex",
    paper: "a4",
    density: "4",
    phonetic: true,
    example: true,
    synonyms: true,
    antonyms: true,
    source: true,
    cutGuides: true,
    includeMissing: false,
    mirror: "long",
  };

  const ICON_EDIT = `<svg aria-hidden="true" viewBox="0 0 16 16" fill="none"><path d="m10.7 2.7 2.6 2.6L5.1 13.5l-3.2.8.8-3.2 8-8.4Z" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/><path d="m9.2 4.2 2.6 2.6" stroke="currentColor" stroke-width="1.15"/></svg>`;
  const ICON_TRASH = `<svg aria-hidden="true" viewBox="0 0 16 16" fill="none"><path d="M3 4.5h10M6.2 4.5V3h3.6v1.5M4.4 4.5l.6 8a1 1 0 0 0 1 .9h4a1 1 0 0 0 1-.9l.6-8M6.7 7.3v3.4M9.3 7.3v3.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const cleanText = (value, limit = 12000) =>
    String(value ?? "")
      .normalize("NFKC")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, limit);

  const escapeHTML = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (char) => {
      switch (char) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        default:
          return "&#39;";
      }
    });

  const wordKey = (value) => cleanText(value).toLocaleLowerCase();
  const nowIso = () => new Date().toISOString();
  const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

  const safeHref = (value) => {
    try {
      const url = new URL(String(value), window.location.href);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      return url.href;
    } catch {
      return "";
    }
  };

  const uid = (prefix = "id") => {
    const random =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`;
    return `${prefix}_${random}`;
  };

  const deepClone = (value) => {
    try {
      return structuredClone(value);
    } catch {
      return JSON.parse(JSON.stringify(value));
    }
  };

  const slugify = (value) => {
    const text = cleanText(value)
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return text || "cardstudio";
  };

  const debounce = (fn, delay = 120) => {
    let timer = null;
    return (...args) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => fn(...args), delay);
    };
  };

  /* ========================================================================
     Data normalization and local storage
     ======================================================================== */

  const DEFAULT_PREFS = {
    sort: "order",
    source: null,
    print: { ...DEFAULT_PRINT },
  };

  function normalizeSource(raw) {
    if (!raw) return null;
    if (typeof raw === "string") {
      const label = cleanText(raw, 120);
      return label ? { id: "imported", label, url: "", license: "", licenseUrl: "", via: "", viaUrl: "" } : null;
    }
    if (typeof raw !== "object") return null;
    const label = cleanText(raw.label || raw.name, 120);
    if (!label) return null;
    return {
      id: cleanText(raw.id, 60) || "custom",
      label,
      url: safeHref(raw.url || raw.sourceUrl),
      license: cleanText(raw.license, 120),
      licenseUrl: safeHref(raw.licenseUrl),
      via: cleanText(raw.via, 120),
      viaUrl: safeHref(raw.viaUrl),
      thesaurus: !!raw.thesaurus,
    };
  }

  function normalizeWordArray(value, limit = 20) {
    const raw = Array.isArray(value)
      ? value.flat(Infinity)
      : typeof value === "string"
        ? value.split(/[,;|]+/)
        : [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const word = cleanText(item, 80)
        .replace(/^[-–—•*]\s*/, "")
        .replace(/^[“"'‘]+|[”"'’]+$/g, "")
        .replace(/[.,;:!?]+$/g, "")
        .trim();
      if (!word || word.length > 48) continue;
      if (!/\p{L}/u.test(word)) continue;
      const key = wordKey(word);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(word);
      if (out.length >= limit) break;
    }
    return out;
  }

  function normalizeSenses(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const sense of value) {
      if (!sense || typeof sense !== "object") continue;
      const definition = cleanText(sense.definition, 3000);
      if (!definition) continue;
      out.push({
        partOfSpeech: cleanText(sense.partOfSpeech, 80),
        definition,
        example: cleanText(sense.example, 500),
        synonyms: normalizeWordArray(sense.synonyms, 12),
        antonyms: normalizeWordArray(sense.antonyms, 12),
      });
      if (out.length >= 16) break;
    }
    return out;
  }

  function normalizeCard(raw, fallbackOrder = 0, options = {}) {
    if (!raw || typeof raw !== "object") return null;
    const term = cleanText(raw.term || raw.word || raw.front || raw.prompt, 120);
    const id =
      !options.freshId && raw.id && typeof raw.id === "string" && raw.id.length < 160
        ? raw.id
        : uid("card");
    const definition = cleanText(raw.definition || raw.meaning || raw.back || raw.answer, 6000);
    const source = normalizeSource(raw.source || raw.dictionary);
    const order = Number.isFinite(Number(raw.order)) ? Number(raw.order) : fallbackOrder;
    const addedAt = typeof raw.addedAt === "string" ? raw.addedAt : nowIso();
    const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : addedAt;
    const lookupError = definition ? "" : cleanText(raw.lookupError, 500);
    return {
      id,
      term,
      phonetic: cleanText(raw.phonetic || raw.pronunciation || raw.ipa, 160),
      partOfSpeech: cleanText(raw.partOfSpeech || raw.pos || raw.type, 80),
      definition,
      example: cleanText(raw.example || raw.sentence || raw.usage, 500),
      synonyms: normalizeWordArray(raw.synonyms || raw.similar || raw.nearSynonyms, 20),
      antonyms: normalizeWordArray(raw.antonyms || raw.opposite, 20),
      senses: normalizeSenses(raw.senses),
      source,
      order,
      addedAt,
      updatedAt,
      lookupError,
    };
  }

  function normalizeDeck(raw, fallbackIndex = 0, options = {}) {
    if (!raw || typeof raw !== "object") return null;
    const deckId =
      !options.freshId && raw.id && typeof raw.id === "string" && raw.id.length < 160
        ? raw.id
        : uid("deck");
    const title = cleanText(raw.title || raw.name, 120) || "Untitled deck";
    const cardsRaw = Array.isArray(raw.cards) ? raw.cards : [];
    const cards = [];
    const usedIds = new Set();
    cardsRaw.forEach((cardRaw, index) => {
      let card = normalizeCard(cardRaw, index, options);
      if (!card) return;
      if (usedIds.has(card.id)) card.id = uid("card");
      usedIds.add(card.id);
      cards.push(card);
    });
    return {
      id: deckId,
      title,
      cards,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso(),
    };
  }

  function sanitizePrintPrefs(raw) {
    const print = { ...DEFAULT_PRINT };
    if (!raw || typeof raw !== "object") return print;
    if (raw.mode === "fold" || raw.mode === "duplex") print.mode = raw.mode;
    if (raw.paper === "a4" || raw.paper === "letter") print.paper = raw.paper;
    const allowedDensity = print.mode === "fold" ? ["2", "4"] : ["4", "6", "8"];
    if (allowedDensity.includes(String(raw.density))) print.density = String(raw.density);
    else print.density = print.mode === "fold" ? "4" : "4";
    if (raw.mirror === "short") print.mirror = "short";
    for (const key of ["phonetic", "example", "synonyms", "antonyms", "source", "cutGuides", "includeMissing"]) {
      if (typeof raw[key] === "boolean") print[key] = raw[key];
    }
    return print;
  }

  function freshDeck(title = "My first deck") {
    const timestamp = nowIso();
    return {
      id: uid("deck"),
      title,
      cards: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  function freshData() {
    const deck = freshDeck();
    return {
      version: DATA_VERSION,
      activeDeckId: deck.id,
      decks: [deck],
      prefs: { ...deepClone(DEFAULT_PREFS) },
    };
  }

  function loadData() {
    const warnings = [];
    let raw = null;
    let legacyKeyUsed = null;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        for (const legacyKey of LEGACY_STORAGE_KEYS) {
          const legacyRaw = localStorage.getItem(legacyKey);
          if (legacyRaw) {
            raw = legacyRaw;
            legacyKeyUsed = legacyKey;
            break;
          }
        }
      }
    } catch {
      warnings.push("This browser is not allowing local storage, so cards may not be saved.");
      return { data: freshData(), warnings };
    }
    if (!raw) return { data: freshData(), warnings };

    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.decks)) {
        throw new Error("Invalid data shape");
      }
      const decks = parsed.decks.map((deck, index) => normalizeDeck(deck, index)).filter(Boolean);
      if (!decks.length) throw new Error("No decks");
      const activeDeckId = decks.some((deck) => deck.id === parsed.activeDeckId)
        ? parsed.activeDeckId
        : decks[0].id;
      const prefsRaw = parsed.prefs && typeof parsed.prefs === "object" ? parsed.prefs : {};
      const prefs = {
        sort: ["order", "az", "za"].includes(prefsRaw.sort) ? prefsRaw.sort : "order",
        source: ["auto", "wiktionary", "mw"].includes(prefsRaw.source) ? prefsRaw.source : null,
        print: sanitizePrintPrefs(prefsRaw.print),
      };
      if (legacyKeyUsed) {
        try {
          localStorage.setItem(STORAGE_KEY, raw);
        } catch {
          /* the existing legacy copy remains usable */
        }
      }
      return {
        data: {
          version: DATA_VERSION,
          activeDeckId,
          decks,
          prefs,
        },
        warnings,
      };
    } catch {
      try {
        localStorage.setItem(`${STORAGE_KEY}.recovered`, raw);
      } catch {
        /* ignore storage quota issues */
      }
      warnings.push("The saved deck could not be read. A fresh deck was opened instead.");
      return { data: freshData(), warnings };
    }
  }

  const loaded = loadData();
  const state = {
    data: loaded.data,
    settings: null,
    filter: "all",
    search: "",
    sort: loaded.data.prefs.sort,
    batch: null,
    editor: null,
    activeModal: null,
    lastFocus: null,
    confirmAction: null,
    print: sanitizePrintPrefs(loaded.data.prefs.print),
    printOpen: false,
    printModel: null,
    printOverflowCount: 0,
    lastPrintFocus: null,
    saveTimer: null,
    renderTimer: null,
    searchTimer: null,
    batchHideTimer: null,
    stylesheetPromise: null,
  };

  function activeDeck() {
    let deck = state.data.decks.find((item) => item.id === state.data.activeDeckId);
    if (!deck) {
      deck = state.data.decks[0];
      if (!deck) {
        deck = freshDeck();
        state.data.decks.push(deck);
      }
      state.data.activeDeckId = deck.id;
    }
    return deck;
  }

  function findDeck(id) {
    return state.data.decks.find((deck) => deck.id === id) || null;
  }

  function touchDeck(deck) {
    if (deck) deck.updatedAt = nowIso();
  }

  function nextOrder(deck) {
    return deck.cards.reduce((max, card) => Math.max(max, Number.isFinite(card.order) ? card.order : -1), -1) + 1;
  }

  const byOrder = (a, b) =>
    (Number(a.order) || 0) - (Number(b.order) || 0) ||
    String(a.addedAt || "").localeCompare(String(b.addedAt || ""));

  function nextDeckTitle(base = "Untitled deck") {
    const titles = new Set(state.data.decks.map((deck) => deck.title.toLocaleLowerCase()));
    let candidate = base;
    let n = 2;
    while (titles.has(candidate.toLocaleLowerCase())) {
      candidate = `${base} ${n}`;
      n += 1;
    }
    return candidate;
  }

  function markSaved() {
    if (!dom.saveState) return;
    dom.saveState.classList.remove("is-saving", "is-error");
    dom.saveState.innerHTML = "<i></i> Saved locally";
  }

  function markSaving() {
    if (!dom.saveState) return;
    dom.saveState.classList.remove("is-error");
    dom.saveState.classList.add("is-saving");
    dom.saveState.innerHTML = "<i></i> Saving…";
  }

  function saveNow() {
    window.clearTimeout(state.saveTimer);
    state.saveTimer = null;
    try {
      const deck = activeDeck();
      state.data.activeDeckId = deck.id;
      state.data.prefs = {
        ...state.data.prefs,
        sort: state.sort,
        print: state.print,
      };
      state.data.version = DATA_VERSION;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.data));
      markSaved();
    } catch {
      if (dom.saveState) {
        dom.saveState.classList.remove("is-saving");
        dom.saveState.classList.add("is-error");
        dom.saveState.innerHTML = "<i></i> Not saved";
      }
      showToast("Could not save to this browser. Check available storage.", { type: "error" });
    }
  }

  function scheduleSave(delay = 220) {
    markSaving();
    window.clearTimeout(state.saveTimer);
    state.saveTimer = window.setTimeout(saveNow, delay);
  }

  /* ========================================================================
     DOM references
     ======================================================================== */

  const dom = {
    app: $("#app"),
    saveState: $("#saveState"),
    settingsBtn: $("#settingsBtn"),
    exportBtn: $("#exportBtn"),
    exportMenu: $("#exportMenu"),
    newCardBtn: $("#newCardBtn"),
    deckList: $("#deckList"),
    addDeckBtn: $("#addDeckBtn"),
    importBtn: $("#importBtn"),
    wordInput: $("#wordInput"),
    wordCount: $("#wordCount"),
    sourceSelect: $("#sourceSelect"),
    generateBtn: $("#generateBtn"),
    generateLabel: $("#generateLabel"),
    batchProgress: $("#batchProgress"),
    batchLabel: $("#batchLabel"),
    batchCount: $("#batchCount"),
    batchBar: $("#batchBar"),
    batchDetail: $("#batchDetail"),
    batchStop: $("#batchStop"),
    sourceHint: $("#sourceHint"),
    deckTitle: $("#deckTitle"),
    deckMeta: $("#deckMeta"),
    printDeckBtn: $("#printDeckBtn"),
    deckMenuBtn: $("#deckMenuBtn"),
    deckMenu: $("#deckMenu"),
    countAll: $("#countAll"),
    countDefined: $("#countDefined"),
    countMissing: $("#countMissing"),
    retryMissingBtn: $("#retryMissingBtn"),
    searchInput: $("#searchInput"),
    sortSelect: $("#sortSelect"),
    cardGrid: $("#cardGrid"),
    emptyState: $("#emptyState"),
    noResults: $("#noResults"),
    clearFiltersBtn: $("#clearFiltersBtn"),
    editorModal: $("#editorModal"),
    editorKicker: $("#editorKicker"),
    editorTitle: $("#editorTitle"),
    editorDeleteBtn: $("#editorDeleteBtn"),
    editorSaveBtn: $("#editorSaveBtn"),
    epSource: $("#epSource"),
    epIndex: $("#epIndex"),
    epWord: $("#epWord"),
    epPhon: $("#epPhon"),
    epPos: $("#epPos"),
    epDef: $("#epDef"),
    epLists: $("#epLists"),
    editorSourceLine: $("#editorSourceLine"),
    efTerm: $("#efTerm"),
    efPos: $("#efPos"),
    efPhonetic: $("#efPhonetic"),
    editorSource: $("#editorSource"),
    editorLookupBtn: $("#editorLookupBtn"),
    lookupFeedback: $("#lookupFeedback"),
    efDefinition: $("#efDefinition"),
    efExample: $("#efExample"),
    efSynonyms: $("#efSynonyms"),
    efAntonyms: $("#efAntonyms"),
    sensesBlock: $("#sensesBlock"),
    sensesToggle: $("#sensesToggle"),
    sensesCount: $("#sensesCount"),
    sensesList: $("#sensesList"),
    editorCredit: $("#editorCredit"),
    settingsModal: $("#settingsModal"),
    sourceChoices: $("#sourceChoices"),
    mwKeyStatusPill: $("#mwKeyStatusPill"),
    settingsKeyForm: $("#settingsKeyForm"),
    mwKeyInput: $("#mwKeyInput"),
    mwThesaurusKeyInput: $("#mwThesaurusKeyInput"),
    testMwKeysBtn: $("#testMwKeysBtn"),
    mwTestResults: $("#mwTestResults"),
    saveSettingsBtn: $("#saveSettingsBtn"),
    clearMwKeyBtn: $("#clearMwKeyBtn"),
    mwKeyStatus: $("#mwKeyStatus"),
    cacheCountPill: $("#cacheCountPill"),
    clearCacheBtn: $("#clearCacheBtn"),
    confirmModal: $("#confirmModal"),
    confirmTitle: $("#confirmTitle"),
    confirmText: $("#confirmText"),
    confirmActionBtn: $("#confirmActionBtn"),
    printOverlay: $("#printOverlay"),
    closePrintBtn: $("#closePrintBtn"),
    printDeckName: $("#printDeckName"),
    printSummary: $("#printSummary"),
    printNowBtn: $("#printNowBtn"),
    printMode: $("#printMode"),
    printPaper: $("#printPaper"),
    printDensity: $("#printDensity"),
    printPhonetic: $("#printPhonetic"),
    printExample: $("#printExample"),
    printSynonyms: $("#printSynonyms"),
    printAntonyms: $("#printAntonyms"),
    printSource: $("#printSource"),
    printCutGuides: $("#printCutGuides"),
    printMissing: $("#printMissing"),
    printMirrorField: $("#printMirrorField"),
    printMirror: $("#printMirror"),
    printMirrorHelp: $("#printMirrorHelp"),
    printModeHelp: $("#printModeHelp"),
    printFitWarning: $("#printFitWarning"),
    printCount: $("#printCount"),
    printStage: $("#printStage"),
    printRoot: $("#printRoot"),
    pageSizeStyle: $("#pageSizeStyle"),
    toastStack: $("#toastStack"),
    fileInput: $("#fileInput"),
    modals: {
      editor: $("#editorModal"),
      settings: $("#settingsModal"),
      confirm: $("#confirmModal"),
    },
  };

  /* ========================================================================
     Toasts, menus, and modals
     ======================================================================== */

  function showToast(message, options = {}) {
    if (!dom.toastStack) return;
    const { type = "info", actionLabel = "", onAction = null, timeout = 4800 } = options;
    const toast = document.createElement("div");
    toast.className = `toast${type === "error" ? " is-error" : type === "success" ? " is-success" : ""}`;
    toast.setAttribute("role", type === "error" ? "alert" : "status");

    const text = document.createElement("span");
    text.className = "toast-message";
    text.textContent = message;
    toast.appendChild(text);

    if (actionLabel && typeof onAction === "function") {
      const action = document.createElement("button");
      action.type = "button";
      action.className = "toast-action";
      action.textContent = actionLabel;
      action.addEventListener("click", () => {
        removeToast(toast);
        onAction();
      });
      toast.appendChild(action);
    }

    const close = document.createElement("button");
    close.type = "button";
    close.className = "toast-close";
    close.setAttribute("aria-label", "Dismiss notification");
    close.textContent = "×";
    close.addEventListener("click", () => removeToast(toast));
    toast.appendChild(close);

    dom.toastStack.appendChild(toast);
    while (dom.toastStack.children.length > 3) {
      dom.toastStack.firstElementChild.remove();
    }

    const timer = window.setTimeout(() => removeToast(toast), timeout);
    toast._cardstudioTimer = timer;
  }

  function removeToast(toast) {
    if (!toast || !toast.isConnected) return;
    window.clearTimeout(toast._cardstudioTimer);
    toast.style.opacity = "0";
    toast.style.transform = "translateY(5px)";
    window.setTimeout(() => toast.remove(), 150);
  }

  function clearToasts() {
    if (!dom.toastStack) return;
    dom.toastStack.innerHTML = "";
  }

  function closeMenus() {
    for (const [button, menu] of [
      [dom.exportBtn, dom.exportMenu],
      [dom.deckMenuBtn, dom.deckMenu],
    ]) {
      if (!menu) continue;
      menu.hidden = true;
      button?.setAttribute("aria-expanded", "false");
      button?.closest(".menu-wrap")?.classList.remove("is-open");
    }
  }

  function toggleMenu(button, menu) {
    if (!button || !menu) return;
    const willOpen = menu.hidden;
    closeMenus();
    if (willOpen) {
      menu.hidden = false;
      button.setAttribute("aria-expanded", "true");
      button.closest(".menu-wrap")?.classList.add("is-open");
    }
  }

  function openModal(name) {
    const modal = dom.modals[name];
    if (!modal) return;
    if (state.activeModal && state.activeModal !== name) {
      closeModal(state.activeModal, { restoreFocus: false });
    }
    closeMenus();
    state.lastFocus = document.activeElement;
    state.activeModal = name;
    modal.hidden = false;
    document.body.classList.add("modal-open");
    window.requestAnimationFrame(() => {
      let target = null;
      if (name === "editor") target = dom.efTerm;
      else if (name === "settings") target = dom.sourceChoices?.querySelector('input[name="defaultSource"]');
      else if (name === "confirm") target = dom.confirmModal?.querySelector(".btn-ghost");
      target?.focus({ preventScroll: true });
    });
  }

  function closeModal(name, options = {}) {
    const { restoreFocus = true } = options;
    const modal = dom.modals[name];
    if (!modal) return;
    modal.hidden = true;
    if (state.activeModal === name) state.activeModal = null;
    if (!state.activeModal) document.body.classList.remove("modal-open");
    if (name === "editor") state.editor = null;
    if (name === "confirm") state.confirmAction = null;
    if (restoreFocus && state.lastFocus && typeof state.lastFocus.focus === "function") {
      state.lastFocus.focus({ preventScroll: true });
    }
  }

  function openConfirm(options) {
    const { title, message, confirmLabel = "Delete", danger = true, onConfirm } = options;
    state.confirmAction = typeof onConfirm === "function" ? onConfirm : null;
    dom.confirmTitle.textContent = title || "Are you sure?";
    dom.confirmText.textContent = message || "";
    dom.confirmActionBtn.textContent = confirmLabel;
    dom.confirmActionBtn.className = `btn ${danger ? "btn-danger" : "btn-primary"}`;
    openModal("confirm");
  }

  function trapModalFocus(event) {
    if (!state.activeModal) return;
    const modal = dom.modals[state.activeModal];
    if (!modal) return;
    const focusables = $$(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      modal
    ).filter((element) => element.offsetParent !== null && !element.closest("[hidden]"));
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!modal.contains(document.activeElement)) {
      event.preventDefault();
      first.focus();
      return;
    }
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /* ========================================================================
     Source helpers
     ======================================================================== */

  function isMerriam(source) {
    return !!source && (source.id === "merriam-webster" || /merriam/i.test(source.label || ""));
  }

  function isWiktionary(source) {
    return !!source && (source.id === "wiktionary" || /wiktionary/i.test(source.label || ""));
  }

  function sourceChip(card) {
    const source = card.source;
    if (!source) {
      if (!card.definition.trim()) {
        return { label: card.lookupError ? "Lookup failed" : "No source", className: "source-manual" };
      }
      return { label: "Manual", className: "source-manual" };
    }
    if (isMerriam(source)) return { label: "MW", className: "source-mw" };
    return { label: source.label || "Dictionary", className: "" };
  }

  function sourceCreditHTML(source) {
    if (!source) return "";
    const label = escapeHTML(source.label || "Dictionary");
    const href = safeHref(source.url);
    const linkedLabel = href
      ? `<a href="${escapeHTML(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label;
    const bits = [linkedLabel];
    if (source.license) bits.push(escapeHTML(source.license));
    if (source.via) {
      const viaHref = safeHref(source.viaUrl);
      bits.push(
        `via ${
          viaHref
            ? `<a href="${escapeHTML(viaHref)}" target="_blank" rel="noopener noreferrer">${escapeHTML(source.via)}</a>`
            : escapeHTML(source.via)
        }`
      );
    }
    return bits.join(" · ");
  }

  function printSourceLabel(source) {
    if (!source) return "";
    if (isMerriam(source)) {
      return source.thesaurus ? "Merriam-Webster Dictionary & Thesaurus" : "Merriam-Webster";
    }
    if (isWiktionary(source)) {
      return `Wiktionary${source.license ? ` · ${source.license}` : ""}`;
    }
    return source.label || "";
  }

  function mwKeyState() {
    const mw = state.settings?.mw || {};
    return {
      dictionary:
        mw.dictionary || {
          configured: !!mw.configured,
          source: mw.source || "none",
          hint: mw.hint || "",
        },
      thesaurus:
        mw.thesaurus || {
          configured: !!mw.thesaurusConfigured,
          source: "none",
          hint: "",
        },
    };
  }

  function mwDictionaryConfigured() {
    return !!mwKeyState().dictionary.configured;
  }

  function mwThesaurusConfigured() {
    return !!mwKeyState().thesaurus.configured;
  }

  function updateSourceSelectLabels() {
    const configured = mwDictionaryConfigured();
    for (const select of [dom.sourceSelect, dom.editorSource]) {
      if (!select) continue;
      const option = select.querySelector('option[value="mw"]');
      if (option) option.textContent = configured ? "Merriam-Webster" : "Merriam-Webster (needs key)";
    }
  }

  function merriamNearWordsHint(thesaurusConfigured) {
    if (thesaurusConfigured) {
      return "Near and opposite words use the <strong>Merriam-Webster Thesaurus</strong>, supplemented by <strong>Datamuse</strong>.";
    }
    return "Near and opposite words use <strong>Datamuse</strong>. <button type=\"button\" data-open-settings>Connect a Thesaurus key</button> for Merriam-Webster near and opposite words.";
  }

  function updateSourceHint() {
    if (!dom.sourceHint) return;
    const source = dom.sourceSelect.value;
    const dictionaryConfigured = mwDictionaryConfigured();
    const thesaurusConfigured = mwThesaurusConfigured();
    let html = "";
    let warning = false;
    if (source === "mw" && !dictionaryConfigured) {
      warning = true;
      html = `Merriam-Webster needs a <strong>Dictionary key</strong>. <button type="button" data-open-settings>Add your keys in Dictionary settings</button>.`;
    } else if (source === "mw") {
      html = `Using <strong>Merriam-Webster</strong> for definitions. ${merriamNearWordsHint(thesaurusConfigured)}`;
    } else if (source === "wiktionary") {
      html =
        "Using <strong>Wiktionary</strong> via FreeDictionaryAPI.com. Near and opposite words are filled with <strong>Datamuse</strong>.";
    } else if (dictionaryConfigured) {
      html = `Auto uses <strong>Merriam-Webster</strong>. ${merriamNearWordsHint(thesaurusConfigured)}`;
    } else {
      html =
        "Auto uses <strong>Wiktionary</strong> — free, no key. Near and opposite words are filled with <strong>Datamuse</strong>. " +
        '<button type="button" data-open-settings>Connect Merriam-Webster</button> for another source.';
    }
    dom.sourceHint.innerHTML = html;
    dom.sourceHint.classList.toggle("is-warning", warning);
    updateSourceSelectLabels();
  }

  async function requestJSON(url, options = {}) {
    let response;
    try {
      response = await fetch(url, {
        ...options,
        headers: { Accept: "application/json", ...(options.headers || {}) },
      });
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      const networkError = new Error("Could not reach the local dictionary service. Is CardStudio still running?");
      networkError.isNetwork = true;
      throw networkError;
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const error = new Error(payload?.error || `Request failed (${response.status}).`);
      error.code = payload?.code || "request_failed";
      error.suggestions = Array.isArray(payload?.suggestions) ? payload.suggestions : [];
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  async function fetchLookup(word, source, signal) {
    const url = `/api/lookup?word=${encodeURIComponent(word)}&source=${encodeURIComponent(source)}`;
    return requestJSON(url, { signal });
  }

  function humanizeError(error) {
    if (!error) return "Lookup failed.";
    if (error.isNetwork) return error.message;
    return error.message || "Lookup failed.";
  }

  /* ========================================================================
     Main deck rendering
     ======================================================================== */

  function renderDecks() {
    if (!dom.deckList) return;
    dom.deckList.innerHTML = state.data.decks
      .map((deck) => {
        const active = deck.id === activeDeck().id;
        return `
          <button type="button" class="deck-row${active ? " is-active" : ""}" data-deck-id="${escapeHTML(deck.id)}" ${
            active ? 'aria-current="true"' : ""
          }>
            <span class="deck-glyph" aria-hidden="true"></span>
            <span class="deck-name">${escapeHTML(deck.title || "Untitled deck")}</span>
            <span class="deck-number">${deck.cards.length}</span>
          </button>
        `;
      })
      .join("");
  }

  function renderDeckHeader() {
    const deck = activeDeck();
    if (document.activeElement !== dom.deckTitle) {
      dom.deckTitle.value = deck.title;
    }
    const total = deck.cards.length;
    const defined = deck.cards.filter((card) => card.definition.trim()).length;
    const missing = total - defined;
    let meta = "No cards yet";
    if (total > 0) {
      meta = `${plural(total, "card")} · ${defined} defined`;
      if (missing > 0) meta += ` · ${missing} to define`;
      else meta += " · everything ready";
    }
    dom.deckMeta.textContent = meta;
    dom.printDeckBtn.disabled = total === 0;
    dom.printDeckBtn.title = total === 0 ? "Add a card before printing" : "Print this deck";
    document.title = state.printOpen ? `${deck.title} — CardStudio` : `${deck.title} · CardStudio`;
  }

  function renderCounts() {
    const deck = activeDeck();
    const total = deck.cards.length;
    const defined = deck.cards.filter((card) => card.definition.trim()).length;
    const missing = total - defined;
    dom.countAll.textContent = total;
    dom.countDefined.textContent = defined;
    dom.countMissing.textContent = missing;
    dom.retryMissingBtn.hidden = !(state.filter === "missing" && missing > 0);
    dom.retryMissingBtn.disabled = !!state.batch?.running;

    for (const button of $$(".filter")) {
      const isActive = button.dataset.filter === state.filter;
      button.classList.toggle("is-active", isActive);
      button.setAttribute("aria-pressed", String(isActive));
    }
    dom.sortSelect.value = state.sort;
  }

  function visibleCards() {
    const deck = activeDeck();
    let cards = deck.cards.slice();
    if (state.filter === "defined") cards = cards.filter((card) => card.definition.trim());
    else if (state.filter === "missing") cards = cards.filter((card) => !card.definition.trim());
    const query = state.search.trim().toLocaleLowerCase();
    if (query) {
      cards = cards.filter((card) => {
        const haystack = [
          card.term,
          card.partOfSpeech,
          card.definition,
          card.example,
          card.synonyms.join(" "),
          card.antonyms.join(" "),
          card.source?.label || "",
        ]
          .join(" ")
          .toLocaleLowerCase();
        return haystack.includes(query);
      });
    }
    if (state.sort === "az") {
      cards.sort((a, b) => a.term.localeCompare(b.term, undefined, { sensitivity: "base" }));
    } else if (state.sort === "za") {
      cards.sort((a, b) => b.term.localeCompare(a.term, undefined, { sensitivity: "base" }));
    } else {
      cards.sort(byOrder);
    }
    return cards;
  }

  function wordPairsHTML(card) {
    const rows = [];
    const formatPair = (label, words) => {
      if (!words.length) return "";
      const shown = words.slice(0, 3);
      const extra = words.length - shown.length;
      const value = `${escapeHTML(shown.join(" · "))}${extra > 0 ? ` <em>+${extra}</em>` : ""}`;
      return `<div class="word-pair"><span class="word-pair-label">${label}</span><span class="word-pair-values" title="${escapeHTML(
        words.join(", ")
      )}">${value}</span></div>`;
    };
    const similar = formatPair("Near", card.synonyms);
    const opposite = formatPair("Opposite", card.antonyms);
    if (similar) rows.push(similar);
    if (opposite) rows.push(opposite);
    return rows.length ? `<div class="word-card-words">${rows.join("")}</div>` : "";
  }

  function cardTemplate(card, displayNumber) {
    const missing = !card.definition.trim();
    const chip = sourceChip(card);
    const longWord = card.term.length > 18 ? " long-word" : "";
    const subtitle = [
      card.phonetic ? `<span class="word-card-phon">${escapeHTML(card.phonetic)}</span>` : "",
      card.partOfSpeech ? `<span class="word-card-pos">${escapeHTML(card.partOfSpeech)}</span>` : "",
    ]
      .filter(Boolean)
      .join("");
    const sourceHref = safeHref(card.source?.url || "");
    const sourceLink = card.source
      ? sourceHref
        ? `<a href="${escapeHTML(sourceHref)}" target="_blank" rel="noopener noreferrer">${escapeHTML(
            card.source.label
          )}</a>`
        : escapeHTML(card.source.label)
      : "";
    const footSource = card.source
      ? `${sourceLink}${card.source.license ? ` · ${escapeHTML(card.source.license)}` : ""}`
      : missing && card.lookupError
        ? "Lookup failed"
        : "Custom card";
    const senseLabel = card.senses.length > 1 ? `${card.senses.length} senses` : "";
    return `
      <article class="word-card${missing ? " is-missing" : ""}" role="listitem" tabindex="0" data-card-id="${escapeHTML(
        card.id
      )}" aria-label="Edit ${escapeHTML(card.term || "card")}">
        <div class="word-card-top">
          <span class="card-number">${displayNumber}</span>
          <span class="source-chip ${chip.className}" title="${escapeHTML(card.source?.license || "Custom card")}">${escapeHTML(
            chip.label
          )}</span>
          ${missing ? '<span class="card-status">To define</span>' : ""}
          <div class="card-actions">
            <button type="button" class="icon-btn" data-card-action="edit" aria-label="Edit ${escapeHTML(
              card.term || "card"
            )}" title="Edit">${ICON_EDIT}</button>
            <button type="button" class="icon-btn delete" data-card-action="delete" aria-label="Delete ${escapeHTML(
              card.term || "card"
            )}" title="Delete">${ICON_TRASH}</button>
          </div>
        </div>
        <h3 class="word-card-word${longWord}">${escapeHTML(card.term || "Untitled")}</h3>
        <div class="word-card-sub">${subtitle}</div>
        <div class="word-card-rule"></div>
        ${
          missing
            ? '<p class="word-card-def missing-copy">No definition yet. Open the card to add one, or look it up again.</p>'
            : `<p class="word-card-def">${escapeHTML(card.definition)}</p>`
        }
        ${card.example && !missing ? `<p class="word-card-example">“${escapeHTML(card.example)}”</p>` : ""}
        ${wordPairsHTML(card)}
        <footer class="word-card-foot">
          <span class="foot-source">${footSource}</span>
          <span class="foot-right">${senseLabel}</span>
        </footer>
      </article>
    `;
  }

  function renderCards() {
    const deck = activeDeck();
    const cards = visibleCards();
    const deckOrder = deck.cards.slice().sort(byOrder);
    const numbers = new Map(deckOrder.map((card, index) => [card.id, String(index + 1).padStart(2, "0")]));
    dom.cardGrid.hidden = cards.length === 0;
    dom.emptyState.hidden = deck.cards.length !== 0;
    dom.noResults.hidden = deck.cards.length === 0 || cards.length !== 0;

    dom.cardGrid.innerHTML = cards
      .map((card) => cardTemplate(card, numbers.get(card.id) || "—"))
      .join("");
  }

  function renderAll() {
    renderDecks();
    renderDeckHeader();
    renderCounts();
    renderCards();
    updateSourceHint();
  }

  function scheduleRender(delay = 70) {
    window.clearTimeout(state.renderTimer);
    state.renderTimer = window.setTimeout(renderAll, delay);
  }

  function updateWordCount() {
    if (!dom.wordInput) return;
    const parsed = parseWords(dom.wordInput.value);
    let label = plural(parsed.words.length, "word");
    if (parsed.invalid > 0) label += ` · ${parsed.invalid} skipped`;
    dom.wordCount.textContent = label;
  }

  function parseWords(raw) {
    const parts = String(raw ?? "").split(/[\n,;\t]+/);
    const words = [];
    const seen = new Set();
    let invalid = 0;
    let duplicates = 0;
    for (let part of parts) {
      part = part
        .replace(/^\s*(?:\d+[.)]\s*|[-–—*•]\s*)/, "")
        .replace(/^[“"'‘]+|[”"'’]+$/g, "")
        .trim();
      if (!part) continue;
      part = part.normalize("NFKC").replace(/\s+/g, " ");
      if (
        part.length > MAX_WORD_LENGTH ||
        !/\p{L}/u.test(part) ||
        /[\u0000-\u001f\u007f]/.test(part) ||
        /[<>]/.test(part)
      ) {
        invalid += 1;
        continue;
      }
      const key = wordKey(part);
      if (seen.has(key)) {
        duplicates += 1;
        continue;
      }
      seen.add(key);
      words.push(part);
    }
    return { words, invalid, duplicates };
  }

  /* ========================================================================
     Deck and card actions
     ======================================================================== */

  function guardBatch() {
    if (state.batch?.running) {
      showToast("Wait for the current lookup run to finish, or stop it first.");
      return true;
    }
    return false;
  }

  function createDeck() {
    if (guardBatch()) return;
    const deck = freshDeck(nextDeckTitle("Untitled deck"));
    state.data.decks.push(deck);
    state.data.activeDeckId = deck.id;
    state.filter = "all";
    state.search = "";
    dom.searchInput.value = "";
    saveNow();
    renderAll();
    dom.deckTitle.focus();
    dom.deckTitle.select();
    showToast("New deck created.", { type: "success", timeout: 2800 });
  }

  function selectDeck(deckId) {
    if (guardBatch()) return;
    if (deckId === activeDeck().id) return;
    const deck = findDeck(deckId);
    if (!deck) return;
    state.data.activeDeckId = deckId;
    state.filter = "all";
    state.search = "";
    dom.searchInput.value = "";
    closeMenus();
    saveNow();
    renderAll();
  }

  function duplicateDeck() {
    if (guardBatch()) return;
    const deck = activeDeck();
    const clone = deepClone(deck);
    clone.id = uid("deck");
    clone.title = nextDeckTitle(`${deck.title} copy`.slice(0, 120));
    clone.createdAt = nowIso();
    clone.updatedAt = clone.createdAt;
    clone.cards = clone.cards.map((card) => ({
      ...card,
      id: uid("card"),
      addedAt: nowIso(),
      updatedAt: nowIso(),
    }));
    const index = state.data.decks.findIndex((item) => item.id === deck.id);
    state.data.decks.splice(index + 1, 0, clone);
    state.data.activeDeckId = clone.id;
    state.filter = "all";
    state.search = "";
    dom.searchInput.value = "";
    closeMenus();
    saveNow();
    renderAll();
    showToast(`Duplicated as “${clone.title}”.`, { type: "success" });
  }

  function deleteDeck() {
    if (guardBatch()) return;
    closeMenus();
    const deck = activeDeck();
    const index = state.data.decks.findIndex((item) => item.id === deck.id);
    const cardsLabel = plural(deck.cards.length, "card");
    openConfirm({
      title: "Delete this deck?",
      message: `“${deck.title}” and its ${cardsLabel} will be removed. You can undo right after.`,
      confirmLabel: "Delete deck",
      danger: true,
      onConfirm: () => {
        state.data.decks.splice(index, 1);
        if (!state.data.decks.length) {
          const replacement = freshDeck("My first deck");
          state.data.decks.push(replacement);
          state.data.activeDeckId = replacement.id;
        } else {
          state.data.activeDeckId = state.data.decks[Math.min(index, state.data.decks.length - 1)].id;
        }
        state.filter = "all";
        state.search = "";
        dom.searchInput.value = "";
        saveNow();
        renderAll();
        showToast("Deck deleted.", {
          actionLabel: "Undo",
          timeout: 8000,
          onAction: () => {
            state.data.decks.splice(Math.min(index, state.data.decks.length), 0, deck);
            state.data.activeDeckId = deck.id;
            saveNow();
            renderAll();
            showToast("Deck restored.", { type: "success" });
          },
        });
      },
    });
  }

  function removeCard(cardId) {
    const deck = activeDeck();
    const index = deck.cards.findIndex((card) => card.id === cardId);
    if (index < 0) return;
    const [removed] = deck.cards.splice(index, 1);
    touchDeck(deck);
    if (state.editor?.cardId === cardId) closeModal("editor", { restoreFocus: false });
    saveNow();
    renderAll();
    showToast(`Removed “${removed.term || "card"}”.`, {
      actionLabel: "Undo",
      timeout: 8000,
      onAction: () => {
        const targetDeck = findDeck(deck.id);
        if (!targetDeck) {
          showToast("That deck no longer exists.", { type: "error" });
          return;
        }
        if (!targetDeck.cards.some((card) => card.id === removed.id)) {
          targetDeck.cards.splice(Math.min(index, targetDeck.cards.length), 0, removed);
          touchDeck(targetDeck);
          saveNow();
          renderAll();
          showToast("Card restored.", { type: "success" });
        }
      },
    });
  }

  /* ========================================================================
     Card editor
     ======================================================================== */

  function blankCardDraft(order) {
    return {
      id: uid("card"),
      term: "",
      phonetic: "",
      partOfSpeech: "",
      definition: "",
      example: "",
      synonyms: [],
      antonyms: [],
      senses: [],
      source: null,
      order,
      addedAt: nowIso(),
      updatedAt: nowIso(),
      lookupError: "",
    };
  }

  function defaultLookupSourceForCard(card) {
    if (card?.source && isMerriam(card.source)) return "mw";
    if (card?.source && isWiktionary(card.source)) return "wiktionary";
    return dom.sourceSelect.value || "auto";
  }

  function openEditor(cardId = null) {
    if (!cardId && guardBatch()) return;
    const deck = activeDeck();
    let card = null;
    if (cardId) {
      card = deck.cards.find((item) => item.id === cardId) || null;
      if (!card) {
        showToast("That card could not be found.", { type: "error" });
        return;
      }
    }
    const draft = card ? deepClone(card) : blankCardDraft(nextOrder(deck));
    state.editor = {
      mode: card ? "edit" : "new",
      deckId: deck.id,
      cardId: card ? card.id : null,
      original: card ? deepClone(card) : null,
      draft,
      dirty: false,
      lookupBusy: false,
    };

    dom.editorKicker.textContent = card ? "Card details" : "New card";
    dom.editorTitle.textContent = card ? "Edit card" : "Add a card";
    dom.editorDeleteBtn.hidden = !card;
    dom.editorSaveBtn.textContent = card ? "Save card" : "Add card";
    dom.editorSource.value = defaultLookupSourceForCard(draft);
    dom.lookupFeedback.hidden = true;
    dom.lookupFeedback.textContent = "";
    dom.lookupFeedback.className = "feedback";
    dom.sensesToggle.setAttribute("aria-expanded", "false");
    dom.sensesList.hidden = true;

    fillEditorForm(draft);
    openModal("editor");
    window.setTimeout(() => {
      dom.efTerm.focus();
      if (!card) dom.efTerm.select();
    }, 30);
    if (!card) {
      dom.lookupFeedback.hidden = true;
    } else if (!draft.definition && draft.lookupError) {
      setEditorFeedback("error", draft.lookupError);
    }
  }

  function fillEditorForm(draft) {
    dom.efTerm.value = draft.term || "";
    dom.efPos.value = draft.partOfSpeech || "";
    dom.efPhonetic.value = draft.phonetic || "";
    dom.efDefinition.value = draft.definition || "";
    dom.efExample.value = draft.example || "";
    dom.efSynonyms.value = (draft.synonyms || []).join(", ");
    dom.efAntonyms.value = (draft.antonyms || []).join(", ");
    renderEditorSenses();
    updateEditorPreview();
    updateEditorCredit();
  }

  function readEditorFields() {
    return {
      term: cleanText(dom.efTerm.value, 120),
      partOfSpeech: cleanText(dom.efPos.value, 80),
      phonetic: cleanText(dom.efPhonetic.value, 160),
      definition: cleanText(dom.efDefinition.value, 6000),
      example: cleanText(dom.efExample.value, 500),
      synonyms: normalizeWordArray(dom.efSynonyms.value, 20),
      antonyms: normalizeWordArray(dom.efAntonyms.value, 20),
    };
  }

  function syncDraftFromFields() {
    if (!state.editor) return;
    const fields = readEditorFields();
    Object.assign(state.editor.draft, fields);
    state.editor.dirty = true;
    updateEditorPreview();
    updateSenseActive();
  }

  function updateEditorPreview() {
    if (!state.editor) return;
    const draft = state.editor.draft;
    dom.epSource.textContent = draft.source?.label || "Manual";
    dom.epIndex.textContent = state.editor.mode === "edit" ? editorCardNumber(state.editor.cardId) : "NEW";
    dom.epWord.textContent = draft.term || "word";
    dom.epWord.classList.toggle("long-word", (draft.term || "").length > 18);
    dom.epPhon.textContent = draft.phonetic || "";
    dom.epPos.textContent = draft.partOfSpeech || "";
    dom.epDef.textContent = draft.definition || "The definition will appear here.";

    dom.epLists.textContent = "";
    const addRow = (label, words) => {
      if (!words.length) return;
      const row = document.createElement("div");
      row.className = "ep-list-row";
      const labelEl = document.createElement("b");
      labelEl.textContent = label;
      const value = document.createElement("span");
      const shown = words.slice(0, 4);
      value.textContent = `${shown.join(" · ")}${words.length > shown.length ? ` +${words.length - shown.length}` : ""}`;
      row.append(labelEl, value);
      dom.epLists.appendChild(row);
    };
    addRow("Near", draft.synonyms || []);
    addRow("Opposite", draft.antonyms || []);
    dom.editorSourceLine.innerHTML = draft.source
      ? `Definition from ${sourceCreditHTML(draft.source)}`
      : "Custom card — no dictionary source.";
    updateEditorCredit();
  }

  function updateEditorCredit() {
    if (!state.editor) return;
    const source = state.editor.draft.source;
    if (source) {
      dom.editorCredit.innerHTML = `Definitions are sourced from ${sourceCreditHTML(
        source
      )}. Near and opposite words may be refined with Datamuse. Review before printing.`;
    } else {
      dom.editorCredit.textContent =
        "No dictionary source attached. You can write a definition yourself, or fetch one from the dictionary.";
    }
  }

  function editorCardNumber(cardId) {
    const deck = findDeck(state.editor?.deckId) || activeDeck();
    const ordered = deck.cards.slice().sort(byOrder);
    const index = ordered.findIndex((card) => card.id === cardId);
    return index >= 0 ? String(index + 1).padStart(2, "0") : "—";
  }

  function renderEditorSenses() {
    if (!state.editor) return;
    const senses = state.editor.draft.senses || [];
    const show = senses.length > 1;
    dom.sensesBlock.hidden = !show;
    dom.sensesCount.textContent = senses.length;
    dom.sensesList.innerHTML = senses
      .map((sense, index) => {
        const current =
          cleanText(sense.definition).toLocaleLowerCase() ===
          cleanText(state.editor.draft.definition).toLocaleLowerCase();
        return `
          <button type="button" class="sense-option${current ? " is-current" : ""}" data-sense-index="${index}">
            <span class="sense-option-top">
              <span class="sense-option-pos">${escapeHTML(sense.partOfSpeech || "sense")}</span>
              ${current ? '<span class="sense-option-tag">current</span>' : ""}
            </span>
            <p>${escapeHTML(sense.definition)}</p>
          </button>
        `;
      })
      .join("");
  }

  function updateSenseActive() {
    if (!state.editor) return;
    const current = cleanText(dom.efDefinition.value).toLocaleLowerCase();
    for (const option of $$(".sense-option", dom.sensesList)) {
      const sense = state.editor.draft.senses[Number(option.dataset.senseIndex)];
      const active = sense && cleanText(sense.definition).toLocaleLowerCase() === current;
      option.classList.toggle("is-current", !!active);
    }
  }

  function applySense(index) {
    if (!state.editor) return;
    const sense = state.editor.draft.senses[index];
    if (!sense) return;
    state.editor.draft.partOfSpeech = sense.partOfSpeech || "";
    state.editor.draft.definition = sense.definition || "";
    state.editor.draft.example = sense.example || "";
    state.editor.draft.synonyms = [...(sense.synonyms || [])];
    state.editor.draft.antonyms = [...(sense.antonyms || [])];
    dom.efPos.value = state.editor.draft.partOfSpeech;
    dom.efDefinition.value = state.editor.draft.definition;
    dom.efExample.value = state.editor.draft.example;
    dom.efSynonyms.value = state.editor.draft.synonyms.join(", ");
    dom.efAntonyms.value = state.editor.draft.antonyms.join(", ");
    state.editor.dirty = true;
    updateEditorPreview();
    updateSenseActive();
  }

  function setEditorFeedback(type, message, suggestions = []) {
    dom.lookupFeedback.hidden = false;
    dom.lookupFeedback.className = `feedback${type ? ` is-${type}` : ""}`;
    dom.lookupFeedback.textContent = "";
    const text = document.createElement("span");
    text.textContent = message;
    dom.lookupFeedback.appendChild(text);
    if (suggestions.length) {
      const row = document.createElement("div");
      row.className = "suggestion-row";
      const label = document.createElement("span");
      label.textContent = "Did you mean:";
      row.appendChild(label);
      for (const suggestion of suggestions.slice(0, 4)) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "suggestion-chip";
        button.dataset.suggestion = suggestion;
        button.textContent = suggestion;
        row.appendChild(button);
      }
      dom.lookupFeedback.appendChild(row);
    }
  }

  async function performEditorLookup(termOverride = "") {
    if (!state.editor || state.editor.lookupBusy) return;
    const editor = state.editor;
    const term = cleanText(termOverride || dom.efTerm.value || editor.draft.term, 120);
    if (!term) {
      setEditorFeedback("error", "Add a word first, then fetch its definition.");
      dom.efTerm.focus();
      return;
    }
    const source = dom.editorSource.value || "auto";
    if (source === "mw" && !mwDictionaryConfigured()) {
      setEditorFeedback(
        "error",
        "Merriam-Webster needs an API key. Add one in Dictionary settings, or choose Wiktionary here."
      );
      return;
    }

    editor.lookupBusy = true;
    dom.editorLookupBtn.disabled = true;
    const originalLabel = dom.editorLookupBtn.innerHTML;
    dom.editorLookupBtn.textContent = "Fetching…";
    setEditorFeedback("loading", "Looking for the right definition…");

    try {
      const result = await fetchLookup(term, source);
      if (state.editor !== editor) return;
      const draft = editor.draft;
      draft.term = cleanText(result.term) || term;
      draft.phonetic = cleanText(result.phonetic, 160);
      draft.partOfSpeech = cleanText(result.partOfSpeech, 80);
      draft.definition = cleanText(result.definition, 6000);
      draft.example = cleanText(result.example, 500);
      draft.synonyms = normalizeWordArray(result.synonyms, 20);
      draft.antonyms = normalizeWordArray(result.antonyms, 20);
      draft.senses = normalizeSenses(result.senses);
      draft.source = normalizeSource(result.source);
      draft.lookupError = "";
      editor.dirty = true;
      fillEditorForm(draft);
      const sourceLabel = draft.source?.label || "the dictionary";
      setEditorFeedback(
        "ok",
        `Found ${plural(draft.senses.length || 1, "sense")} from ${sourceLabel}. Pick a different sense below if needed.`
      );
    } catch (error) {
      if (error?.name === "AbortError" || state.editor !== editor) return;
      const suggestions = Array.isArray(error?.suggestions) ? error.suggestions : [];
      setEditorFeedback("error", humanizeError(error), suggestions);
    } finally {
      editor.lookupBusy = false;
      dom.editorLookupBtn.disabled = false;
      dom.editorLookupBtn.innerHTML = originalLabel;
    }
  }

  function saveEditor() {
    if (!state.editor) return;
    const deck = findDeck(state.editor.deckId) || activeDeck();
    const fields = readEditorFields();
    if (!fields.term) {
      setEditorFeedback("error", "A card needs a word.");
      dom.efTerm.focus();
      return;
    }
    if (!/\p{L}/u.test(fields.term)) {
      setEditorFeedback("error", "That doesn’t look like a word.");
      dom.efTerm.focus();
      return;
    }
    const key = wordKey(fields.term);
    const duplicate = deck.cards.find(
      (card) => card.id !== state.editor.cardId && wordKey(card.term) === key
    );
    if (duplicate) {
      setEditorFeedback("error", `“${fields.term}” is already in this deck.`);
      dom.efTerm.focus();
      return;
    }

    const draft = state.editor.draft;
    const updated = {
      ...draft,
      ...fields,
      source: draft.source || null,
      senses: draft.senses || [],
      lookupError: fields.definition ? "" : draft.lookupError || "",
      updatedAt: nowIso(),
    };

    if (state.editor.mode === "edit") {
      const index = deck.cards.findIndex((card) => card.id === state.editor.cardId);
      if (index < 0) {
        showToast("That card could not be found.", { type: "error" });
        closeModal("editor");
        return;
      }
      updated.id = deck.cards[index].id;
      updated.addedAt = deck.cards[index].addedAt;
      updated.order = deck.cards[index].order;
      deck.cards[index] = updated;
    } else {
      updated.id = draft.id || uid("card");
      updated.addedAt = draft.addedAt || nowIso();
      updated.order = Number.isFinite(draft.order) ? draft.order : nextOrder(deck);
      deck.cards.push(updated);
    }
    touchDeck(deck);
    saveNow();
    const wasNew = state.editor.mode === "new";
    closeModal("editor");
    renderAll();
    showToast(wasNew ? "Card added." : "Card saved.", { type: "success", timeout: 2600 });
  }

  function deleteEditorCard() {
    if (!state.editor || state.editor.mode !== "edit") return;
    const cardId = state.editor.cardId;
    closeModal("editor", { restoreFocus: false });
    removeCard(cardId);
  }

  /* ========================================================================
     Dictionary settings
     ======================================================================== */

  async function loadSettings(options = {}) {
    const { quiet = false } = options;
    try {
      const payload = await requestJSON("/api/settings");
      state.settings = payload;
      if (!state.data.prefs.source && payload.defaultSource) {
        state.data.prefs.source = payload.defaultSource;
        dom.sourceSelect.value = payload.defaultSource;
        scheduleSave(0);
      }
      updateSourceHint();
      updateSourceSelectLabels();
      return payload;
    } catch (error) {
      if (!quiet) showToast(humanizeError(error), { type: "error" });
      state.settings = null;
      updateSourceHint();
      return null;
    }
  }

  function clearMwTestResults() {
    if (!dom.mwTestResults) return;
    dom.mwTestResults.hidden = true;
    dom.mwTestResults.innerHTML = "";
  }

  function renderMwTestResults(results, errorMessage = "") {
    if (!dom.mwTestResults) return;
    dom.mwTestResults.hidden = false;
    dom.mwTestResults.innerHTML = "";
    if (errorMessage) {
      const row = document.createElement("div");
      row.className = "mw-test-row is-error";
      const dot = document.createElement("span");
      dot.className = "test-dot";
      const text = document.createElement("span");
      text.textContent = errorMessage;
      row.append(dot, text);
      dom.mwTestResults.appendChild(row);
      return;
    }
    for (const [key, label] of [
      ["dictionary", "Dictionary"],
      ["thesaurus", "Thesaurus"],
    ]) {
      const result = results?.[key] || { ok: false, message: "No result." };
      const row = document.createElement("div");
      row.className = `mw-test-row ${result.ok ? "is-ok" : "is-error"}`;
      const dot = document.createElement("span");
      dot.className = "test-dot";
      const name = document.createElement("b");
      name.textContent = label;
      const text = document.createElement("span");
      text.textContent = result.message || (result.ok ? "Connected." : "Not connected.");
      row.append(dot, name, text);
      dom.mwTestResults.appendChild(row);
    }
  }

  function renderKeyInput(input, info, productName, envName) {
    if (!input) return;
    input.value = "";
    if (info.source === "environment") {
      input.disabled = true;
      input.placeholder = `Set by the ${envName} environment variable`;
    } else {
      input.disabled = false;
      input.placeholder = info.hint || `Paste your ${productName} API key`;
    }
  }

  function renderSettings() {
    const settings = state.settings;
    const defaultSource = settings?.defaultSource || "auto";
    for (const radio of $$('input[name="defaultSource"]', dom.sourceChoices)) {
      radio.checked = radio.value === defaultSource;
    }

    const { dictionary, thesaurus } = mwKeyState();
    renderKeyInput(dom.mwKeyInput, dictionary, "Dictionary", "MW_API_KEY");
    renderKeyInput(dom.mwThesaurusKeyInput, thesaurus, "Thesaurus", "MW_THESAURUS_API_KEY");

    const hasSavedKey = dictionary.source === "saved" || thesaurus.source === "saved";
    dom.clearMwKeyBtn.hidden = !hasSavedKey;
    if (dictionary.configured && thesaurus.configured) {
      dom.mwKeyStatusPill.textContent = "Both keys set";
      dom.mwKeyStatusPill.className = "status-pill";
    } else if (dictionary.configured) {
      dom.mwKeyStatusPill.textContent = "Dictionary key set";
      dom.mwKeyStatusPill.className = "status-pill";
    } else if (thesaurus.configured) {
      dom.mwKeyStatusPill.textContent = "Thesaurus key set";
      dom.mwKeyStatusPill.className = "status-pill warn";
    } else {
      dom.mwKeyStatusPill.textContent = "Not connected";
      dom.mwKeyStatusPill.className = "status-pill quiet";
    }

    if (dictionary.configured && thesaurus.configured) {
      dom.mwKeyStatus.textContent =
        "Dictionary and Thesaurus keys are set. Use Test keys to verify both connections. New Merriam-Webster lookups use both; Datamuse supplements near words.";
      dom.mwKeyStatus.className = "settings-status";
    } else if (dictionary.configured) {
      dom.mwKeyStatus.textContent =
        "Dictionary key is set. Use Test keys to verify it. Add a Thesaurus key for Merriam-Webster near and opposite words; Datamuse currently fills those.";
      dom.mwKeyStatus.className = "settings-status";
    } else if (thesaurus.configured) {
      dom.mwKeyStatus.textContent =
        "Thesaurus key is set, but a Dictionary key is also required before Merriam-Webster can supply definitions. Use Test keys to verify it.";
      dom.mwKeyStatus.className = "settings-status";
    } else {
      dom.mwKeyStatus.textContent =
        "No Merriam-Webster keys are set. Wiktionary remains available without a key.";
      dom.mwKeyStatus.className = "settings-status";
    }

    const cacheCount = Number(settings?.cacheCount || 0);
    dom.cacheCountPill.textContent = `${cacheCount} ${cacheCount === 1 ? "entry" : "entries"}`;
  }

  async function openSettings() {
    closeMenus();
    if (!state.settings) {
      await loadSettings({ quiet: true });
    }
    renderSettings();
    clearMwTestResults();
    openModal("settings");
  }

  async function testMwKeys() {
    const dictionaryKey = dom.mwKeyInput.disabled ? "" : dom.mwKeyInput.value.trim();
    const thesaurusKey = dom.mwThesaurusKeyInput.disabled
      ? ""
      : dom.mwThesaurusKeyInput.value.trim();
    const original = dom.testMwKeysBtn.textContent;
    dom.testMwKeysBtn.disabled = true;
    dom.testMwKeysBtn.textContent = "Testing…";
    dom.mwTestResults.hidden = false;
    dom.mwTestResults.innerHTML = `
      <div class="mw-test-row is-pending"><span class="test-dot"></span><b>Dictionary</b><span>Contacting Merriam-Webster…</span></div>
      <div class="mw-test-row is-pending"><span class="test-dot"></span><b>Thesaurus</b><span>Contacting Merriam-Webster…</span></div>
    `;
    try {
      const payload = await requestJSON("/api/mw-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dictionaryKey, thesaurusKey }),
      });
      renderMwTestResults(payload);
    } catch (error) {
      renderMwTestResults(null, humanizeError(error));
    } finally {
      dom.testMwKeysBtn.disabled = false;
      dom.testMwKeysBtn.textContent = original;
    }
  }

  async function saveSettings() {
    const selected = $('input[name="defaultSource"]:checked', dom.sourceChoices);
    const source = selected?.value || "auto";
    const dictionaryKey = dom.mwKeyInput.disabled ? "" : dom.mwKeyInput.value.trim();
    const thesaurusKey = dom.mwThesaurusKeyInput.disabled
      ? ""
      : dom.mwThesaurusKeyInput.value.trim();
    const original = dom.saveSettingsBtn.textContent;
    dom.saveSettingsBtn.disabled = true;
    dom.saveSettingsBtn.textContent = "Saving…";
    dom.mwKeyStatus.textContent = "";
    dom.mwKeyStatus.className = "settings-status";
    try {
      const body = { defaultSource: source };
      if (dictionaryKey) body.mwApiKey = dictionaryKey;
      if (thesaurusKey) body.mwThesaurusApiKey = thesaurusKey;
      const payload = await requestJSON("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      state.settings = payload;
      state.data.prefs.source = source;
      dom.sourceSelect.value = source;
      scheduleSave(0);
      updateSourceHint();
      updateSourceSelectLabels();
      renderSettings();
      clearMwTestResults();
      closeModal("settings");
      showToast(
        payload.cacheCleared
          ? "Dictionary settings saved. Lookup cache cleared so the new keys take effect."
          : "Dictionary settings saved.",
        { type: "success", timeout: 3400 }
      );
    } catch (error) {
      dom.mwKeyStatus.textContent = humanizeError(error);
      dom.mwKeyStatus.className = "settings-status is-error";
    } finally {
      dom.saveSettingsBtn.disabled = false;
      dom.saveSettingsBtn.textContent = original;
    }
  }

  async function clearMwKey() {
    dom.clearMwKeyBtn.disabled = true;
    try {
      const payload = await requestJSON("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearMwKeys: true }),
      });
      state.settings = payload;
      renderSettings();
      updateSourceHint();
      updateSourceSelectLabels();
      clearMwTestResults();
      showToast("Saved Merriam-Webster keys removed.", { type: "success" });
    } catch (error) {
      showToast(humanizeError(error), { type: "error" });
    } finally {
      dom.clearMwKeyBtn.disabled = false;
    }
  }

  async function clearCache() {
    dom.clearCacheBtn.disabled = true;
    try {
      const payload = await requestJSON("/api/cache/clear", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (state.settings) state.settings.cacheCount = payload.cacheCount ?? 0;
      const cacheCount = Number(payload.cacheCount ?? 0);
      dom.cacheCountPill.textContent = `${cacheCount} ${cacheCount === 1 ? "entry" : "entries"}`;
      showToast("Lookup cache cleared.", { type: "success", timeout: 2600 });
    } catch (error) {
      showToast(humanizeError(error), { type: "error" });
    } finally {
      dom.clearCacheBtn.disabled = false;
    }
  }

  /* ========================================================================
     Batch lookup queue
     ======================================================================== */

  function setBatchUIActive(active, mode = "generate") {
    dom.generateBtn.disabled = active;
    dom.sourceSelect.disabled = active;
    dom.batchStop.hidden = !active;
    dom.retryMissingBtn.disabled = active;
    if (active) {
      dom.generateLabel.textContent = "Looking up words…";
      dom.generateBtn.querySelector("kbd")?.setAttribute("aria-hidden", "true");
      window.clearTimeout(state.batchHideTimer);
    } else {
      dom.generateLabel.textContent = "Make flashcards";
      dom.generateBtn.querySelector("kbd")?.removeAttribute("aria-hidden");
    }
  }

  function isFatalLookupError(error) {
    return (
      !!error?.isNetwork ||
      ["mw_key_missing", "mw_key_invalid", "rate_limited"].includes(error?.code)
    );
  }

  function updateBatchProgress() {
    const batch = state.batch;
    if (!batch) return;
    const countText = `${batch.done} / ${batch.total}`;
    dom.batchCount.textContent = countText;
    dom.batchLabel.textContent = batch.cancelled ? "Stopping…" : batch.mode === "retry" ? "Retrying missing cards…" : "Looking up words…";
    const pct = batch.total ? Math.round((batch.done / batch.total) * 100) : 0;
    dom.batchBar.style.width = `${Math.min(100, pct)}%`;
    let detail = "";
    if (batch.cancelled) detail = "Stopping safely…";
    else if (batch.current) detail = `Fetching “${batch.current}”…`;
    else detail = "Starting…";
    const changed = batch.mode === "retry" ? batch.added : batch.created;
    if (changed || batch.failed) {
      detail += ` ${changed ? `${batch.mode === "retry" ? "Updated" : "Created"} ${changed}` : ""}${
        changed && batch.failed ? " · " : ""
      }${batch.failed ? `${batch.failed} to fix` : ""}`;
    }
    dom.batchDetail.textContent = detail;
    dom.batchStop.hidden = !batch.running || batch.cancelled;
  }

  async function runLookupQueue(entries, options) {
    if (!entries.length) return;
    if (state.batch?.running) return;
    const { deckId, source, mode = "generate", skipped = 0 } = options;
    const deck = findDeck(deckId);
    if (!deck) return;

    const batch = {
      running: true,
      cancelled: false,
      fatal: false,
      total: entries.length,
      done: 0,
      added: 0,
      created: 0,
      failed: 0,
      skipped,
      current: "",
      deckId,
      source,
      mode,
      controllers: new Set(),
      firstError: null,
      startedAt: Date.now(),
    };
    state.batch = batch;
    dom.batchProgress.hidden = false;
    dom.batchStop.hidden = false;
    updateBatchProgress();
    setBatchUIActive(true, mode);
    saveNow();

    let cursor = 0;
    const workerCount = Math.min(3, entries.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!batch.cancelled) {
        const index = cursor;
        cursor += 1;
        if (index >= entries.length) break;
        const entry = entries[index];
        const controller = new AbortController();
        batch.controllers.add(controller);
        batch.current = entry.word;
        updateBatchProgress();
        let lookupError = null;

        try {
          const result = await fetchLookup(entry.word, source, controller.signal);
          const targetDeck = findDeck(deckId);
          if (!targetDeck) {
            batch.cancelled = true;
            break;
          }
          if (mode === "generate") {
            const key = wordKey(result.term || entry.word);
            if (targetDeck.cards.some((card) => wordKey(card.term) === key)) {
              batch.skipped += 1;
            } else {
              targetDeck.cards.push(cardFromLookup(result, entry.order));
              batch.added += 1;
              batch.created += 1;
            }
          } else {
            const card = targetDeck.cards.find((item) => item.id === entry.cardId);
            if (card) {
              applyLookupToCard(card, result);
              batch.added += 1;
            }
          }
          touchDeck(targetDeck);
          scheduleSave();
          scheduleRender();
        } catch (error) {
          if (error?.name !== "AbortError") {
            lookupError = error;
            batch.failed += 1;
            if (!batch.firstError) batch.firstError = error;
            const targetDeck = findDeck(deckId);
            if (targetDeck) {
              if (mode === "generate") {
                const key = wordKey(entry.word);
                if (!targetDeck.cards.some((card) => wordKey(card.term) === key)) {
                  targetDeck.cards.push(blankCard(entry.word, entry.order, humanizeError(error)));
                  batch.created += 1;
                }
              } else {
                const card = targetDeck.cards.find((item) => item.id === entry.cardId);
                if (card) {
                  card.lookupError = humanizeError(error);
                  card.updatedAt = nowIso();
                }
              }
              touchDeck(targetDeck);
            }
            scheduleSave();
            scheduleRender();
          }
          if (isFatalLookupError(lookupError)) {
            batch.cancelled = true;
            batch.fatal = true;
            for (const activeController of batch.controllers) {
              if (activeController !== controller) activeController.abort();
            }
          }
        } finally {
          batch.controllers.delete(controller);
          batch.done += 1;
          batch.current = "";
          scheduleSave();
          scheduleRender();
          updateBatchProgress();
        }
      }
    });

    const workerResults = await Promise.allSettled(workers);
    const rejected = workerResults.find((result) => result.status === "rejected");
    if (rejected) {
      batch.failed += 1;
      if (!batch.firstError) batch.firstError = rejected.reason;
    }
    finalizeBatch();
  }

  function finalizeBatch() {
    const batch = state.batch;
    if (!batch) return;
    batch.running = false;
    setBatchUIActive(false, batch.mode);
    const completed = batch.done;
    const changed = batch.mode === "retry" ? batch.added : batch.created;
    const failed = batch.failed;
    const wasCancelled = batch.cancelled;
    const skipped = batch.skipped || 0;

    dom.batchLabel.textContent = wasCancelled ? "Stopped" : "Lookups finished";
    dom.batchBar.style.width = `${batch.total ? Math.round((completed / batch.total) * 100) : 0}%`;
    dom.batchStop.hidden = true;
    let summary = batch.mode === "retry" ? `Updated ${changed}` : `Created ${changed}`;
    if (skipped) summary += ` · skipped ${skipped}`;
    if (failed) summary += ` · ${failed} need attention`;
    dom.batchDetail.textContent = summary;
    dom.batchCount.textContent = `${completed} / ${batch.total}`;

    saveNow();
    renderAll();

    if (wasCancelled) {
      const errorMessage = batch.firstError ? humanizeError(batch.firstError) : "";
      const needsSettings = ["mw_key_missing", "mw_key_invalid", "rate_limited"].includes(
        batch.firstError?.code
      );
      showToast(
        `Stopped after ${completed} of ${batch.total}. ${summary}.${errorMessage ? ` ${errorMessage}` : ""}`,
        {
          type: batch.fatal ? "error" : "info",
          actionLabel: needsSettings ? "Settings" : "",
          onAction: needsSettings
            ? () => {
                void openSettings();
              }
            : null,
          timeout: 7000,
        }
      );
    } else if (failed) {
      const errorMessage = batch.firstError ? humanizeError(batch.firstError) : "Some lookups failed.";
      showToast(`${summary}. ${errorMessage}`, {
        type: "error",
        actionLabel: ["mw_key_missing", "mw_key_invalid"].includes(batch.firstError?.code)
          ? "Settings"
          : "",
        onAction: ["mw_key_missing", "mw_key_invalid"].includes(batch.firstError?.code)
          ? () => {
              void openSettings();
            }
          : null,
        timeout: 7000,
      });
    } else {
      showToast(`${summary}.`, { type: "success", timeout: 3200 });
    }

    window.clearTimeout(state.batchHideTimer);
    state.batchHideTimer = window.setTimeout(() => {
      if (!state.batch?.running) dom.batchProgress.hidden = true;
    }, 5600);
  }

  function stopBatch() {
    const batch = state.batch;
    if (!batch?.running) return;
    batch.cancelled = true;
    dom.batchStop.hidden = true;
    for (const controller of batch.controllers) controller.abort();
    updateBatchProgress();
  }

  async function generateFromInput() {
    if (state.batch?.running) {
      showToast("A lookup run is already in progress.");
      return;
    }
    const parsed = parseWords(dom.wordInput.value);
    updateWordCount();
    if (!parsed.words.length) {
      showToast("Paste at least one word to make cards.");
      dom.wordInput.focus();
      return;
    }
    if (!state.settings) await loadSettings({ quiet: true });
    if (dom.sourceSelect.value === "mw" && !mwDictionaryConfigured()) {
      showToast("Add a Merriam-Webster key, or switch the source to Wiktionary.");
      await openSettings();
      return;
    }
    const deck = activeDeck();
    const existing = new Set(deck.cards.map((card) => wordKey(card.term)));
    const words = [];
    let skipped = 0;
    for (const word of parsed.words) {
      const key = wordKey(word);
      if (existing.has(key)) skipped += 1;
      else {
        existing.add(key);
        words.push(word);
      }
    }
    if (!words.length) {
      showToast("All of those words are already in this deck.");
      return;
    }
    if (parsed.invalid > 0) {
      showToast(`${parsed.invalid} entr${parsed.invalid === 1 ? "y was" : "ies were"} skipped because ${
        parsed.invalid === 1 ? "it doesn’t" : "they don’t"
      } look like a word.`, { type: "info", timeout: 3800 });
    }
    const baseOrder = nextOrder(deck);
    const entries = words.map((word, index) => ({ word, order: baseOrder + index }));
    await runLookupQueue(entries, {
      deckId: deck.id,
      source: dom.sourceSelect.value,
      mode: "generate",
      skipped,
    });
  }

  async function retryMissingCards() {
    if (state.batch?.running) {
      showToast("A lookup run is already in progress.");
      return;
    }
    if (!state.settings) await loadSettings({ quiet: true });
    if (dom.sourceSelect.value === "mw" && !mwDictionaryConfigured()) {
      showToast("Add a Merriam-Webster key, or switch the source to Wiktionary.");
      await openSettings();
      return;
    }
    const deck = activeDeck();
    const missing = deck.cards.filter((card) => !card.definition.trim()).sort(byOrder);
    if (!missing.length) {
      showToast("Every card in this deck already has a definition.");
      return;
    }
    const entries = missing.map((card) => ({ word: card.term, cardId: card.id, order: card.order }));
    await runLookupQueue(entries, {
      deckId: deck.id,
      source: dom.sourceSelect.value,
      mode: "retry",
    });
  }

  async function quickAddWord(word) {
    if (state.batch?.running) {
      showToast("Wait for the current lookup run to finish.");
      return;
    }
    if (!state.settings) await loadSettings({ quiet: true });
    if (dom.sourceSelect.value === "mw" && !mwDictionaryConfigured()) {
      showToast("Add a Merriam-Webster key, or switch the source to Wiktionary.");
      await openSettings();
      return;
    }
    const deck = activeDeck();
    if (deck.cards.some((card) => wordKey(card.term) === wordKey(word))) {
      showToast(`“${word}” is already in this deck.`);
      return;
    }
    const entries = [{ word, order: nextOrder(deck) }];
    await runLookupQueue(entries, {
      deckId: deck.id,
      source: dom.sourceSelect.value,
      mode: "generate",
    });
  }

  function cardFromLookup(result, order) {
    const timestamp = nowIso();
    return {
      id: uid("card"),
      term: cleanText(result.term),
      phonetic: cleanText(result.phonetic, 160),
      partOfSpeech: cleanText(result.partOfSpeech, 80),
      definition: cleanText(result.definition, 6000),
      example: cleanText(result.example, 500),
      synonyms: normalizeWordArray(result.synonyms, 20),
      antonyms: normalizeWordArray(result.antonyms, 20),
      senses: normalizeSenses(result.senses),
      source: normalizeSource(result.source),
      order,
      addedAt: timestamp,
      updatedAt: timestamp,
      lookupError: "",
    };
  }

  function blankCard(term, order, errorMessage = "") {
    const timestamp = nowIso();
    return {
      id: uid("card"),
      term: cleanText(term, 120),
      phonetic: "",
      partOfSpeech: "",
      definition: "",
      example: "",
      synonyms: [],
      antonyms: [],
      senses: [],
      source: null,
      order,
      addedAt: timestamp,
      updatedAt: timestamp,
      lookupError: cleanText(errorMessage, 500),
    };
  }

  function applyLookupToCard(card, result) {
    card.term = cleanText(result.term) || card.term;
    card.phonetic = cleanText(result.phonetic, 160);
    card.partOfSpeech = cleanText(result.partOfSpeech, 80);
    card.definition = cleanText(result.definition, 6000);
    card.example = cleanText(result.example, 500);
    card.synonyms = normalizeWordArray(result.synonyms, 20);
    card.antonyms = normalizeWordArray(result.antonyms, 20);
    card.senses = normalizeSenses(result.senses);
    card.source = normalizeSource(result.source);
    card.lookupError = "";
    card.updatedAt = nowIso();
  }

  /* ========================================================================
     CSV and JSON import / export
     ======================================================================== */

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function csvEscape(value) {
    const text = String(value ?? "");
    if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
  }

  function deckToCSV(deck) {
    const header = [
      "term",
      "pronunciation",
      "part_of_speech",
      "definition",
      "example",
      "synonyms",
      "antonyms",
      "source",
    ];
    const rows = deck.cards
      .slice()
      .sort(byOrder)
      .map((card) => [
        card.term,
        card.phonetic,
        card.partOfSpeech,
        card.definition,
        card.example,
        card.synonyms.join("; "),
        card.antonyms.join("; "),
        card.source?.label || "Custom",
      ]);
    return `﻿${[header, ...rows].map((row) => row.map(csvEscape).join(",")).join("\r\n")}`;
  }

  function downloadCurrentDeckCSV() {
    if (guardBatch()) return;
    const deck = activeDeck();
    if (!deck.cards.length) {
      showToast("There are no cards to export yet.");
      return;
    }
    downloadBlob(new Blob([deckToCSV(deck)], { type: "text/csv;charset=utf-8" }), `${slugify(deck.title)}.csv`);
    closeMenus();
    showToast("CSV downloaded.", { type: "success", timeout: 2600 });
  }

  function downloadCurrentDeckJSON() {
    if (guardBatch()) return;
    const deck = activeDeck();
    if (!deck.cards.length) {
      showToast("There are no cards to export yet.");
      return;
    }
    const payload = {
      app: "cardstudio",
      version: DATA_VERSION,
      exportedAt: nowIso(),
      deck,
    };
    downloadBlob(
      new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" }),
      `${slugify(deck.title)}.json`
    );
    closeMenus();
    showToast("Deck JSON downloaded.", { type: "success", timeout: 2600 });
  }

  function downloadAllDecksJSON() {
    if (guardBatch()) return;
    const payload = {
      app: "cardstudio",
      version: DATA_VERSION,
      exportedAt: nowIso(),
      decks: state.data.decks,
    };
    downloadBlob(
      new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" }),
      `cardstudio-backup-${new Date().toISOString().slice(0, 10)}.json`
    );
    closeMenus();
    showToast("Backup of all decks downloaded.", { type: "success", timeout: 3000 });
  }

  function parseCSV(text) {
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    const source = text.replace(/^﻿/, "");
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index];
      if (inQuotes) {
        if (char === '"') {
          if (source[index + 1] === '"') {
            field += '"';
            index += 1;
          } else {
            inQuotes = false;
          }
        } else {
          field += char;
        }
      } else if (char === '"') {
        inQuotes = true;
      } else if (char === ",") {
        row.push(field);
        field = "";
      } else if (char === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else if (char !== "\r") {
        field += char;
      }
    }
    if (field.length || row.length) {
      row.push(field);
      rows.push(row);
    }
    return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
  }

  const CSV_HEADERS = {
    term: ["term", "word", "front", "prompt"],
    definition: ["definition", "meaning", "back", "answer"],
    pronunciation: ["pronunciation", "phonetic", "ipa"],
    partOfSpeech: ["partofspeech", "pos", "type"],
    example: ["example", "sentence", "usage"],
    synonyms: ["synonyms", "synonym", "similar", "similarwords", "related"],
    antonyms: ["antonyms", "antonym", "opposite", "oppositewords"],
    source: ["source", "dictionary"],
  };

  function normalizeHeader(value) {
    return String(value || "")
      .toLocaleLowerCase()
      .replace(/[\s_-]+/g, "");
  }

  function splitImportedList(value) {
    if (!value) return [];
    if (/[;|]/.test(value)) return value.split(/[;|]+/);
    return value.split(",");
  }

  function makeSourceFromLabel(label) {
    const text = cleanText(label);
    if (!text || /^custom$/i.test(text)) return null;
    if (/merriam/i.test(text)) {
      return normalizeSource({
        id: "merriam-webster",
        label: "Merriam-Webster",
        url: "https://www.merriam-webster.com/",
        license: "Merriam-Webster",
      });
    }
    if (/wiktionary/i.test(text)) {
      return normalizeSource({
        id: "wiktionary",
        label: "Wiktionary",
        url: "https://en.wiktionary.org/",
        license: "CC BY-SA 4.0",
      });
    }
    return normalizeSource({ id: "imported", label: text });
  }

  function importedCardFromValues(values, order) {
    const card = normalizeCard(
      {
        term: values.term,
        pronunciation: values.pronunciation,
        partOfSpeech: values.partOfSpeech,
        definition: values.definition,
        example: values.example,
        synonyms: normalizeWordArray(values.synonyms),
        antonyms: normalizeWordArray(values.antonyms),
        source: makeSourceFromLabel(values.source),
        order,
      },
      order,
      { freshId: true }
    );
    return card;
  }

  function importCSV(text, filename) {
    const rows = parseCSV(text);
    if (!rows.length) throw new Error("The CSV is empty.");
    const first = rows[0].map(normalizeHeader);
    const hasHeader = first.some((cell) =>
      Object.values(CSV_HEADERS).some((aliases) => aliases.includes(cell))
    );
    const headerRow = hasHeader ? rows[0] : null;
    const dataRows = hasHeader ? rows.slice(1) : rows;
    const indexes = {};
    if (hasHeader) {
      for (const [key, aliases] of Object.entries(CSV_HEADERS)) {
        indexes[key] = first.findIndex((cell) => aliases.includes(cell));
      }
    } else {
      Object.assign(indexes, {
        term: 0,
        definition: 1,
        pronunciation: 2,
        partOfSpeech: 3,
        example: 4,
        synonyms: 5,
        antonyms: 6,
        source: 7,
      });
    }
    if (indexes.term < 0) throw new Error("The CSV needs a term or word column.");

    const cards = [];
    const seen = new Set();
    let skipped = 0;
    dataRows.forEach((row, index) => {
      const values = {};
      for (const key of Object.keys(CSV_HEADERS)) {
        const cellIndex = indexes[key];
        values[key] = cellIndex >= 0 ? cleanText(row[cellIndex], 6000) : "";
      }
      values.synonyms = splitImportedList(values.synonyms).join(", ");
      values.antonyms = splitImportedList(values.antonyms).join(", ");
      const card = importedCardFromValues(values, index);
      if (!card || !card.term) {
        skipped += 1;
        return;
      }
      const key = wordKey(card.term);
      if (seen.has(key)) {
        skipped += 1;
        return;
      }
      seen.add(key);
      cards.push(card);
    });

    if (!cards.length) throw new Error("No cards with words were found in that CSV.");
    const rawTitle = cleanText(filename.replace(/\.csv$/i, "").replace(/[_-]+/g, " "), 100) || "Imported deck";
    const baseTitle = rawTitle.charAt(0).toLocaleUpperCase() + rawTitle.slice(1);
    const deck = {
      id: uid("deck"),
      title: nextDeckTitle(baseTitle),
      cards,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    return { decks: [deck], skipped };
  }

  function extractDecksFromJSON(parsed) {
    if (Array.isArray(parsed)) {
      if (parsed.length && parsed.every((item) => item && typeof item === "object" && Array.isArray(item.cards))) {
        return parsed;
      }
      if (parsed.some((item) => item && typeof item === "object" && (item.term || item.word))) {
        return [{ title: "Imported deck", cards: parsed }];
      }
      return [];
    }
    if (!parsed || typeof parsed !== "object") return [];
    if (Array.isArray(parsed.decks)) return parsed.decks;
    if (parsed.deck && typeof parsed.deck === "object" && Array.isArray(parsed.deck.cards)) return [parsed.deck];
    if (Array.isArray(parsed.cards)) return [parsed];
    return [];
  }

  function importJSON(text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("That JSON file could not be read.");
    }
    const decksRaw = extractDecksFromJSON(parsed);
    if (!decksRaw.length) throw new Error("No card decks were found in that JSON file.");
    let totalCards = 0;
    const decks = decksRaw
      .map((raw) => normalizeDeck(raw, 0, { freshId: true }))
      .filter((deck) => deck && deck.cards.length)
      .map((deck) => {
        totalCards += deck.cards.length;
        deck.title = nextDeckTitle(deck.title || "Imported deck");
        deck.createdAt = nowIso();
        deck.updatedAt = nowIso();
        return deck;
      });
    if (!decks.length) throw new Error("No cards were found in that JSON file.");
    return { decks, totalCards };
  }

  async function handleImportFile(file) {
    if (!file) return;
    if (guardBatch()) {
      dom.fileInput.value = "";
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      showToast("That file is too large (12 MB maximum).", { type: "error" });
      dom.fileInput.value = "";
      return;
    }
    try {
      const text = await file.text();
      const content = text.replace(/^﻿/, "");
      const trimmed = content.trim();
      const isJSON =
        /\.json$/i.test(file.name) ||
        file.type.includes("json") ||
        trimmed.startsWith("{") ||
        trimmed.startsWith("[");
      const result = isJSON ? importJSON(content) : importCSV(content, file.name);
      const importedDecks = result.decks.map((deck) => normalizeDeck(deck, 0, { freshId: true }));
      const cardCount = importedDecks.reduce((sum, deck) => sum + deck.cards.length, 0);
      for (const deck of importedDecks) {
        deck.title = nextDeckTitle(deck.title || "Imported deck");
        state.data.decks.push(deck);
      }
      state.data.activeDeckId = importedDecks[importedDecks.length - 1].id;
      state.filter = "all";
      state.search = "";
      dom.searchInput.value = "";
      saveNow();
      renderAll();
      const deckLabel = plural(importedDecks.length, "deck");
      const skipped = result.skipped ? ` · ${result.skipped} skipped` : "";
      showToast(`Imported ${plural(cardCount, "card")} in ${deckLabel}${skipped}.`, {
        type: "success",
        timeout: 4200,
      });
    } catch (error) {
      showToast(error?.message || "That file could not be imported.", { type: "error", timeout: 6000 });
    } finally {
      dom.fileInput.value = "";
    }
  }

  /* ========================================================================
     Print engine
     ======================================================================== */

  function getPrintCards() {
    const deck = activeDeck();
    return deck.cards
      .slice()
      .sort(byOrder)
      .filter((card) => card.term.trim() && (state.print.includeMissing || card.definition.trim()));
  }

  function pageCreditLine(cards) {
    const sources = cards.map((card) => card.source).filter(Boolean);
    const parts = [];
    const wikSources = sources.filter((source) => isWiktionary(source));
    if (wikSources.length) {
      const licenses = [...new Set(wikSources.map((source) => source.license).filter(Boolean))];
      const vias = [...new Set(wikSources.map((source) => source.via).filter(Boolean))];
      parts.push(
        `Wiktionary${licenses.length ? ` (${licenses.join(" / ")}; en.wiktionary.org)` : " (en.wiktionary.org)"}${
          vias.length ? ` via ${vias.join(", ")}` : ""
        }`
      );
    }
    const usedMWThesaurus = sources.some((source) => isMerriam(source) && source.thesaurus);
    if (sources.some((source) => isMerriam(source))) {
      parts.push(
        usedMWThesaurus
          ? "Merriam-Webster Dictionary & Thesaurus (merriam-webster.com)"
          : "Merriam-Webster (merriam-webster.com)"
      );
    }
    const otherLabels = [
      ...new Set(
        sources
          .filter((source) => !isWiktionary(source) && !isMerriam(source))
          .map((source) => source.label)
          .filter(Boolean)
      ),
    ];
    if (otherLabels.length) parts.push(otherLabels.join(", "));
    if (!parts.length) return "Definitions: custom · CardStudio";
    const usedDatamuse = sources.some((source) =>
      /FreeDictionaryAPI|dictionaryapi\.dev|Merriam-Webster/i.test(source.via || "")
    );
    const supplemental = usedDatamuse
      ? usedMWThesaurus
        ? " · Supplemental words: Datamuse (datamuse.com)"
        : " · Thesaurus: Datamuse (datamuse.com)"
      : "";
    return `Definitions: ${parts.join(" · ")}${supplemental}`;
  }

  function printCardMarkup(card, side, number, opts) {
    const mid = `pc-${side}`;
    const top = `
      <div class="pc-topline">
        <span>${String(number).padStart(2, "0")}</span>
        <span>${side === "back" ? "" : ""}</span>
      </div>
    `;
    if (side === "front") {
      return `
        <section class="${mid} print-card pc-front" data-card-id="${escapeHTML(card.id)}">
          ${top}
          <div class="pc-front-center">
            <div class="pc-word ${card.term.length > 28 ? "word-xlong" : card.term.length > 16 ? "word-long" : ""}">${escapeHTML(
              card.term
            )}</div>
            ${opts.phonetic && card.phonetic ? `<div class="pc-phon">${escapeHTML(card.phonetic)}</div>` : ""}
            ${card.partOfSpeech ? `<div class="pc-pos">${escapeHTML(card.partOfSpeech)}</div>` : ""}
          </div>
          <div class="pc-front-rule"></div>
        </section>
      `;
    }

    const missing = !card.definition.trim();
    const rows = [];
    if (opts.synonyms && card.synonyms.length) {
      rows.push(
        `<div class="pc-list-row"><span class="pc-list-label">Near</span><span class="pc-list-values">${escapeHTML(
          card.synonyms.slice(0, 4).join(" · ")
        )}</span></div>`
      );
    }
    if (opts.antonyms && card.antonyms.length) {
      rows.push(
        `<div class="pc-list-row"><span class="pc-list-label">Opposite</span><span class="pc-list-values">${escapeHTML(
          card.antonyms.slice(0, 4).join(" · ")
        )}</span></div>`
      );
    }
    const sourceLine =
      opts.source && card.source
        ? `<div class="pc-source">${escapeHTML(printSourceLabel(card.source))}</div>`
        : "";

    return `
      <section class="${mid} print-card pc-back" data-card-id="${escapeHTML(card.id)}">
        ${top}
        <div class="pc-back-head">
          <span class="pc-back-word">${escapeHTML(card.term)}</span>
          <span class="pc-back-pos">${escapeHTML(card.partOfSpeech || "")}</span>
        </div>
        <div class="pc-back-body">
          ${
            missing
              ? '<p class="pc-def">Write the definition.</p><div class="pc-write-lines"></div>'
              : `<p class="pc-def">${escapeHTML(card.definition)}</p>`
          }
          ${opts.example && card.example && !missing ? `<p class="pc-example">“${escapeHTML(card.example)}”</p>` : ""}
          ${rows.length ? `<div class="pc-lists">${rows.join("")}</div>` : ""}
        </div>
        ${sourceLine}
      </section>
    `;
  }

  function chunkArray(items, size) {
    const chunks = [];
    for (let index = 0; index < items.length; index += size) {
      chunks.push(items.slice(index, index + size));
    }
    return chunks;
  }

  function padSlots(cards, size) {
    const slots = cards.slice();
    while (slots.length < size) slots.push(null);
    return slots;
  }

  function mirrorSlots(slots, rows, cols, mirror = "long") {
    const result = new Array(rows * cols).fill(null);
    slots.forEach((card, index) => {
      if (!card) return;
      const row = Math.floor(index / cols);
      const col = index % cols;
      const mirroredCol = mirror === "short" ? col : cols - 1 - col;
      const mirroredRow = mirror === "short" ? rows - 1 - row : row;
      result[mirroredRow * cols + mirroredCol] = card;
    });
    return result;
  }

  function buildPrintModel(cards) {
    const opts = state.print;
    const paper = PAPER[opts.paper] || PAPER.a4;
    const mode = opts.mode === "fold" ? "fold" : "duplex";
    const density = Number(opts.density) || (mode === "fold" ? 4 : 4);
    const cols = mode === "fold" ? 1 : 2;
    const rows = mode === "fold" ? density : Math.max(1, Math.floor(density / 2));
    const perPage = mode === "fold" ? density : rows * cols;
    const chunks = chunkArray(cards, perPage);
    const totalSheets = chunks.length;
    const credit = pageCreditLine(cards);
    const numberedCards = cards.slice().sort(byOrder);
    const numberById = new Map(numberedCards.map((card, index) => [card.id, index + 1]));
    const pages = [];

    chunks.forEach((chunk, sheetIndex) => {
      if (mode === "fold") {
        pages.push({
          kind: "fold",
          slots: chunk,
          sheetIndex: sheetIndex + 1,
          totalSheets,
        });
      } else {
        const frontSlots = padSlots(chunk, perPage);
        pages.push({
          kind: "front",
          slots: frontSlots,
          sheetIndex: sheetIndex + 1,
          totalSheets,
        });
        pages.push({
          kind: "back",
          slots: mirrorSlots(frontSlots, rows, cols, opts.mirror),
          sheetIndex: sheetIndex + 1,
          totalSheets,
        });
      }
    });

    return {
      cards,
      pages,
      paper,
      mode,
      density,
      rows,
      cols,
      perPage,
      totalSheets,
      credit,
      numberById,
    };
  }

  function printPageCaption(page, model) {
    const paper = model.paper.label;
    if (page.kind === "front") {
      return `Front · sheet ${page.sheetIndex} of ${page.totalSheets} <span>${paper} · ${model.density} cards / sheet</span>`;
    }
    if (page.kind === "back") {
      return `Back · sheet ${page.sheetIndex} of ${page.totalSheets} <span>${paper} · flip on ${
        state.print.mirror === "short" ? "short" : "long"
      } edge</span>`;
    }
    return `Fold-over · sheet ${page.sheetIndex} of ${page.totalSheets} <span>${paper} · ${model.density} cards / sheet</span>`;
  }

  function sheetFooterMarkup(page, model, deckTitle) {
    const sideLabel = page.kind === "front" ? "Front" : page.kind === "back" ? "Back" : "";
    return `
      <footer class="sheet-footer">
        <span class="sf-left" title="${escapeHTML(deckTitle)}">${escapeHTML(deckTitle)}</span>
        <span class="sf-credit">${escapeHTML(model.credit)}</span>
        <span class="sf-right">${sideLabel ? `${sideLabel} · ` : ""}${page.sheetIndex} / ${page.totalSheets}</span>
      </footer>
    `;
  }

  function renderPrintSheet(page, model, deckTitle) {
    const opts = state.print;
    let grid = "";
    if (page.kind === "fold") {
      grid = page.slots
        .filter(Boolean)
        .map((card) => {
          const number = model.numberById.get(card.id) || 1;
          return `
            <div class="fold-unit">
              ${printCardMarkup(card, "front", number, opts)}
              ${printCardMarkup(card, "back", number, opts)}
              <span class="fold-label">fold</span>
            </div>
          `;
        })
        .join("");
    } else {
      const side = page.kind;
      grid = page.slots
        .map((card) => {
          if (!card) return '<div class="print-card is-empty"></div>';
          const number = model.numberById.get(card.id) || 1;
          return printCardMarkup(card, side, number, opts);
        })
        .join("");
    }
    return `
      <div class="page-block" data-page-kind="${page.kind}">
        <div class="page-caption">${printPageCaption(page, model)}</div>
        <div class="sheet-shell">
          <section class="sheet${opts.cutGuides ? " show-cut" : ""}" data-mode="${model.mode}" data-density="${model.density}" data-paper="${
            opts.paper
          }">
            <div class="cards-grid">${grid}</div>
            ${sheetFooterMarkup(page, model, deckTitle)}
          </section>
        </div>
      </div>
    `;
  }

  function buildPrintMarkup(model, deckTitle) {
    return model.pages.map((page) => renderPrintSheet(page, model, deckTitle)).join("");
  }

  function updatePrintCounts(model) {
    const deck = activeDeck();
    const skippedMissing = state.print.includeMissing
      ? 0
      : deck.cards.filter((card) => card.term.trim() && !card.definition.trim()).length;
    if (model.cards.length === 0) {
      dom.printSummary.textContent = "0 cards";
      dom.printCount.textContent = skippedMissing
        ? `${plural(skippedMissing, "card")} skipped — no definition`
        : "No cards ready";
      dom.printNowBtn.disabled = true;
      return;
    }
    const sheetLabel = plural(model.totalSheets, "sheet");
    const sideLabel = model.mode === "duplex" ? `${sheetLabel}, double-sided` : sheetLabel;
    dom.printSummary.textContent = `${plural(model.cards.length, "card")} · ${sideLabel}`;
    dom.printCount.textContent = `${plural(model.cards.length, "card")} · ${plural(
      model.totalSheets,
      "sheet"
    )}${model.mode === "duplex" ? " (front + back)" : ""}${
      skippedMissing ? ` · ${skippedMissing} skipped (no definition)` : ""
    }`;
    dom.printNowBtn.disabled = false;
  }

  function lockDensityOptions() {
    const mode = state.print.mode;
    const allowed = mode === "fold" ? ["2", "4"] : ["4", "6", "8"];
    if (!allowed.includes(state.print.density)) state.print.density = "4";
    dom.printDensity.innerHTML = allowed
      .map((density) => {
        const labels =
          mode === "fold"
            ? { "2": "2 per page · large", "4": "4 per page · compact" }
            : { "4": "4 per page · roomy", "6": "6 per page · balanced", "8": "8 per page · compact" };
        return `<option value="${density}">${labels[density]}</option>`;
      })
      .join("");
    dom.printDensity.value = state.print.density;
  }

  function updatePrintPageSize() {
    const paper = PAPER[state.print.paper] || PAPER.a4;
    dom.pageSizeStyle.textContent = `@page { size: ${paper.width}mm ${paper.height}mm; margin: 0; }`;
  }

  function syncPrintControls() {
    dom.printMode.value = state.print.mode;
    dom.printPaper.value = state.print.paper;
    lockDensityOptions();
    dom.printMirror.value = state.print.mirror;
    dom.printPhonetic.checked = state.print.phonetic;
    dom.printExample.checked = state.print.example;
    dom.printSynonyms.checked = state.print.synonyms;
    dom.printAntonyms.checked = state.print.antonyms;
    dom.printSource.checked = state.print.source;
    dom.printCutGuides.checked = state.print.cutGuides;
    dom.printMissing.checked = state.print.includeMissing;
    const isDuplex = state.print.mode === "duplex";
    dom.printMirrorField.hidden = !isDuplex;
    dom.printMirrorHelp.hidden = !isDuplex;
    dom.printModeHelp.textContent = isDuplex
      ? "Fronts show the headword. Backs carry the definition plus near and opposite words. Print double-sided, or print odd pages and then even pages."
      : "Print single-sided, cut out each card, then fold along the dotted center line with the printed side facing out. Fronts show the headword; backs carry the definition and word lists.";
    dom.printMirrorHelp.textContent = isDuplex
      ? `Set the printer to double-sided and ${
          state.print.mirror === "short" ? "flip on the short edge" : "flip on the long edge"
        }. Printing manually? Print odd pages first, then even pages.`
      : "";
    updatePrintPageSize();
  }

  function updatePrintStageScale() {
    if (!state.printModel || dom.printOverlay.hidden) return;
    const paper = PAPER[state.print.paper] || PAPER.a4;
    const pageWidthPx = (paper.width / 25.4) * 96;
    const pageHeightPx = (paper.height / 25.4) * 96;
    const stageWidth = dom.printStage.clientWidth || 900;
    let scale = (stageWidth - 70) / pageWidthPx;
    scale = Math.max(0.22, Math.min(0.8, scale));
    const shells = $$(".sheet-shell", dom.printRoot);
    for (const shell of shells) {
      shell.style.width = `${Math.round(pageWidthPx * scale)}px`;
      shell.style.height = `${Math.round(pageHeightPx * scale)}px`;
      const sheet = shell.querySelector(".sheet");
      sheet?.style.setProperty("--scale", String(scale));
    }
  }

  function updatePrintFitWarning(count) {
    if (!count) {
      dom.printFitWarning.hidden = true;
      dom.printFitWarning.textContent = "";
      return;
    }
    dom.printFitWarning.hidden = false;
    dom.printFitWarning.textContent = `${plural(count, "card")} still ${
      count === 1 ? "looks" : "look"
    } tight. Choose fewer cards per page for more breathing room.`;
  }

  function fitPrintCards() {
    if (state.printOpen === false) return 0;
    let overflow = 0;
    for (const card of $$(".pc-back", dom.printRoot)) {
      card.style.setProperty("--fit", "1");
      let fit = 1;
      while (card.scrollHeight > card.clientHeight + 1 && fit > 0.6) {
        fit = Math.round((fit - 0.04) * 100) / 100;
        card.style.setProperty("--fit", String(fit));
      }
      if (card.scrollHeight > card.clientHeight + 1) overflow += 1;
    }
    state.printOverflowCount = overflow;
    updatePrintFitWarning(overflow);
    return overflow;
  }

  function renderPrintPreview() {
    const deck = activeDeck();
    const cards = getPrintCards();
    const model = buildPrintModel(cards);
    state.printModel = model;
    dom.printDeckName.textContent = deck.title;
    dom.printSummary.textContent = `${plural(cards.length, "card")} · ${plural(model.totalSheets, "sheet")}`;
    updatePrintPageSize();
    updatePrintCounts(model);

    if (!cards.length) {
      dom.printRoot.innerHTML = `
        <div class="print-empty">
          <span class="eyebrow">Nothing on the press</span>
          <h3>No cards with definitions yet.</h3>
          <p>Add a definition to a card, or turn on “Include cards without definitions” in the layout panel.</p>
        </div>
      `;
      dom.printNowBtn.disabled = true;
      updatePrintFitWarning(0);
      return;
    }

    dom.printRoot.innerHTML = buildPrintMarkup(model, deck.title);
    window.requestAnimationFrame(() => {
      updatePrintStageScale();
      window.requestAnimationFrame(() => fitPrintCards());
    });
  }

  function openPrintStudio() {
    if (guardBatch()) return;
    const deck = activeDeck();
    if (!deck.cards.length) {
      showToast("Add a card before printing.");
      return;
    }
    closeMenus();
    clearToasts();
    state.print = sanitizePrintPrefs(state.print);
    state.printOpen = true;
    state.lastPrintFocus = document.activeElement;
    dom.printOverlay.hidden = false;
    document.body.classList.add("print-open");
    if ("inert" in dom.app) dom.app.inert = true;
    syncPrintControls();
    renderPrintPreview();
    document.title = `${deck.title} — CardStudio`;
    window.requestAnimationFrame(() => {
      updatePrintStageScale();
      dom.closePrintBtn.focus({ preventScroll: true });
    });
  }

  function closePrintStudio() {
    if (!state.printOpen) return;
    state.printOpen = false;
    dom.printOverlay.hidden = true;
    document.body.classList.remove("print-open");
    if ("inert" in dom.app) dom.app.inert = false;
    const focusTarget = state.lastPrintFocus;
    state.lastPrintFocus = null;
    renderDeckHeader();
    if (focusTarget && typeof focusTarget.focus === "function") {
      focusTarget.focus({ preventScroll: true });
    }
  }

  function printNow() {
    if (!state.printModel || !state.printModel.cards.length) {
      showToast("There are no cards ready to print.");
      return;
    }
    fitPrintCards();
    window.print();
  }

  async function getStylesheetText() {
    if (!state.stylesheetPromise) {
      state.stylesheetPromise = fetch("/static/styles.css").then((response) => {
        if (!response.ok) throw new Error("Could not load the print stylesheet.");
        return response.text();
      });
    }
    return state.stylesheetPromise;
  }

  async function downloadPrintableHTML() {
    if (guardBatch()) return;
    closeMenus();
    const deck = activeDeck();
    const cards = getPrintCards();
    if (!cards.length) {
      showToast("There are no cards with definitions to print yet.");
      return;
    }
    const model = buildPrintModel(cards);
    const pages = buildPrintMarkup(model, deck.title);
    const paper = PAPER[state.print.paper] || PAPER.a4;
    try {
      const css = await getStylesheetText();
      const title = escapeHTML(`${deck.title} — CardStudio`);
      const standalone = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${css}</style>
<style>
  html, body { background: #e9e4da !important; }
  body { margin: 0 !important; padding: 28px !important; }
  .standalone-note {
    align-items: center; background: #fffdf8; border: 1px solid #ded8cc; border-radius: 12px;
    color: #435148; display: flex; font-size: 12px; gap: 18px; justify-content: space-between;
    margin: 0 auto 28px; max-width: 1000px; padding: 14px 18px;
  }
  .standalone-note b { font-family: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; font-size: 18px; font-weight: 500; }
  .standalone-note span { color: #7d877f; }
  .print-root { display: flex; flex-wrap: wrap; gap: 28px; justify-content: center; }
  .page-block { display: flex; flex-direction: column; align-items: center; gap: 8px; }
  .sheet-shell { width: auto !important; height: auto !important; position: relative; }
  .sheet { position: relative !important; transform: none !important; box-shadow: 0 18px 50px rgba(29,35,29,.18); top: auto; left: auto; }
  .page-caption { display: flex !important; }
  @page { size: ${paper.width}mm ${paper.height}mm; margin: 0; }
  @media print {
    html, body { background: #fff !important; padding: 0 !important; margin: 0 !important; }
    .standalone-note, .page-caption { display: none !important; }
    .print-root { display: block; }
    .page-block { break-after: page; display: block; margin: 0; padding: 0; page-break-after: always; }
    .page-block:last-child { break-after: auto; page-break-after: auto; }
    .sheet-shell { display: block; width: auto !important; height: auto !important; }
    .sheet { box-shadow: none !important; break-inside: avoid; page-break-inside: avoid; }
  }
</style>
</head>
<body>
<div class="standalone-note"><b>${escapeHTML(deck.title)}</b><span>Print at 100% · Margins: none · ${escapeHTML(
        plural(cards.length, "card")
      )} on ${escapeHTML(plural(model.totalSheets, "sheet"))}</span></div>
<div class="print-root">${pages}</div>
<script>
(function () {
  function fitCards() {
    document.querySelectorAll('.pc-back').forEach(function (card) {
      card.style.setProperty('--fit', '1');
      var fit = 1;
      while (card.scrollHeight > card.clientHeight + 1 && fit > 0.6) {
        fit = Math.round((fit - 0.04) * 100) / 100;
        card.style.setProperty('--fit', String(fit));
      }
    });
  }
  if (document.readyState === 'complete') fitCards();
  else window.addEventListener('load', fitCards);
  window.addEventListener('beforeprint', fitCards);
  window.setTimeout(fitCards, 100);
})();
</script>
</body>
</html>`;
      downloadBlob(new Blob([standalone], { type: "text/html;charset=utf-8" }), `${slugify(deck.title)}-print.html`);
      showToast("Printable HTML downloaded.", { type: "success", timeout: 2800 });
    } catch (error) {
      showToast(error?.message || "Could not create the printable file.", { type: "error" });
    }
  }

  /* ========================================================================
     Event wiring
     ======================================================================== */

  function bindEvents() {
    dom.settingsBtn.addEventListener("click", () => {
      void openSettings();
    });

    dom.exportBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleMenu(dom.exportBtn, dom.exportMenu);
    });

    dom.deckMenuBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleMenu(dom.deckMenuBtn, dom.deckMenu);
    });

    document.addEventListener("click", (event) => {
      if (!event.target.closest(".menu-wrap")) closeMenus();
    });

    dom.exportMenu.addEventListener("click", (event) => {
      const button = event.target.closest("[data-export]");
      if (!button) return;
      closeMenus();
      switch (button.dataset.export) {
        case "print":
          openPrintStudio();
          break;
        case "csv":
          downloadCurrentDeckCSV();
          break;
        case "json":
          downloadCurrentDeckJSON();
          break;
        case "backup":
          downloadAllDecksJSON();
          break;
        case "html":
          void downloadPrintableHTML();
          break;
        case "import":
          dom.fileInput.click();
          break;
      }
    });

    dom.deckMenu.addEventListener("click", (event) => {
      const button = event.target.closest("[data-deck-action]");
      if (!button) return;
      closeMenus();
      switch (button.dataset.deckAction) {
        case "duplicate":
          duplicateDeck();
          break;
        case "export-csv":
          downloadCurrentDeckCSV();
          break;
        case "delete":
          deleteDeck();
          break;
      }
    });

    dom.addDeckBtn.addEventListener("click", createDeck);
    dom.newCardBtn.addEventListener("click", () => openEditor(null));
    dom.printDeckBtn.addEventListener("click", openPrintStudio);
    dom.importBtn.addEventListener("click", () => dom.fileInput.click());
    dom.fileInput.addEventListener("change", () => {
      const file = dom.fileInput.files?.[0];
      void handleImportFile(file);
    });

    dom.deckList.addEventListener("click", (event) => {
      const row = event.target.closest("[data-deck-id]");
      if (row) selectDeck(row.dataset.deckId);
    });

    dom.deckTitle.addEventListener("input", () => {
      const deck = activeDeck();
      deck.title = cleanText(dom.deckTitle.value, 120);
      touchDeck(deck);
      renderDecks();
      document.title = `${deck.title || "Untitled deck"} · CardStudio`;
      scheduleSave(280);
    });
    dom.deckTitle.addEventListener("blur", () => {
      const deck = activeDeck();
      if (!cleanText(dom.deckTitle.value)) {
        dom.deckTitle.value = "Untitled deck";
        deck.title = "Untitled deck";
      } else {
        deck.title = cleanText(dom.deckTitle.value, 120);
        dom.deckTitle.value = deck.title;
      }
      touchDeck(deck);
      renderAll();
      saveNow();
    });
    dom.deckTitle.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        dom.deckTitle.blur();
      }
    });

    dom.wordInput.addEventListener("input", updateWordCount);
    dom.wordInput.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        void generateFromInput();
      }
    });
    dom.generateBtn.addEventListener("click", () => void generateFromInput());
    dom.batchStop.addEventListener("click", stopBatch);
    dom.sourceSelect.addEventListener("change", () => {
      state.data.prefs.source = dom.sourceSelect.value;
      updateSourceHint();
      scheduleSave(150);
    });
    dom.sourceHint.addEventListener("click", (event) => {
      if (event.target.closest("[data-open-settings]")) {
        void openSettings();
      }
    });

    for (const filter of $$(".filter")) {
      filter.addEventListener("click", () => {
        state.filter = filter.dataset.filter || "all";
        renderCounts();
        renderCards();
      });
    }

    dom.searchInput.addEventListener("input", () => {
      state.search = dom.searchInput.value;
      window.clearTimeout(state.searchTimer);
      state.searchTimer = window.setTimeout(() => {
        renderCards();
        renderCounts();
      }, 90);
    });

    dom.sortSelect.addEventListener("change", () => {
      state.sort = dom.sortSelect.value;
      state.data.prefs.sort = state.sort;
      scheduleSave(150);
      renderCards();
    });

    dom.clearFiltersBtn.addEventListener("click", () => {
      state.filter = "all";
      state.search = "";
      dom.searchInput.value = "";
      renderAll();
    });

    dom.retryMissingBtn.addEventListener("click", () => void retryMissingCards());

    dom.cardGrid.addEventListener("click", (event) => {
      const action = event.target.closest("[data-card-action]");
      if (action) {
        event.preventDefault();
        event.stopPropagation();
        const cardId = action.closest("[data-card-id]")?.dataset.cardId;
        if (!cardId) return;
        if (action.dataset.cardAction === "edit") openEditor(cardId);
        else if (action.dataset.cardAction === "delete") removeCard(cardId);
        return;
      }
      if (event.target.closest("a")) return;
      const card = event.target.closest("[data-card-id]");
      if (card) openEditor(card.dataset.cardId);
    });

    dom.cardGrid.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.target.closest("[data-card-action], a")) return;
      const card = event.target.closest("[data-card-id]");
      if (card && event.target === card) {
        event.preventDefault();
        openEditor(card.dataset.cardId);
      }
    });

    dom.emptyState.addEventListener("click", (event) => {
      const sample = event.target.closest("[data-sample-word]");
      if (sample) void quickAddWord(sample.dataset.sampleWord);
    });

    // Modal close buttons and scrims.
    document.addEventListener("click", (event) => {
      const close = event.target.closest("[data-close-modal]");
      if (!close) return;
      closeModal(close.dataset.closeModal);
    });

    dom.confirmActionBtn.addEventListener("click", () => {
      const action = state.confirmAction;
      closeModal("confirm", { restoreFocus: false });
      if (typeof action === "function") action();
    });

    dom.editorSaveBtn.addEventListener("click", saveEditor);
    dom.editorDeleteBtn.addEventListener("click", deleteEditorCard);
    dom.editorLookupBtn.addEventListener("click", () => void performEditorLookup());
    for (const input of [
      dom.efTerm,
      dom.efPos,
      dom.efPhonetic,
      dom.efDefinition,
      dom.efExample,
      dom.efSynonyms,
      dom.efAntonyms,
    ]) {
      input.addEventListener("input", syncDraftFromFields);
    }
    dom.efTerm.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void performEditorLookup();
      }
    });
    dom.lookupFeedback.addEventListener("click", (event) => {
      const suggestion = event.target.closest("[data-suggestion]");
      if (!suggestion) return;
      dom.efTerm.value = suggestion.dataset.suggestion;
      state.editor.draft.term = suggestion.dataset.suggestion;
      void performEditorLookup(suggestion.dataset.suggestion);
    });
    dom.sensesToggle.addEventListener("click", () => {
      const expanded = dom.sensesToggle.getAttribute("aria-expanded") === "true";
      dom.sensesToggle.setAttribute("aria-expanded", String(!expanded));
      dom.sensesList.hidden = expanded;
    });
    dom.sensesList.addEventListener("click", (event) => {
      const option = event.target.closest("[data-sense-index]");
      if (!option) return;
      applySense(Number(option.dataset.senseIndex));
    });

    dom.settingsKeyForm.addEventListener("submit", (event) => {
      event.preventDefault();
      void saveSettings();
    });
    dom.testMwKeysBtn.addEventListener("click", () => void testMwKeys());
    for (const input of [dom.mwKeyInput, dom.mwThesaurusKeyInput]) {
      input.addEventListener("input", clearMwTestResults);
    }
    dom.clearMwKeyBtn.addEventListener("click", () => void clearMwKey());
    dom.clearCacheBtn.addEventListener("click", () => void clearCache());

    dom.printMode.addEventListener("change", () => {
      state.print.mode = dom.printMode.value === "fold" ? "fold" : "duplex";
      state.print.density = "4";
      syncPrintControls();
      renderPrintPreview();
      scheduleSave(120);
    });
    dom.printPaper.addEventListener("change", () => {
      state.print.paper = dom.printPaper.value === "letter" ? "letter" : "a4";
      updatePrintPageSize();
      renderPrintPreview();
      scheduleSave(120);
    });
    dom.printDensity.addEventListener("change", () => {
      const allowed = state.print.mode === "fold" ? ["2", "4"] : ["4", "6", "8"];
      state.print.density = allowed.includes(dom.printDensity.value) ? dom.printDensity.value : "4";
      renderPrintPreview();
      scheduleSave(120);
    });
    dom.printMirror.addEventListener("change", () => {
      state.print.mirror = dom.printMirror.value === "short" ? "short" : "long";
      syncPrintControls();
      renderPrintPreview();
      scheduleSave(120);
    });
    const printToggles = [
      [dom.printPhonetic, "phonetic"],
      [dom.printExample, "example"],
      [dom.printSynonyms, "synonyms"],
      [dom.printAntonyms, "antonyms"],
      [dom.printSource, "source"],
      [dom.printCutGuides, "cutGuides"],
      [dom.printMissing, "includeMissing"],
    ];
    for (const [element, key] of printToggles) {
      element.addEventListener("change", () => {
        state.print[key] = element.checked;
        renderPrintPreview();
        scheduleSave(120);
      });
    }
    dom.printNowBtn.addEventListener("click", printNow);
    dom.closePrintBtn.addEventListener("click", closePrintStudio);
    window.addEventListener("resize", debounce(() => {
      if (state.printOpen) updatePrintStageScale();
    }, 100));
    window.addEventListener("beforeprint", () => {
      if (state.printOpen) fitPrintCards();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Tab" && state.activeModal) {
        trapModalFocus(event);
        return;
      }
      if (event.key === "Escape") {
        if (state.printOpen) {
          closePrintStudio();
          return;
        }
        if (state.activeModal) {
          closeModal(state.activeModal);
          return;
        }
        closeMenus();
        return;
      }
      const command = event.metaKey || event.ctrlKey;
      if (!command) return;
      if (state.printOpen) return;
      if (event.key.toLocaleLowerCase() === "p") {
        event.preventDefault();
        if (state.activeModal) {
          showToast("Finish with the open dialog before printing.");
          return;
        }
        openPrintStudio();
      } else if (event.key === "Enter") {
        if (state.activeModal === "editor") {
          event.preventDefault();
          saveEditor();
        } else if (!state.activeModal) {
          event.preventDefault();
          void generateFromInput();
        }
      }
    });

    window.addEventListener("beforeunload", () => {
      try {
        saveNow();
      } catch {
        /* noop */
      }
    });
  }

  /* ========================================================================
     Init
     ======================================================================== */

  function init() {
    bindEvents();

    if (state.data.prefs.source) {
      dom.sourceSelect.value = state.data.prefs.source;
    }
    dom.sortSelect.value = state.sort;
    updateWordCount();
    renderAll();
    markSaved();

    window.setTimeout(() => {
      for (const warning of loaded.warnings) {
        showToast(warning, { type: "error", timeout: 7000 });
      }
    }, 250);

    loadSettings({ quiet: true }).then(() => {
      // If the user had no stored preference, adopt the saved default.
      if (!state.data.prefs.source && state.settings?.defaultSource) {
        state.data.prefs.source = state.settings.defaultSource;
        dom.sourceSelect.value = state.settings.defaultSource;
        updateSourceHint();
        scheduleSave(0);
      }
      updateSourceSelectLabels();
    });
  }

  init();
})();
