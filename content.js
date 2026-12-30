// Maps Cold Call Leads - content script (runs on Google Maps pages)
// Reads the business listings in the results panel and keeps only those WITH a phone number and WITHOUT a website.
// Results accumulate across runs; businesses that are already stored are skipped.
(() => {
  if (window.__mapsLeadExporterLoaded) return;
  window.__mapsLeadExporterLoaded = true;

  const state = { running: false, stop: false };

  // ---------------------------------------------------------------- helpers
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // remove icon glyphs (private use area) and collapse whitespace
  const clean = (s) => (s || "").replace(/[\uE000-\uF8FF]/g, "").replace(/\s+/g, " ").trim();
  // Google appends "· Visited link" to the card label of places you have already clicked
  const cleanName = (s) => clean(s).replace(/\s*[·⋅]\s*Visited link\s*$/i, "");
  // "Address: 12 Rd" -> "12 Rd"
  const stripLabel = (s) => clean(s).replace(/^[^:\d]{1,30}:\s*/, "");
  const textOf = (el) => (el && (el.innerText !== undefined ? el.innerText : el.textContent)) || "";

  async function waitFor(fn, timeout = 8000, step = 150) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try {
        const v = fn();
        if (v) return v;
      } catch (e) { /* keep waiting */ }
      await sleep(step);
    }
    return null;
  }

  const store = (data) =>
    new Promise((resolve) => {
      try {
        chrome.storage.local.set(data, resolve);
      } catch (e) {
        resolve();
      }
    });

  // Resolves to the saved list, or null when it could not be read (never an empty list by mistake:
  // saving an empty list over a real one would wipe it).
  const loadResults = () =>
    new Promise((resolve) => {
      try {
        chrome.storage.local.get("gm_results", (d) => {
          if (chrome.runtime.lastError) return resolve(null);
          resolve(Array.isArray(d && d.gm_results) ? d.gm_results : []);
        });
      } catch (e) {
        resolve(null);
      }
    });

  // Places already checked and rejected (they have a website or no phone), so they are not re-opened on later runs.
  const loadRejected = () =>
    new Promise((resolve) => {
      try {
        chrome.storage.local.get("gm_rejected", (d) => resolve(Array.isArray(d && d.gm_rejected) ? d.gm_rejected : []));
      } catch (e) {
        resolve([]);
      }
    });

  const setStatus = (text, extra = {}) =>
    store({ gm_status: { running: state.running, text, ts: Date.now(), ...extra } });

  // ------------------------------------------------------------ duplicates
  // Stable id of a place: Google's feature id (0x...:0x...) when present, else the URL path.
  function placeKey(href) {
    const m = (href || "").match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i);
    return m ? "id:" + m[1].toLowerCase() : "url:" + (href || "").split("?")[0];
  }

  // Link that opens the place: Google's "cid" (decimal of the second half of the feature id), else the URL path.
  function mapsUrl(href) {
    const m = (href || "").match(/!1s0x[0-9a-f]+:(0x[0-9a-f]+)/i);
    if (m) {
      try {
        return "https://www.google.com/maps?cid=" + BigInt(m[1]).toString();
      } catch (e) { /* fall through */ }
    }
    return (href || "").split("?")[0];
  }

  // Fallback key: same name + same address (case/punctuation-insensitive).
  const norm = (s) => clean(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  function nameKey(rec) {
    return rec.name && rec.address ? "na:" + norm(rec.name) + "|" + norm(rec.address) : "";
  }

  // Same phone number = same business, whatever the formatting ("0803 123 4567" = "+234 803 123 4567").
  function phoneKey(p) {
    const d = String(p || "").replace(/\D/g, "");
    return d.length >= 7 ? "ph:" + d.slice(-9) : "";
  }

  // Every key a stored record can be recognised by.
  function recordKeys(r) {
    const keys = [];
    if (r._key) keys.push(r._key);
    if (r.google_maps_url) {
      keys.push("u:" + r.google_maps_url);
      // "?cid=" links all reduce to the same path once the query is cut off, so they must not be used as a key
      if (!/[?&]cid=/.test(r.google_maps_url)) keys.push(placeKey(r.google_maps_url));
    }
    const nk = nameKey(r);
    if (nk) keys.push(nk);
    const pk = phoneKey(r.phone);
    if (pk) keys.push(pk);
    return keys;
  }

  // Removes duplicates from a list of records (keeps the first, fills its blanks from the later ones).
  function dedupeList(list) {
    const owner = new Map();
    const out = [];
    for (const r of list) {
      const keys = recordKeys(r);
      const first = keys.map((k) => owner.get(k)).find(Boolean);
      if (first) {
        for (const [k, v] of Object.entries(r)) if (!first[k] && v) first[k] = v;
        keys.forEach((k) => owner.has(k) || owner.set(k, first));
      } else {
        keys.forEach((k) => owner.set(k, r));
        out.push(r);
      }
    }
    return out;
  }

  // ------------------------------------------------------------ page access
  const getFeed = () => document.querySelector('div[role="feed"]');

  function getAnchors() {
    const feed = getFeed();
    if (!feed) return [];
    const seen = new Set();
    const out = [];
    feed.querySelectorAll('a[href*="/maps/place/"]').forEach((a) => {
      const key = placeKey(a.href);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(a);
      }
    });
    return out;
  }

  const cardOf = (a) => a.closest('[role="article"]') || a.closest("div.Nv2PK") || a.parentElement;

  const isGoogleUrl = (u) => /^https?:\/\/([a-z0-9-]+\.)*google\.[a-z.]+\//i.test(u);

  const looksLikePhone = (s) => {
    const digits = (s.match(/\d/g) || []).length;
    return /^\+?[\d\s().-]{7,}$/.test(s) && digits >= 8 && digits <= 15;
  };

  // Tolerant name match: ignores case, accents, punctuation and spacing ("Buddy's" = "Buddy’s", "A & B" = "A and B" is not covered).
  const normName = (s) =>
    String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "");
  const nameMatch = (text, wanted) => {
    const w = normName(wanted);
    return w.length >= 3 ? normName(text).includes(w) : clean(text).toLowerCase().includes(wanted);
  };

  // ------------------------------------------------------------- list cards
  function parseCard(a) {
    const card = cardOf(a);
    const name = cleanName(a.getAttribute("aria-label"));
    const lines = textOf(card)
      .split("\n")
      .map((l) => clean(l).replace(/\s*[·⋅]?\s*Visited link\s*$/i, ""))
      .filter(Boolean);

    let rating = "";
    let reviews = "";
    const ratingEl = card && card.querySelector('span[role="img"][aria-label]');
    if (ratingEl) {
      const label = ratingEl.getAttribute("aria-label") || "";
      const r = label.match(/([\d.,]+)\s*stars?/i);
      if (r) rating = r[1].replace(",", ".");
      const v = label.match(/([\d.,]+)\s*reviews?/i);
      if (v) reviews = v[1].replace(/[,.]/g, "");
    }
    if (!reviews) {
      const v = lines.join(" ").match(/\(([\d,]+)\)/);
      if (v) reviews = v[1].replace(/,/g, "");
    }

    let category = "";
    let address = "";
    let phone = "";
    for (const line of lines) {
      if (line === name) continue;
      const parts = line.split(/\s*[·⋅]\s*/).map(clean).filter(Boolean);
      for (const part of parts) {
        if (!phone && looksLikePhone(part)) phone = part;
      }
      if (parts.length < 2 || category) continue;
      if (/^(open|closed|opens|closes|temporarily|permanently)/i.test(parts[0])) continue;
      const useful = parts.filter((p) => !looksLikePhone(p) && !/^[$£€₦]+$/.test(p));
      if (useful.length) {
        category = useful[0];
        address = useful.slice(1).join(", ");
      }
    }

    // Ignore Google redirect/tracking links (sponsored cards use /aclk?...), keep only real business sites.
    let website = "";
    const w = card && (card.querySelector('a[data-value="Website"]') || card.querySelector('a[aria-label*="website" i]'));
    if (w && w.href && !isGoogleUrl(w.href)) website = w.href;
    if (!website && card) {
      const ext = [...card.querySelectorAll('a[href^="http"]')].find((x) => !isGoogleUrl(x.href));
      if (ext) website = ext.href;
    }
    if (!website && card) {
      // sponsored cards: the ad link's label ends with the advertiser's domain
      const ad = card.querySelector("a.bm892c[aria-label]");
      const m = ad && (ad.getAttribute("aria-label") || "").match(/([a-z0-9-]+(?:\.[a-z0-9-]+)+)\s*$/i);
      if (m) website = "https://" + m[1].toLowerCase();
    }

    return { name, category, rating, reviews, address, phone, website };
  }

  // -------------------------------------------------------- place detail panel
  // "Book now" / "Book online" / "Reserve a table" / appointment button in an open place panel.
  // Returns a short description of the first match, or "" when the place has none.
  const BOOKING_RE = /\bbook(ing|ings)?\b|\bappointments?\b|\breserve (a|now|online)\b|\breservations?\b|\bschedule (online|an?|now)\b/i;
  const NOT_BOOKING =
    'button[data-item-id="address"], button[data-item-id^="phone"], a[data-item-id="authority"], button[jsaction*="category"], [role="tab"], [data-review-id], div[role="article"]';
  function findBooking(panel) {
    for (const el of panel.querySelectorAll("a, button")) {
      if (el.closest(NOT_BOOKING)) continue;
      const label = [el.getAttribute("aria-label"), el.getAttribute("data-value"), el.getAttribute("data-item-id")].filter(Boolean).join(" ");
      const text = clean(el.textContent);
      if (BOOKING_RE.test(label + " " + (text.length <= 40 ? text : ""))) return clean(label || text).slice(0, 60);
    }
    return "";
  }

  async function scrapeDetails(a, base, checkBooking) {
    a.scrollIntoView({ block: "center" });
    a.click();

    const wanted = base.name.toLowerCase().slice(0, 15);
    const findH1 = () => [...document.querySelectorAll("h1")].find((h) => nameMatch(h.textContent, wanted));
    let h1 = await waitFor(findH1, 9000);
    if (!h1 && a.isConnected) {
      // the click may not have registered: try once more
      a.scrollIntoView({ block: "center" });
      realClick(a);
      h1 = await waitFor(findH1, 7000);
    }
    if (!h1) return {};

    const panel = h1.closest('div[role="main"]') || document;
    await waitFor(() => panel.querySelector('button[data-item-id="address"]'), 6000);
    await sleep(300);
    if (checkBooking) await waitFor(() => findBooking(panel), 1500); // the button can appear a moment after the address

    const q = (sel) => panel.querySelector(sel);
    const out = {};
    if (checkBooking) {
      const b = findBooking(panel);
      if (b) out.booking = b;
    }

    const addr = q('button[data-item-id="address"]');
    if (addr) out.address = stripLabel(addr.getAttribute("aria-label")) || clean(addr.textContent);

    const phoneBtn = q('button[data-item-id^="phone:tel:"]');
    if (phoneBtn) {
      out.phone =
        stripLabel(phoneBtn.getAttribute("aria-label")) ||
        (phoneBtn.getAttribute("data-item-id") || "").replace("phone:tel:", "");
    }

    const site = q('a[data-item-id="authority"]');
    if (site && site.href) out.website = site.href;

    const cat = q('button[jsaction*="category"]');
    if (cat) out.category = clean(cat.textContent);

    const ratingBlock = q("div.F7nice");
    if (ratingBlock) {
      const r = ratingBlock.querySelector('span[aria-hidden="true"]');
      if (r) out.rating = clean(r.textContent).replace(",", ".");
      const v = ratingBlock.querySelector('span[aria-label*="review" i]');
      if (v) {
        const digits = (v.getAttribute("aria-label").match(/[\d,.]+/) || [""])[0].replace(/[,.]/g, "");
        if (digits) out.reviews = digits;
      }
    }

    // only keep values that were actually found
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
  }

  async function goBack() {
    const feedBack = () => {
      const f = getFeed();
      return f && f.offsetParent !== null && getAnchors().length > 0 ? f : null;
    };
    for (let i = 0; i < 3; i++) {
      const btn =
        document.querySelector('button[aria-label="Back"]') ||
        document.querySelector('button[aria-label*="Back" i]') ||
        document.querySelector('div[role="main"] button[aria-label="Close"]');
      if (btn) btn.click();
      else history.back();
      const ok = await waitFor(feedBack, i === 0 ? 8000 : 6000);
      if (ok) {
        await sleep(400);
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------- latest review date
  const REVIEW_ITEM = "div.jftiEf[data-review-id]";

  function findPanel(wanted) {
    // The panel's own aria-label is the place name and stays in the DOM while scrolling.
    for (const m of document.querySelectorAll('div[role="main"]')) {
      if (nameMatch(m.getAttribute("aria-label") || "", wanted) && !m.querySelector('div[role="feed"]')) return m;
    }
    const h1 = [...document.querySelectorAll("h1")].find((h) => nameMatch(h.textContent, wanted));
    return h1 ? h1.closest('div[role="main"]') || document : null;
  }

  const firstReviewId = (panel) => {
    const r = panel && panel.querySelector(REVIEW_ITEM);
    return r ? r.getAttribute("data-review-id") : "";
  };

  // "3 months ago" / "a week ago" / "Edited 2 years ago" -> age in days (approximate), or null
  function parseAgo(text) {
    const t = clean(text).toLowerCase().replace(/^edited\s+/, "");
    if (t === "just now" || t === "now") return 0;
    const m = t.match(/^(a|an|\d+)\s+(minute|hour|day|week|month|year)s?\s+ago$/);
    if (!m) return null;
    const n = m[1] === "a" || m[1] === "an" ? 1 : Number(m[1]);
    const unit = { minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30.44, year: 365.25 }[m[2]];
    return n * unit;
  }

  function isoDaysAgo(days) {
    const d = new Date(Date.now() - days * 86400000);
    const pad = (x) => String(x).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  let lastReviewFailure = "";
  let reviewNone = false; // the last read was skipped because the place has no reviews

  const AGO_RE = /^(edited\s+)?(a|an|\d+)\s+(minute|hour|day|week|month|year)s?\s+ago$/i;

  // The date of one review card: the first element, in reading order, whose whole text is "3 weeks ago" etc.
  // (the owner's reply comes later in the card and is therefore never picked).
  function reviewDateText(item) {
    const preferred = item.querySelector(".rsqaWe");
    if (preferred && AGO_RE.test(clean(preferred.textContent))) return clean(preferred.textContent);
    const walker = document.createTreeWalker(item, NodeFilter.SHOW_ELEMENT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = clean(n.textContent);
      if (t.length < 30 && AGO_RE.test(t)) return t;
    }
    return "";
  }

  const visible = (e) => !!e && e.offsetParent !== null;

  // The "Newest" option of the sort menu: by menu role first, then any visible element whose text is exactly "Newest".
  function findNewestOption() {
    const byRole = [...document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"], [role="radio"]')].find(
      (e) => /^newest\b/i.test(clean(e.textContent))
    );
    if (byRole) return byRole;
    const leaf = [...document.querySelectorAll("div, span, li, button")].find(
      (e) => e.children.length === 0 && visible(e) && /^newest$/i.test(clean(e.textContent))
    );
    return leaf ? leaf.closest('[role^="menuitem"], [role="option"], [role="radio"], li, button') || leaf : null;
  }

  function menuSnippet() {
    const m = document.querySelector('[role="menu"], [role="listbox"], [role="menuitemradio"], [role="menuitem"]');
    const box = m && (m.closest('[role="menu"], [role="listbox"]') || m.parentElement);
    return box ? "Menu HTML: " + stripNoise(box).slice(0, 3000) : "No menu element was found after clicking Sort.";
  }

  // Full pointer sequence: some Google Maps controls ignore a bare element.click().
  function realClick(el) {
    const o = { bubbles: true, cancelable: true, view: window };
    for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      el.dispatchEvent(t.startsWith("pointer") ? new PointerEvent(t, o) : new MouseEvent(t, o));
    }
  }

  function scrollParent(el) {
    for (let p = el && el.parentElement; p; p = p.parentElement) {
      const oy = getComputedStyle(p).overflowY;
      if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight + 5) return p;
    }
    return null;
  }

  // The element of the place panel that actually scrolls (largest scrollable box inside it).
  function bestScroller(root) {
    let best = null;
    for (const e of [root, ...root.querySelectorAll("div")]) {
      const oy = getComputedStyle(e).overflowY;
      if ((oy === "auto" || oy === "scroll") && e.scrollHeight > e.clientHeight + 5) {
        if (!best || e.clientHeight > best.clientHeight) best = e;
      }
    }
    return best;
  }

  const SORT_SEL = 'button[aria-label="Sort reviews"], button[data-value="Sort"]';

  // Opens the Reviews tab of the open place, scrolls to the reviews, sorts by Newest and reads the newest review's date.
  // Returns { latest_review, latest_review_date } or null when it could not be read reliably.
  // `log` receives a step-by-step trace (used by the "Test review date" troubleshooting button).
  // `total` = the place's review count when known (a place with very few reviews may have no Sort button).
  async function latestReview(wanted, log = [], total = NaN) {
    const fail = (why, extra) => {
      log.push("FAILED: " + why);
      if (extra) log.push(extra);
      lastReviewFailure = why;
      return null;
    };
    let panelEl = findPanel(wanted);
    const cur = () => (panelEl && panelEl.isConnected ? panelEl : (panelEl = findPanel(wanted)));
    const count = () => {
      const p = cur();
      return p ? p.querySelectorAll(REVIEW_ITEM).length : 0;
    };
    const sortBtn = () => {
      const p = cur();
      return p ? p.querySelector(SORT_SEL) : null;
    };

    reviewNone = false;
    if (total === 0) {
      reviewNone = true;
      log.push("The place has 0 reviews: nothing to read");
      return null;
    }

    if (!panelEl) panelEl = await waitFor(() => findPanel(wanted), 4000);
    let panel = cur();
    if (!panel) {
      const seen = [...document.querySelectorAll("h1")].map((h) => clean(h.textContent)).filter(Boolean).slice(0, 3).join(" | ");
      return fail(`place did not open (looked for "${wanted}"; page headings: ${seen || "none"})`);
    }

    // 1. find the Reviews tab (the tab bar can render a little after the rest of the panel) and open it
    const findTab = () => {
      const p = cur();
      if (!p) return null;
      return (
        p.querySelector('button[role="tab"][aria-label^="Reviews"]') ||
        [...p.querySelectorAll('[role="tab"], button')].find((t) => /^reviews$/i.test(clean(t.textContent)) && visible(t)) ||
        null
      );
    };
    const tab = await waitFor(findTab, total > 0 ? 8000 : 3000);
    if (!tab) {
      const names = [...(cur() ? cur().querySelectorAll('[role="tab"]') : [])]
        .map((t) => clean(t.getAttribute("aria-label") || t.textContent))
        .join(" | ");
      log.push("Tabs seen: " + (names || "(none)"));
      if (!(total > 0)) {
        reviewNone = true; // unknown review count and no Reviews tab: the place most likely has no reviews
        return fail("no Reviews tab (place probably has no reviews)");
      }
      return fail("no Reviews tab in the place panel");
    }
    if (tab.getAttribute("aria-selected") !== "true") realClick(tab);
    const selected = await waitFor(() => {
      const t = findTab();
      return t && t.getAttribute("aria-selected") === "true" ? t : null;
    }, 3000);
    log.push(selected ? "Reviews tab selected" : "Reviews tab did not report selected (continuing)");

    // 2. keep scrolling the panel down until the reviews list and its Sort button have rendered
    let okRuns = 0;
    let lastN = -1;
    let stable = 0;
    let revealed = false;
    for (let i = 0; i < 16; i++) {
      const p = cur();
      if (!p) return fail("place panel lost while loading reviews");
      const n = p.querySelectorAll(REVIEW_ITEM).length;
      const hasSort = !!p.querySelector(SORT_SEL);
      stable = n === lastN ? stable + 1 : 0;
      lastN = n;
      okRuns = n > 0 && hasSort ? okRuns + 1 : 0;
      if (okRuns >= 2) {
        revealed = true;
        break;
      }
      const sc = bestScroller(p);
      const atBottom = !!sc && sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 5;
      if (n > 0 && !hasSort && atBottom && stable >= 2) {
        revealed = true; // short list: nothing more to load and no Sort button
        break;
      }
      if (sc) {
        const t0 = sc.scrollTop;
        sc.scrollTop = t0 + Math.max(300, Math.round(sc.clientHeight * 0.6));
        log.push(`Scroll ${i + 1}: top ${Math.round(t0)} -> ${Math.round(sc.scrollTop)}, reviews=${n}, sort button=${hasSort}`);
      } else {
        log.push(`Scroll ${i + 1}: no scrollable panel found, reviews=${n}, sort button=${hasSort}`);
      }
      await sleep(800);
    }
    log.push(`Reviews now: ${count()}, sort button: ${!!sortBtn()}${revealed ? "" : " (gave up waiting)"}`);
    if (count() === 0) return fail("reviews did not appear after scrolling");

    // 3. the Sort button (fetched fresh: Maps re-renders this list)
    const readBest = () => {
      const p = cur();
      if (!p) return null;
      let found = null;
      p.querySelectorAll(REVIEW_ITEM).forEach((item) => {
        const text = reviewDateText(item);
        const days = text ? parseAgo(text) : null;
        if (days !== null && (!found || days < found.days)) found = { days, text: text.replace(/^edited\s+/i, "") };
      });
      return found;
    };

    const btn0 = sortBtn();
    let best = null;
    let sorted = false;

    if (!btn0) {
      const n = count();
      if (Number.isFinite(total) && total <= 5 && n >= total) {
        log.push(`No Sort button; only ${total} review(s), reading all of them`);
        best = await waitFor(readBest, 5000);
      } else {
        return fail("no Sort button found (reviews list not ready)");
      }
    } else {
      const before = firstReviewId(cur());
      let item = null;
      for (let attempt = 1; attempt <= 3 && !item; attempt++) {
        const btn = sortBtn();
        if (!btn) {
          log.push(`Attempt ${attempt}: Sort button not found, waiting`);
          await sleep(900);
          continue;
        }
        btn.scrollIntoView({ block: "center" });
        await sleep(800);
        realClick(btn);
        log.push(`Attempt ${attempt}: clicked Sort (aria-expanded=${btn.getAttribute("aria-expanded")})`);
        item = await waitFor(findNewestOption, 2500);
        if (!item) await sleep(500);
      }
      if (!item) {
        const b = sortBtn();
        const snippet = menuSnippet() + (b ? "\nSort button HTML: " + stripNoise(b).slice(0, 600) : "");
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        return fail("sort menu has no 'Newest' option", snippet);
      }
      log.push(`Found Newest option: <${item.tagName.toLowerCase()} role="${item.getAttribute("role") || ""}">`);
      const already = item.getAttribute("aria-checked") === "true";
      realClick(item);
      sorted = true;

      // The list reloads empty and only fills in while the panel is scrolled down, and it can empty again,
      // so keep scrolling and read the dates the moment cards are on the page.
      let sawChange = already;
      for (let i = 0; i < 16 && !best; i++) {
        await sleep(700);
        const p = cur();
        if (!p) return fail("place panel lost after sorting");
        const n = count();
        const id = firstReviewId(p);
        if (n === 0 || (id && id !== before)) sawChange = true;
        if (n > 0 && (sawChange || i >= 5)) {
          best = readBest();
          if (best) {
            log.push(`Read after sorting (step ${i + 1}, ${n} cards)`);
            break;
          }
        }
        const sc = bestScroller(p);
        if (sc) {
          const t0 = sc.scrollTop;
          sc.scrollTop = n === 0 ? sc.scrollHeight : t0 + Math.max(250, Math.round(sc.clientHeight * 0.5));
          log.push(`After sort, scroll ${i + 1}: top ${Math.round(t0)} -> ${Math.round(sc.scrollTop)}, cards=${n}`);
        } else {
          log.push(`After sort, scroll ${i + 1}: no scrollable panel found, cards=${n}`);
        }
      }
    }

    // 4. report
    const items = cur() ? [...cur().querySelectorAll(REVIEW_ITEM)] : [];
    log.push("Dates seen: " + (items.slice(0, 5).map((i) => reviewDateText(i) || "(none)").join(" | ") || "(no review cards)"));
    if (!best) {
      if (items[0]) log.push("First review card text: " + clean(items[0].innerText || items[0].textContent).slice(0, 250));
      return fail("no readable review dates (is Maps set to English?)");
    }
    log.push(`Newest = "${best.text}"${sorted ? "" : " (not sorted)"}`);
    return { latest_review: best.text, latest_review_date: isoDaysAgo(best.days) };
  }

  const isSponsored = (a) => {
    const c = cardOf(a);
    return !!(c && c.querySelector('h1[aria-label="Sponsored"], a.bm892c'));
  };

  // The industry of the current search: "dentists in Port Harcourt" -> "dentists", "spas near me" -> "spas".
  function searchIndustry() {
    let q = "";
    const m = location.pathname.match(/\/maps\/search\/([^/]+)/);
    if (m) {
      try {
        q = decodeURIComponent(m[1].replace(/\+/g, " "));
      } catch (e) {
        q = m[1].replace(/\+/g, " ");
      }
    }
    if (!q) {
      const box = document.querySelector("#searchboxinput");
      q = (box && box.value) || "";
    }
    q = clean(q);
    const cut = q.match(/^(.+?)\s+(?:in|near|around|at)\s+.+$/i);
    return clean(cut ? cut[1] : q);
  }

  // Adds the industry to the saved list (kept until "Clear all"). "dentist" and "Dentists" count as the same one.
  async function rememberIndustry() {
    const name = searchIndustry();
    if (!name) return;
    const keyOf = (s) => s.toLowerCase().replace(/s$/, "");
    const d = await chrome.storage.local.get("gm_industries");
    const list = Array.isArray(d.gm_industries) ? d.gm_industries : [];
    if (list.some((x) => keyOf(x) === keyOf(name))) return;
    await store({ gm_industries: [...list, name] });
  }

  function endReached() {
    const feed = getFeed();
    if (!feed) return false;
    return /end of the list/i.test(textOf(feed).slice(-300));
  }

  // --------------------------------------------------------------- main run
  async function run(opts) {
    const max = Math.max(1, Number(opts.max) || 40); // max NEW businesses added in this run
    const delay = Math.max(800, Number(opts.delay) || 1500);
    const wantReviews = !!opts.reviews;
    const skipBooking = !!opts.noBooking; // leave out places that show a "Book now" / reserve / appointment button
    const details = !!opts.details || wantReviews || skipBooking; // reading reviews or the booking button needs each place opened

    state.running = true;
    state.stop = false;

    // Keep what earlier runs collected and remember it, so duplicates are skipped.
    const results = await loadResults();
    if (results === null) {
      state.running = false;
      await setStatus("Could not read the saved list, so nothing was changed. Refresh the Google Maps tab (F5) and try again.", { error: true });
      return;
    }
    for (const r of results) r.name = cleanName(r.name);
    const unique = dedupeList(results); // clean up duplicates saved by earlier versions or runs
    if (unique.length !== results.length) {
      results.splice(0, results.length, ...unique);
      await store({ gm_results: results });
    }
    const seen = new Set();
    const byKey = new Map();
    const register = (r) => {
      for (const k of recordKeys(r)) {
        seen.add(k);
        byKey.set(k, r);
      }
    };
    results.forEach(register);

    // Save the list without ever shrinking what is already stored: anything in storage that this run does not
    // hold in memory (for example added from another tab) is merged back in before writing.
    const saveResults = async () => {
      const stored = await loadResults();
      if (stored === null) return; // cannot read the stored list: do not overwrite it
      const mine = new Set();
      results.forEach((r) => recordKeys(r).forEach((k) => mine.add(k)));
      const extra = stored.filter((r) => !recordKeys(r).some((k) => mine.has(k)));
      if (extra.length) {
        extra.forEach((r) => {
          results.push(r);
          register(r);
        });
      }
      await store({ gm_results: results });
    };
    await setStatus(
      results.length
        ? `Continuing: ${results.length} business${results.length === 1 ? "" : "es"} already in the list, new ones are added to it...`
        : "Starting with an empty list...",
      { count: results.length }
    );
    const keepWeb = !!opts.includeWebsite;
    const rejected = new Set(await loadRejected()); // left out for having a website
    const noPhone = new Set((await chrome.storage.local.get("gm_rejected_nophone")).gm_rejected_nophone || []);
    const rejectedBooking = new Set((await chrome.storage.local.get("gm_rejected_booking")).gm_rejected_booking || []);
    const rejectBooking = async (key, nk) => {
      rejectedBooking.add(key);
      if (nk) rejectedBooking.add(nk);
      filtered++;
      await store({ gm_rejected_booking: [...rejectedBooking] });
    };
    let filtered = 0; // rejected: has a website, no phone number, or (when asked) a booking button
    let unverified = 0; // could not open the place to check, so left out
    const reject = async (key, nk, forWebsite) => {
      const set = forWebsite ? rejected : noPhone;
      set.add(key);
      if (nk) set.add(nk);
      filtered++;
      await store(forWebsite ? { gm_rejected: [...rejected] } : { gm_rejected_nophone: [...noPhone] });
    };
    let added = 0;
    let skipped = 0;
    let updated = 0;
    let noReviews = 0;
    let sponsoredSkipped = 0;
    let reviewMisses = 0;
    let missReason = "";

    if (!getFeed()) {
      state.running = false;
      await setStatus("Open a Google Maps search first, so a list of results shows on the left, then press Start.", { error: true, count: results.length });
      return;
    }
    await rememberIndustry();

    // Overall total across all runs since the last Clear all: saved leads that have a website, plus the places
    // that were skipped for having one (remembered in `rejected`, one place-id key per place).
    const withWebsiteTotal = () =>
      results.filter((r) => r.website).length +
      [...rejected].filter((k) => /^(id|url):/.test(k) && !seen.has(k)).length;

    const summary = () =>
      `${added} new, ${updated} updated, ${skipped} duplicate${skipped === 1 ? "" : "s"} skipped, ${results.length} total` +
      ` (${results.filter((r) => !r.website).length} without website, ${withWebsiteTotal()} with website)` +
      (filtered ? `, ${filtered} left out (${[keepWeb ? "no phone" : "website or no phone", skipBooking && "booking button"].filter(Boolean).join(" or ")})` : "") +
      (unverified ? `, ${unverified} could not be checked` : "") +
      (sponsoredSkipped ? `, ${sponsoredSkipped} sponsored skipped` : "") +
      (noReviews ? `, ${noReviews} with no reviews` : "") +
      (reviewMisses ? `, review date unavailable for ${reviewMisses} (${missReason})` : "");

    const readReview = async (rec, extra) => {
      const wanted = rec.name.toLowerCase().slice(0, 15);
      const total = parseInt(extra.reviews || rec.reviews, 10);
      let review = await latestReview(wanted, [], total);
      if (!review && !reviewNone) {
        await sleep(2000); // Maps is sometimes just slow: one more try before giving up
        review = await latestReview(wanted, [], total);
      }
      if (review) return { ...review, review_note: "", review_checked: true };
      if (reviewNone) {
        noReviews++;
        return { review_note: "No reviews on this place", review_checked: true };
      }
      reviewMisses++;
      if (!missReason) missReason = lastReviewFailure;
      return { review_note: "Could not read: " + lastReviewFailure, review_tries: (rec.review_tries || 0) + 1 };
    };

    // A business collected earlier that has no review date yet: open it again and fill in the review columns
    // (and any empty fields). Returns false = not applicable, true = done, "lost" = could not return to the list.
    const enrich = async (a, existing) => {
      if (!wantReviews || !existing || existing.latest_review_date || existing.review_checked || isSponsored(a)) return false;
      // already tried: places with no reviews, or whose reviews could not be read twice, are not opened again
      if (/^No reviews/i.test(existing.review_note || "") || (existing.review_tries || 0) >= 2) return false;
      await setStatus(`Updating ${existing.name} (${added + updated + 1}/${max})...`, { count: results.length });
      const extra = await scrapeDetails(a, existing);
      const review = await readReview(existing, extra);
      for (const [k, v] of Object.entries(extra)) if (!existing[k]) existing[k] = v; // fill blanks only
      if (review) Object.assign(existing, review);
      updated++;
      await saveResults();
      const back = await goBack();
      if (!back) return "lost";
      await sleep(delay);
      return true;
    };

    try {
      let idx = 0;
      let stagnant = 0;

      while (!state.stop && added + updated < max) {
        const anchors = getAnchors();

        if (idx < anchors.length) {
          const a = anchors[idx++];
          const key = placeKey(a.href);
          if (seen.has(key)) {
            const r = await enrich(a, byKey.get(key));
            if (r === "lost") {
              await setStatus("Could not return to the results list. Stopped. " + summary(), { count: results.length, error: true });
              break;
            }
            if (!r) skipped++;
            continue;
          }

          let rec = parseCard(a);
          const nk = nameKey(rec);
          const dupKey = [nk, phoneKey(rec.phone)].find((k) => k && seen.has(k));
          if (dupKey) {
            seen.add(key);
            const existing = byKey.get(dupKey);
            if (existing) byKey.set(key, existing);
            const r = await enrich(a, existing);
            if (r === "lost") {
              await setStatus("Could not return to the results list. Stopped. " + summary(), { count: results.length, error: true });
              break;
            }
            if (!r) skipped++;
            continue;
          }

          // ---- cold-calling filter: needs a phone number and no website ----
          if ([key, nk].some((k) => k && (noPhone.has(k) || (!keepWeb && rejected.has(k)) || (skipBooking && rejectedBooking.has(k))))) {
            filtered++;
            continue;
          }
          if (isSponsored(a)) {
            // ads are never opened (it would count as an ad click) and advertisers normally have a website
            sponsoredSkipped++;
            continue;
          }
          if (rec.website && !keepWeb) {
            await reject(key, nk, true);
            continue;
          }

          // Open the place when asked to, or when the list card showed no phone number.
          if (details || !rec.phone) {
            await setStatus(`Checking ${rec.name} (${added + 1}/${max})...`, { count: results.length });
            const extra = await scrapeDetails(a, rec, skipBooking);
            const booked = extra.booking; // only used to decide, not saved in the lead
            delete extra.booking;
            const opened = Object.keys(extra).length > 0 || !!booked;
            rec = { ...rec, ...extra };
            const bookBlocked = skipBooking && !!booked;
            const qualifies = opened && (keepWeb || !rec.website) && !!rec.phone && !bookBlocked;
            // same business already in the list (same phone, or same name + address)?
            const dupAfter = qualifies && [nameKey(rec), phoneKey(rec.phone)].some((k) => k && seen.has(k));
            let review = null;
            if (qualifies && !dupAfter && wantReviews) {
              await setStatus(`Reading reviews of ${rec.name} (${added + 1}/${max})...`, { count: results.length });
              review = await readReview(rec, extra);
            }
            const back = await goBack();
            if (dupAfter) {
              seen.add(key); // same business (same phone or name+address) already in the list
              skipped++;
              if (!back) {
                await setStatus("Could not return to the results list. Stopped. " + summary(), { count: results.length, error: true });
                break;
              }
              await sleep(delay);
              continue;
            }
            if (!qualifies) {
              if (opened && bookBlocked && (keepWeb || !rec.website) && rec.phone) await rejectBooking(key, nk);
              else if (opened) await reject(key, nk, !keepWeb && !!rec.website);
              else unverified++; // the place did not open: not remembered, so it is tried again next run
              if (!back) {
                await setStatus("Could not return to the results list. Stopped. " + summary(), { count: results.length, error: true });
                break;
              }
              await sleep(delay);
              continue;
            }
            if (review) rec = { ...rec, ...review };
            if (!back) {
              const entry = { ...rec, _key: key, google_maps_url: mapsUrl(a.href) };
              results.push(entry);
              register(entry);
              added++;
              await saveResults();
              await setStatus("Could not return to the results list. Stopped. " + summary(), { count: results.length, error: true });
              break;
            }
            await sleep(delay);
          }

          const entry = { ...rec, _key: key, google_maps_url: mapsUrl(a.href) };
          results.push(entry);
          register(entry);
          added++;
          await saveResults();
          await setStatus(`Added ${added} of ${max} (${skipped} duplicate${skipped === 1 ? "" : "s"} skipped)...`, { count: results.length });
          stagnant = 0;
          continue;
        }

        // need more cards: scroll the results list
        if (endReached()) break;
        const before = anchors.length;
        const feed = getFeed();
        if (!feed) break;
        feed.scrollTo(0, feed.scrollHeight);
        await sleep(delay);
        if (getAnchors().length === before) {
          stagnant += 1;
          if (stagnant >= 4) break;
        } else {
          stagnant = 0;
        }
      }

      state.running = false;
      await setStatus((state.stop ? "Stopped. " : "Done. ") + summary() + ".", {
        count: results.length,
        done: true,
      });
    } catch (e) {
      state.running = false;
      await setStatus("Error: " + (e && e.message ? e.message : e), { count: results.length, error: true });
    }
  }

  // -------------------------------------------------------- debug helpers
  function stripNoise(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll("svg, style, script, img, noscript").forEach((n) => n.remove());
    return clone.outerHTML;
  }

  function diagnose() {
    const feed = getFeed();
    const anchors = getAnchors();
    return {
      ok: true,
      url: location.href,
      feedFound: !!feed,
      cards: anchors.length,
      sample: anchors[0] ? parseCard(anchors[0]) : null,
      headings: [...document.querySelectorAll("h1")].map((h) => clean(h.textContent)).filter(Boolean).slice(0, 3),
      detailSelectorsPresent: {
        address: !!document.querySelector('button[data-item-id="address"]'),
        phone: !!document.querySelector('button[data-item-id^="phone:tel:"]'),
        website: !!document.querySelector('a[data-item-id="authority"]'),
      },
      bookingButton: findBooking(document.querySelector('div[role="main"]') || document) || false, // open a place first
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg && msg.cmd) {
      case "start":
        if (state.running) {
          sendResponse({ ok: false, error: "Already running" });
        } else {
          run(msg.options || {});
          sendResponse({ ok: true });
        }
        break;
      case "stop":
        state.stop = true;
        sendResponse({ ok: true });
        break;
      case "ping":
        sendResponse({ ok: true, running: state.running });
        break;
      case "diagnose":
        sendResponse(diagnose());
        break;
      case "sampleCard": {
        const a = getAnchors()[0];
        const card = a && cardOf(a);
        sendResponse({ ok: !!card, html: card ? stripNoise(card).slice(0, 20000) : "" });
        break;
      }
      case "testReviews": {
        let name = "";
        for (const m of document.querySelectorAll('div[role="main"]')) {
          if (m.getAttribute("aria-label") && !m.querySelector('div[role="feed"]')) {
            name = clean(m.getAttribute("aria-label"));
            break;
          }
        }
        if (!name) {
          for (const hh of document.querySelectorAll("h1")) {
            if (!clean(hh.textContent)) continue;
            const p = hh.closest('div[role="main"]') || hh.parentElement;
            if (p && !p.querySelector('div[role="feed"]')) {
              name = clean(hh.textContent);
              break;
            }
          }
        }
        if (!name) {
          sendResponse({ ok: false, log: ["No open place found. Click one business in the list first so its details open."] });
          break;
        }
        const log = [`Place: ${name}`];
        latestReview(name.toLowerCase().slice(0, 15), log).then((result) => sendResponse({ ok: true, result, log }));
        return true; // answer arrives asynchronously
      }
      case "samplePanel": {
        // the open place's panel: a heading whose panel does NOT contain the results list
        let panel = null;
        for (const h of document.querySelectorAll("h1")) {
          if (!clean(h.textContent)) continue;
          const p = h.closest('div[role="main"]') || h.parentElement;
          if (p && !p.querySelector('div[role="feed"]')) {
            panel = p;
            break;
          }
        }
        sendResponse({ ok: !!panel, html: panel ? stripNoise(panel).slice(0, 60000) : "" });
        break;
      }
      default:
        sendResponse({ ok: false, error: "Unknown command" });
    }
    return false;
  });
})();