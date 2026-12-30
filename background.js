// Maps Cold Call Leads - background service worker (CLOUD MODE)
// Polls a Telegram bot, keeps a queue of Google Maps searches and runs them one by one in a dedicated browser tab
// using the existing content script (content.js). Only active when the popup mode is set to "Cloud".
importScripts("xlsx.js", "export.js");

// ------------------------------------------------------------------ constants
const DEFAULTS = {
  location: "",
  repeat: 1, // how many times each search is run (page is reloaded between runs)
  max: 40, // max new leads per run
  delay: 1500, // ms between steps inside a run
  details: false,
  reviews: false,
  includeWebsite: false,
  noBooking: false, // skip places that have a "Book now" / reserve / appointment button
  gap: 15, // seconds to wait between runs / searches (randomised +-30%)
  format: "xlsx",
  autoExport: false, // send the leads file when the queue finishes
  notify: "search", // run | search | queue
};
const MAX_QUEUE = 200;
const MAX_LINES_PER_MESSAGE = 50;
const STALE_SECONDS = 30 * 60; // commands older than this (sent while the VPS was offline) are ignored
const CLEAR_CONFIRM_SECONDS = 120;
const PAGE_LOAD_MS = 45000;
const TG_FILE_LIMIT = 49 * 1024 * 1024;

const COMMANDS = [
  { command: "help", description: "Show all commands" },
  { command: "status", description: "Queue, settings and leads count" },
  { command: "search", description: "Queue searches (one per line)" },
  { command: "queue", description: "Show the queue" },
  { command: "location", description: "Set the default location" },
  { command: "repeat", description: "Runs per search" },
  { command: "max", description: "Max new leads per run" },
  { command: "export", description: "Send the saved leads file" },
  { command: "websites", description: "Keep businesses with websites: on or off" },
  { command: "split", description: "Separate export files: on or off" },
  { command: "skip", description: "Skip the current search" },
  { command: "stop", description: "Stop now and pause the queue" },
  { command: "pause", description: "Pause after the current run" },
  { command: "resume", description: "Resume the queue" },
  { command: "cancel", description: "Remove queued searches" },
  { command: "settings", description: "Show all settings" },
  { command: "screenshot", description: "Screenshot of the browser tab" },
];

const HELP = [
  "Maps Cold Call Leads - cloud commands",
  "",
  "SEARCH",
  "/search <query> - one search per line. Example:",
  "/search law firm",
  "dentist",
  "hotel | Lagos *3",
  "The saved location is added as \"query in location\". \"| place\" overrides the location for that line, \"| -\" sends the query exactly as typed, \"*3\" runs that search 3 times.",
  "",
  "QUEUE",
  "/queue - list pending searches",
  "/skip - skip the current search",
  "/stop - stop right now and pause",
  "/pause - pause after the current run",
  "/resume - continue",
  "/cancel <number|all> - remove queued searches",
  "/clearqueue - remove everything, including the current search",
  "",
  "SETTINGS (send the command alone to see the current value)",
  "/location <place|none>",
  "/repeat <1-20> - runs per search",
  "/max <1-500> - max new leads per run",
  "/delay <800-10000> - ms between steps",
  "/details on|off - open each place to double-check",
  "/reviews on|off - also read the latest review date (slow)",
  "/gap <0-600> - seconds between runs",
  "/format xlsx|csv - default export format",
  "/websites on|off - also keep businesses that have a website",
  "/nobooking on|off - skip businesses that have a Book now / reserve button (opens every place)",
  "/split on|off - separate files for with / without website",
  "/autoexport on|off - send the file when the queue ends",
  "/notify run|search|queue - how chatty the progress messages are",
  "/settings - show everything",
  "",
  "LEADS & TOOLS",
  "/export [xlsx|csv] - send the saved leads",
  "/status - what is happening now",
  "/screenshot - picture of the browser tab (handy for CAPTCHAs)",
  "/clearleads - delete all saved leads (asks for confirmation)",
].join("\n");

// ------------------------------------------------------------------ state
let CFG = { mode: "local", token: "", chatId: "" }; // written by the popup
let S = null; // persisted cloud state (written only here)
let loopsToken = 0;
let loopsRunning = false;
const rt = { stop: false, skip: false, runActive: false }; // in-memory flags

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const onoff = (v) => (v ? "on" : "off");
function parseBool(s) {
  s = String(s || "").trim().toLowerCase();
  if (["on", "yes", "true", "1", "y"].includes(s)) return true;
  if (["off", "no", "false", "0", "n"].includes(s)) return false;
  return null;
}
// sleeps up to ms, returns false early when ok() turns false
async function napWhile(ms, ok) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!ok()) return false;
    await sleep(Math.min(1000, Math.max(50, end - Date.now())));
  }
  return ok();
}

function defaultState() {
  return {
    settings: { ...DEFAULTS },
    queue: [],
    paused: false,
    pauseReason: "",
    offset: 0,
    tabId: null,
    bot: "",
    conn: "idle", // idle | online | offline | error
    lastError: "",
    statusText: "",
    nextTaskId: 1,
    announced: "",
    fatalToken: "",
  };
}

async function loadAll() {
  const d = await chrome.storage.local.get(["gm_cloud", "gm_cloud_state"]);
  CFG = Object.assign({ mode: "local", token: "", chatId: "" }, d.gm_cloud || {});
  S = Object.assign(defaultState(), d.gm_cloud_state || {});
  S.settings = Object.assign({}, DEFAULTS, S.settings || {});
  if (!Array.isArray(S.queue)) S.queue = [];
}
const save = () => chrome.storage.local.set({ gm_cloud_state: S }).catch(() => {});
function setStatusText(t) {
  S.statusText = t;
  save();
}

// ------------------------------------------------------------------ telegram
async function tg(method, params, opts = {}) {
  if (!CFG.token) throw new Error("No bot token");
  const url = `https://api.telegram.org/bot${CFG.token}/${method}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const init = opts.formData
      ? { method: "POST", body: opts.formData }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params || {}) };
    init.signal = AbortSignal.timeout(opts.timeoutMs || 30000);
    const res = await fetch(url, init);
    let data = null;
    try {
      data = await res.json();
    } catch (e) { /* not JSON */ }
    if (data && data.ok) return data.result;
    const err = new Error((data && data.description) || "HTTP " + res.status);
    err.code = (data && data.error_code) || res.status;
    err.retryAfter = data && data.parameters && data.parameters.retry_after;
    if (err.code === 429 && err.retryAfter && err.retryAfter <= 60 && attempt === 0 && !opts.formData) {
      await sleep(err.retryAfter * 1000 + 500);
      continue;
    }
    throw err;
  }
}

function chunk(text, size = 3800) {
  const out = [];
  let cur = "";
  for (let line of String(text).split("\n")) {
    while (line.length > size) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      out.push(line.slice(0, size));
      line = line.slice(size);
    }
    if ((cur ? cur.length + 1 : 0) + line.length > size) {
      out.push(cur);
      cur = line;
    } else {
      cur = cur ? cur + "\n" + line : line;
    }
  }
  if (cur) out.push(cur);
  return out.length ? out : [""];
}

async function say(text, chatId = CFG.chatId) {
  if (!chatId) return;
  for (const part of chunk(text)) {
    try {
      await tg("sendMessage", { chat_id: chatId, text: part, disable_web_page_preview: true });
    } catch (e) {
      console.warn("sendMessage failed:", e.message);
    }
  }
}

async function sendFile(method, field, blob, filename, caption) {
  const fd = new FormData();
  fd.append("chat_id", CFG.chatId);
  fd.append(field, blob, filename);
  if (caption) fd.append("caption", caption.slice(0, 1000));
  return tg(method, null, { formData: fd, timeoutMs: 120000 });
}

// ------------------------------------------------------------------ helpers: leads, queries
async function loadLeads() {
  const d = await chrome.storage.local.get("gm_results");
  return Array.isArray(d.gm_results) ? d.gm_results : [];
}
const countLeads = async () => (await loadLeads()).length;

const fullQuery = (t) => (t.location ? `${t.query} in ${t.location}` : t.query);
const searchUrl = (q) => "https://www.google.com/maps/search/" + encodeURIComponent(q).replace(/%20/g, "+") + "?hl=en";

// "law firm"            -> query only (location added from settings)
// "law firm | Lagos"    -> own location
// "law firm | -"        -> exactly as typed
// "law firm *3"         -> repeat this search 3 times
function parseSearchLine(line) {
  let text = line.trim();
  let repeat = S.settings.repeat;
  const m = text.match(/\s\*\s?(\d{1,2})$/);
  if (m) {
    repeat = clamp(parseInt(m[1], 10), 1, 20);
    text = text.slice(0, m.index).trim();
  }
  let query = text;
  let location = S.settings.location;
  const bar = text.indexOf("|");
  if (bar >= 0) {
    query = text.slice(0, bar).trim();
    const l = text.slice(bar + 1).trim();
    location = /^(-|none)$/i.test(l) ? "" : l;
  }
  query = query.replace(/\s+/g, " ").slice(0, 150);
  if (!query) return null;
  return { query, location: location.slice(0, 100), repeat };
}

function settingsText() {
  const s = S.settings;
  return [
    "SETTINGS",
    `Location: ${s.location || "(none - queries are sent as typed)"}`,
    `Runs per search: ${s.repeat}`,
    `Max new leads per run: ${s.max}`,
    `Step delay: ${s.delay} ms`,
    `Open each place (details): ${onoff(s.details)}`,
    `Read review dates: ${onoff(s.reviews)}`,
    `Gap between runs: ${s.gap} s`,
    `Keep businesses with websites: ${onoff(s.includeWebsite)}`,
    `Skip businesses with a Book now button: ${onoff(s.noBooking)}`,
    `Export format: ${s.format}`,
    `Auto-export when queue ends: ${onoff(s.autoExport)}`,
    `Progress messages: ${s.notify}`,
  ].join("\n");
}

const taskLine = (t, i) =>
  `${i + 1}. ${fullQuery(t)}  x${t.repeat}${t.runsDone ? ` (${t.runsDone} done)` : ""}${i === 0 && rt.runActive ? "  <- running" : ""}`;

function queueText() {
  if (!S.queue.length) return "The queue is empty.";
  const shown = S.queue.slice(0, 40).map(taskLine);
  if (S.queue.length > 40) shown.push(`... and ${S.queue.length - 40} more`);
  return `QUEUE (${S.queue.length})${S.paused ? " - PAUSED" : ""}\n` + shown.join("\n");
}

async function statusText() {
  const n = await countLeads();
  const cur = S.queue[0];
  const lines = [];
  lines.push(`Cloud mode: ${S.conn}${S.bot ? " (@" + S.bot + ")" : ""}`);
  if (S.paused) lines.push(`PAUSED: ${S.pauseReason || "paused"} - send /resume`);
  if (cur) {
    lines.push(`${rt.runActive ? "Now" : "Next"}: ${fullQuery(cur)} - run ${Math.min(cur.runsDone + 1, cur.repeat)}/${cur.repeat}`);
    lines.push(`Waiting after it: ${S.queue.length - 1}`);
  } else {
    lines.push("Idle - the queue is empty.");
  }
  if (S.statusText) lines.push(`Last status: ${S.statusText}`);
  lines.push(`Leads saved: ${n}`);
  const ind = (await chrome.storage.local.get("gm_industries")).gm_industries;
  if (Array.isArray(ind) && ind.length) lines.push(`Industries scraped: ${ind.join(", ")}`);
  lines.push("");
  lines.push(settingsText());
  return lines.join("\n");
}

// ------------------------------------------------------------------ telegram commands
async function handleUpdate(u) {
  const m = u.message;
  if (!m || typeof m.text !== "string" || !m.chat) return;
  const chatId = String(m.chat.id);

  // not paired yet: only /start is answered, with the chat id to paste into the extension
  if (!CFG.chatId) {
    if (/^\/start\b/i.test(m.text) && m.chat.type === "private") {
      await say(`Your chat ID is ${chatId}\nEnter it in the extension (Cloud mode > Chat ID) and press Save & connect.`, chatId);
    }
    return;
  }
  if (chatId !== String(CFG.chatId)) return; // everyone else is ignored silently
  if (m.from && m.from.is_bot) return;

  const age = Date.now() / 1000 - (m.date || 0);
  if (age > STALE_SECONDS) {
    S.staleIgnored = (S.staleIgnored || 0) + 1;
    return;
  }
  // the first line may carry the argument and the following lines belong to it (multi-line /search)
  const first = m.text.match(/^\/([a-z_]+)(?:@\w+)?/i);
  if (!first) {
    await say("Send /help to see what I can do. To queue searches use /search, one per line.");
    return;
  }
  const cmd = first[1].toLowerCase();
  const rest = m.text.slice(first[0].length).replace(/^[ \t]+/, "");
  try {
    await handleCommand(cmd, rest, m, age);
  } catch (e) {
    await say("Something went wrong with that command: " + (e && e.message ? e.message : e));
  }
}

async function setInt(key, lo, hi, arg, label, unit = "") {
  const cur = S.settings[key];
  if (!arg) return say(`${label}: ${cur}${unit}\nChange it with /${key} <${lo}-${hi}>`);
  if (!/^\d+$/.test(arg.trim())) return say(`Please send a whole number between ${lo} and ${hi}.`);
  const n = parseInt(arg, 10);
  if (n < lo || n > hi) return say(`Please send a number between ${lo} and ${hi}.`);
  S.settings[key] = n;
  save();
  return say(`${label} set to ${n}${unit}.`);
}

async function setBool(key, arg, label) {
  if (!arg) return say(`${label}: ${onoff(S.settings[key])}\nChange it with /${key.toLowerCase()} on or off`);
  const b = parseBool(arg.split(/\s+/)[0]);
  if (b === null) return say("Please send on or off.");
  S.settings[key] = b;
  save();
  let extra = "";
  if (key === "reviews" && b) extra = "\n(Reading review dates opens every place and is the slowest option.)";
  if (key === "noBooking" && b) extra = "\n(Checking for a booking button opens every place, so runs are slower.)";
  return say(`${label} is now ${onoff(b)}.${extra}`);
}

async function handleCommand(cmd, rest, m, age) {
  const arg = rest.trim();
  switch (cmd) {
    case "start":
    case "help":
      return say(HELP);
    case "status":
      return say(await statusText());
    case "settings":
      return say(settingsText());
    case "queue":
      return say(queueText());
    case "search":
      return cmdSearch(rest);

    // ---- settings
    case "location": {
      if (!arg) return say(`Location: ${S.settings.location || "(none)"}\nChange it with /location Port Harcourt (or /location none).`);
      S.settings.location = /^(none|-|off|clear)$/i.test(arg) ? "" : arg.replace(/\s+/g, " ").slice(0, 100);
      save();
      return say(S.settings.location ? `Location set to: ${S.settings.location}\nA search "dentist" will now run as "dentist in ${S.settings.location}".` : "Location cleared. Searches are sent exactly as typed.");
    }
    case "repeat":
      return setInt("repeat", 1, 20, arg, "Runs per search");
    case "max":
      return setInt("max", 1, 500, arg, "Max new leads per run");
    case "delay":
      return setInt("delay", 800, 10000, arg, "Step delay", " ms");
    case "gap":
      return setInt("gap", 0, 600, arg, "Gap between runs", " s");
    case "details":
      return setBool("details", arg, "Open each place");
    case "reviews":
      return setBool("reviews", arg, "Read review dates");
    case "websites":
      return setBool("includeWebsite", arg, "Keep businesses with websites");
    case "nobooking":
      return setBool("noBooking", arg, "Skip businesses with a Book now button");
    case "split": {
      if (!/^(on|off)$/i.test(arg)) return say("Send /split on (two files: with and without website) or /split off (one combined file).");
      const { gm_export } = await chrome.storage.local.get("gm_export");
      const split = /^on$/i.test(arg);
      await chrome.storage.local.set({ gm_export: { ...gm_export, split } });
      return say(split ? "Exports will be two separate files." : "Exports will be one combined file.");
    }
    case "autoexport":
      return setBool("autoExport", arg, "Auto-export when the queue ends");
    case "format": {
      if (!arg) return say(`Export format: ${S.settings.format}\nChange it with /format xlsx or /format csv`);
      const f = arg.toLowerCase();
      if (f !== "xlsx" && f !== "csv") return say("Format must be xlsx or csv.");
      S.settings.format = f;
      save();
      return say(`Export format set to ${f}.`);
    }
    case "notify": {
      const v = arg.toLowerCase();
      if (!v) return say(`Progress messages: ${S.settings.notify}\nrun = after every run, search = after every search, queue = only when the whole queue is done.`);
      if (!["run", "search", "queue"].includes(v)) return say("Use /notify run, /notify search or /notify queue.");
      S.settings.notify = v;
      save();
      return say(`Progress messages set to: ${v}`);
    }

    // ---- queue control
    case "pause":
      S.paused = true;
      S.pauseReason = "paused by you";
      save();
      return say("Paused. The current run will finish first. /resume to continue.");
    case "resume":
      S.paused = false;
      S.pauseReason = "";
      rt.stop = false;
      save();
      return say(S.queue.length ? "Resumed." : "Resumed (the queue is empty).");
    case "stop":
      rt.stop = true;
      S.paused = true;
      S.pauseReason = "stopped by you";
      save();
      if (rt.runActive) await sendToTab({ cmd: "stop" });
      return say("Stopping now. Leads found so far are kept. /resume continues with the same search.");
    case "skip": {
      if (!S.queue.length) return say("Nothing to skip.");
      if (rt.runActive) {
        rt.skip = true;
        await sendToTab({ cmd: "stop" });
        return say("Skipping the current search...");
      }
      const t = S.queue.shift();
      save();
      return say(`Skipped: ${fullQuery(t)}`);
    }
    case "cancel": {
      if (!arg) return say("Use /cancel <number> (see /queue) or /cancel all.");
      if (/^all$/i.test(arg)) {
        const keep = rt.runActive ? S.queue.slice(0, 1) : [];
        const removed = S.queue.length - keep.length;
        S.queue = keep;
        save();
        return say(`Removed ${removed} queued search${removed === 1 ? "" : "es"}.${keep.length ? " The one running now continues (use /skip to stop it)." : ""}`);
      }
      const nums = [...new Set(arg.split(/[\s,]+/).map((x) => parseInt(x, 10)).filter((n) => n >= 1 && n <= S.queue.length))];
      if (!nums.length) return say("No matching queue numbers. See /queue.");
      if (rt.runActive && nums.includes(1)) return say("Search 1 is running now. Use /skip for that one.");
      const ids = new Set(nums.map((n) => S.queue[n - 1].id));
      const gone = S.queue.filter((t) => ids.has(t.id));
      S.queue = S.queue.filter((t) => !ids.has(t.id));
      save();
      return say(`Removed:\n` + gone.map((t) => "- " + fullQuery(t)).join("\n"));
    }
    case "clearqueue": {
      const n = S.queue.length;
      S.queue = [];
      if (rt.runActive) {
        rt.skip = true;
        await sendToTab({ cmd: "stop" });
      }
      save();
      return say(`Queue cleared (${n} removed).`);
    }

    // ---- leads
    case "export": {
      const f = arg ? arg.toLowerCase() : S.settings.format;
      if (f !== "xlsx" && f !== "csv") return say("Format must be xlsx or csv. Example: /export csv");
      return doExport(f);
    }
    case "clearleads": {
      const n = await countLeads();
      if (/^confirm$/i.test(arg)) {
        if (age > CLEAR_CONFIRM_SECONDS) return say("That confirmation is too old. Send /clearleads again.");
        if (rt.runActive) return say("A search is running. Send /stop first, then /clearleads confirm.");
        await chrome.storage.local.set({ gm_results: [], gm_rejected: [], gm_rejected_nophone: [], gm_rejected_booking: [], gm_industries: [] });
        return say(`Deleted ${n} saved lead${n === 1 ? "" : "s"}, the list of already-checked places and the list of industries scraped.`);
      }
      return say(`This will delete ${n} saved lead${n === 1 ? "" : "s"} (and the memory of places already checked). Run /export first if you want a copy.\nTo go ahead send: /clearleads confirm`);
    }
    case "screenshot":
      return doScreenshot();
    default:
      return say(`Unknown command /${cmd}. Send /help.`);
  }
}

async function cmdSearch(rest) {
  const lines = rest.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) {
    return say("Send the searches after the command, one per line. Example:\n/search law firm\ndentist\nhotel | Lagos *3");
  }
  if (lines.length > MAX_LINES_PER_MESSAGE) return say(`Please send at most ${MAX_LINES_PER_MESSAGE} searches per message.`);
  if (S.queue.length + lines.length > MAX_QUEUE) return say(`The queue is limited to ${MAX_QUEUE} searches (${S.queue.length} waiting).`);
  const added = [];
  for (const line of lines) {
    const p = parseSearchLine(line);
    if (!p) continue;
    const t = { id: S.nextTaskId++, ...p, runsDone: 0, added: 0, phase: "", note: "" };
    S.queue.push(t);
    added.push(t);
  }
  save();
  if (!added.length) return say("I could not read any search from that.");
  const startIdx = S.queue.length - added.length;
  let msg = `Queued ${added.length} search${added.length === 1 ? "" : "es"}:\n` + added.map((t, i) => taskLine(t, startIdx + i)).join("\n");
  if (S.paused) msg += `\nThe queue is paused (${S.pauseReason}). Send /resume to start.`;
  else if (startIdx > 0) msg += `\n${startIdx} search${startIdx === 1 ? " is" : "es are"} ahead of these.`;
  const noLoc = added.filter((t) => !t.location).length;
  if (noLoc) msg += `\nNote: ${noLoc} search${noLoc === 1 ? " has" : "es have"} no location, so ${noLoc === 1 ? "it is" : "they are"} sent exactly as typed. Set one with /location.`;
  return say(msg);
}

async function doExport(format) {
  const rows = await loadLeads();
  if (!rows.length) return say("No leads saved yet.");
  const { gm_export } = await chrome.storage.local.get("gm_export");
  for (const f of buildExportFiles(rows, format, gm_export)) {
    if (f.blob.size > TG_FILE_LIMIT) {
      await say(`${f.filename} is larger than Telegram allows (50 MB). Try /export csv, or export from the extension popup.`);
      continue;
    }
    await say(`Preparing ${f.count} leads (${format.toUpperCase()})...`);
    try {
      await sendFile("sendDocument", "document", f.blob, f.filename, `${f.count} leads - ${f.filename}`);
    } catch (e) {
      await say("Could not send the file: " + e.message);
    }
  }
}

async function doScreenshot() {
  let tab = null;
  try {
    if (S.tabId != null) tab = await chrome.tabs.get(S.tabId);
  } catch (e) { /* tab gone */ }
  if (!tab) return say("There is no browser tab open yet. It is created when the first search starts.");
  try {
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
    await sleep(600);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 70 });
    const blob = await (await fetch(dataUrl)).blob();
    await sendFile("sendPhoto", "photo", blob, "screen.jpg", (tab.url || "").slice(0, 300));
  } catch (e) {
    await say("Could not take a screenshot: " + e.message);
  }
}

// ------------------------------------------------------------------ polling loop
async function pollLoop(tok) {
  const ok = () => tok === loopsToken;
  let backoff = 2000;

  // 1. validate the token
  while (ok()) {
    try {
      const me = await tg("getMe");
      if (!ok()) return; // disconnected / restarted while waiting
      S.bot = me.username || "";
      S.conn = "online";
      S.lastError = "";
      save();
      try {
        await tg("deleteWebhook", { drop_pending_updates: false }); // a webhook would block getUpdates (409)
      } catch (e) { /* not fatal */ }
      break;
    } catch (e) {
      if (e.code === 401 || e.code === 404) {
        S.conn = "error";
        S.lastError = "Telegram rejected the bot token. Check it in the extension.";
        S.fatalToken = CFG.token;
        save();
        if (ok()) stopLoops();
        return;
      }
      S.conn = "offline";
      S.lastError = "Cannot reach Telegram: " + e.message;
      save();
      await napWhile(backoff, ok);
      backoff = Math.min(backoff * 2, 60000);
    }
  }
  if (!ok()) return;

  try {
    await tg("setMyCommands", { commands: COMMANDS });
  } catch (e) { /* cosmetic */ }
  const sig = S.bot + "|" + CFG.chatId;
  if (CFG.chatId && S.announced !== sig) {
    S.announced = sig;
    save();
    await say("Cloud mode is online. Send /help for the commands.");
  }

  // 2. long-poll for updates
  backoff = 2000;
  while (ok()) {
    try {
      const updates = await tg("getUpdates", { offset: S.offset || undefined, timeout: 20, allowed_updates: ["message"] }, { timeoutMs: 28000 });
      if (!ok()) return; // disconnected while the long poll was waiting: leave the state alone
      if (S.conn !== "online" || S.lastError) {
        S.conn = "online";
        S.lastError = "";
        save();
      }
      backoff = 2000;
      for (const u of updates) {
        if (!ok()) return;
        S.offset = u.update_id + 1; // at-most-once: a command is never run twice
        save();
        try {
          await handleUpdate(u);
        } catch (e) {
          console.warn("update failed:", e && e.message);
        }
      }
      if (S.staleIgnored) {
        const n = S.staleIgnored;
        S.staleIgnored = 0;
        save();
        await say(`Ignored ${n} old message${n === 1 ? "" : "s"} (older than ${STALE_SECONDS / 60} minutes) sent while I was offline.`);
      }
    } catch (e) {
      if (!ok()) return;
      if (e.code === 401) {
        S.conn = "error";
        S.lastError = "Telegram rejected the bot token. Check it in the extension.";
        S.fatalToken = CFG.token;
        save();
        stopLoops();
        return;
      }
      if (e.code === 409) {
        S.conn = "offline";
        S.lastError = "Another program is reading this bot's messages (the same bot token running somewhere else?). Use a separate bot per browser.";
        save();
        try {
          await tg("deleteWebhook", { drop_pending_updates: false });
        } catch (e2) { /* ignore */ }
        await napWhile(10000, ok);
        continue;
      }
      if (e.code === 429 && e.retryAfter) {
        await napWhile((e.retryAfter + 1) * 1000, ok);
        continue;
      }
      if (S.conn !== "offline") {
        S.conn = "offline";
        S.lastError = "Cannot reach Telegram: " + e.message;
        save();
      }
      await napWhile(backoff, ok);
      backoff = Math.min(backoff * 2, 60000);
    }
  }
}

// ------------------------------------------------------------------ browser tab
async function ensureTab() {
  if (S.tabId != null) {
    try {
      const t = await chrome.tabs.get(S.tabId);
      if (t) return t.id;
    } catch (e) { /* closed */ }
  }
  const w = await chrome.windows.create({ url: "about:blank", type: "normal", width: 1366, height: 900, focused: true });
  const t = w.tabs && w.tabs[0];
  if (!t) throw new Error("Could not open a browser window");
  S.tabId = t.id;
  save();
  return t.id;
}

function navigate(tabId, url, timeout = 30000) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = (v) => {
      if (finished) return;
      finished = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve(v);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") finish(true);
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(() => finish(false), timeout);
    chrome.tabs.update(tabId, { url, active: true }).catch(() => finish(false));
  });
}

async function sendToTab(msg, timeout = 10000) {
  if (S.tabId == null) return null;
  try {
    return await Promise.race([chrome.tabs.sendMessage(S.tabId, msg), sleep(timeout).then(() => null)]);
  } catch (e) {
    return null; // content script not there (yet)
  }
}

async function acceptConsent(tabId) {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const btns = [...document.querySelectorAll("button, input[type=submit]")];
        const text = (b) => (b.innerText || b.value || b.getAttribute("aria-label") || "").trim();
        const pick = (re) => btns.find((b) => re.test(text(b)));
        const b = pick(/^reject all/i) || pick(/^accept all/i) || pick(/^i agree/i);
        if (b) {
          b.click();
          return true;
        }
        return false;
      },
    });
    return !!(r && r.result);
  } catch (e) {
    return false;
  }
}

const isMapsUrl = (u) => /^https:\/\/(([a-z0-9-]+\.)*google\.[a-z.]+\/maps|maps\.google\.[a-z.]+)/i.test(u || "");
const isCaptchaUrl = (u) => /google\.[a-z.]+\/sorry\/|google\.[a-z.]+\/recaptcha/i.test(u || "");

// Loads the search in the tab and waits until the results list is on screen.
// -> {status: "ok"} | "captcha" | "nofeed" | "stopped" | "failed"
async function openSearch(task, tok) {
  const url = searchUrl(fullQuery(task));
  const dead = () => tok !== loopsToken || CFG.mode !== "cloud" || rt.stop || rt.skip;
  let lastMsg = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (dead()) return { status: "stopped" };
    let tabId;
    try {
      tabId = await ensureTab();
    } catch (e) {
      return { status: "failed", msg: e.message };
    }
    try {
      const t = await chrome.tabs.get(tabId);
      if (t.url && t.url !== "about:blank" && !t.url.startsWith("chrome://newtab")) await navigate(tabId, "about:blank", 8000); // clean slate
    } catch (e) { /* ignore */ }
    await navigate(tabId, url, PAGE_LOAD_MS);

    const deadline = Date.now() + PAGE_LOAD_MS;
    let consentTries = 0;
    let verdict = null;
    while (Date.now() < deadline) {
      if (dead()) return { status: "stopped" };
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch (e) {
        lastMsg = "The browser tab was closed";
        break;
      }
      const u = tab.url || "";
      if (isCaptchaUrl(u)) return { status: "captcha" };
      if (/^https:\/\/consent\.google\./i.test(u)) {
        if (consentTries++ < 3) {
          await acceptConsent(tabId);
          await sleep(3500);
          continue;
        }
        return { status: "failed", msg: "Stuck on Google's consent page. Use /screenshot to look at it." };
      }
      if (tab.status === "complete" && isMapsUrl(u)) {
        const d = await sendToTab({ cmd: "diagnose" }, 5000);
        if (d && d.feedFound && d.cards > 0) {
          await sleep(1200);
          return { status: "ok" };
        }
        if (d && !d.feedFound && /\/maps\/place\//.test(u)) {
          verdict = { status: "nofeed", msg: "Google opened a single place instead of a list of results (too specific a search?)" };
          break;
        }
      } else if (tab.status === "complete" && u && !isMapsUrl(u) && u !== "about:blank") {
        // redirected somewhere unexpected: try loading the search again
        await navigate(tabId, url, 20000);
      }
      await sleep(1500);
    }
    if (verdict) return verdict;
    lastMsg = lastMsg || "No list of results appeared (no results for this search, or the page did not load)";
    if (attempt === 1) {
      try {
        await chrome.tabs.remove(tabId); // fresh tab for the second attempt
      } catch (e) { /* ignore */ }
      S.tabId = null;
      save();
    }
  }
  return { status: "nofeed", msg: lastMsg };
}

// ------------------------------------------------------------------ one run of one search
async function waitRunDone(task, tok) {
  const startedAt = task.runStartedAt;
  const stallMs = (S.settings.reviews ? 6 : 4) * 60000;
  let lastTs = 0;
  let lastSeen = Date.now();
  let lastCheck = 0;
  let lastSave = 0;
  let stopSent = false;
  let stopAt = 0;
  for (;;) {
    if (tok !== loopsToken || CFG.mode !== "cloud") {
      await sendToTab({ cmd: "stop" });
      return { status: "stopped" };
    }
    if ((rt.stop || rt.skip) && !stopSent) {
      stopSent = true;
      stopAt = Date.now();
      await sendToTab({ cmd: "stop" });
    }
    if (stopSent && Date.now() - stopAt > 60000) return { status: "stopped" }; // content script never confirmed

    const { gm_status: s } = await chrome.storage.local.get("gm_status");
    if (s && s.ts >= startedAt) {
      if (s.ts !== lastTs) {
        lastTs = s.ts;
        lastSeen = Date.now();
        if (s.text && Date.now() - lastSave > 5000) {
          lastSave = Date.now();
          setStatusText(`${fullQuery(task)} (run ${task.runsDone + 1}/${task.repeat}): ${s.text}`);
        }
      }
      if (s.running === false && (s.done || s.error)) {
        if (stopSent) return { status: "stopped", text: s.text };
        if (s.error && !s.done) return { status: "failed", msg: s.text || "The collector reported an error" };
        return { status: "done", text: s.text };
      }
    }
    if (Date.now() - lastCheck > 10000) {
      lastCheck = Date.now();
      let tab = null;
      try {
        tab = await chrome.tabs.get(S.tabId);
      } catch (e) { /* closed */ }
      if (!tab) return { status: "failed", msg: "The browser tab was closed during the run" };
      if (isCaptchaUrl(tab.url)) return { status: "captcha" };
    }
    if (Date.now() - lastSeen > stallMs) {
      await sendToTab({ cmd: "stop" });
      return { status: "failed", msg: "The page stopped responding" };
    }
    await sleep(2000);
  }
}

async function doRun(task, tok) {
  const st = S.settings;
  const resuming = task.phase === "running" && task.runStartedAt; // service worker restarted mid-run: just keep watching
  if (!resuming) {
    const nav = await openSearch(task, tok);
    if (nav.status !== "ok") return nav;
    task.countBefore = await countLeads();
    task.runStartedAt = Date.now();
    task.phase = "running";
    save();
    const options = { max: st.max, delay: st.delay, details: !!(st.details || st.reviews || st.noBooking), reviews: !!st.reviews, includeWebsite: !!st.includeWebsite, noBooking: !!st.noBooking };
    const r = await sendToTab({ cmd: "start", options });
    if (!r || !r.ok) {
      task.phase = "";
      save();
      return { status: "failed", msg: (r && r.error) || "Could not start the collector on the page" };
    }
  }
  rt.runActive = true;
  let res;
  try {
    res = await waitRunDone(task, tok);
  } finally {
    rt.runActive = false;
  }
  task.phase = "";
  const after = await countLeads();
  res.added = Math.max(0, after - (task.countBefore == null ? after : task.countBefore));
  save();
  return res;
}

const gapMs = () => Math.round(S.settings.gap * 1000 * (0.7 + Math.random() * 0.6));

async function executeTask(task, tok) {
  const alive = () => tok === loopsToken && CFG.mode === "cloud";
  let failures = 0;
  while (alive() && task.runsDone < task.repeat) {
    if (S.paused || rt.stop) return; // stays at the head of the queue
    if (rt.skip) break;
    const res = await doRun(task, tok);
    if (!alive()) return;
    if (res.added) task.added += res.added;

    if (res.status === "done") {
      task.runsDone++;
      failures = 0;
      save();
      if (S.settings.notify === "run") {
        await say(`${fullQuery(task)} - run ${task.runsDone}/${task.repeat}: +${res.added} new. ${res.text || ""}`.trim());
      }
    } else if (res.status === "stopped") {
      if (rt.skip) break;
      save();
      return;
    } else if (res.status === "captcha") {
      S.paused = true;
      S.pauseReason = "Google is asking for a CAPTCHA";
      save();
      await say(
        "Google is showing a CAPTCHA / 'unusual traffic' page, so I paused the queue.\n" +
          "Send /screenshot to see it, solve it on the VPS (VNC / remote desktop), then send /resume. " +
          "Raising /gap and lowering /max helps avoid it."
      );
      return;
    } else if (res.status === "nofeed") {
      task.note = res.msg || "No results";
      break;
    } else {
      failures++;
      if (failures >= 2) {
        task.note = "Failed: " + (res.msg || "unknown error");
        break;
      }
      await say(`Problem with "${fullQuery(task)}": ${res.msg || "unknown error"}. Trying that run again...`);
    }

    if (task.runsDone < task.repeat) {
      await napWhile(gapMs(), () => alive() && !S.paused && !rt.stop && !rt.skip);
    }
  }
  if (!alive()) return;

  // finished: all runs done, skipped, or given up
  const skipped = rt.skip;
  rt.skip = false;
  S.queue = S.queue.filter((t) => t.id !== task.id);
  save();
  const total = await countLeads();
  if (S.settings.notify !== "queue" || task.note) {
    await say(
      `${task.note ? "Problem: " : skipped ? "Skipped: " : "Finished: "}${fullQuery(task)} - ${task.added} new lead${task.added === 1 ? "" : "s"} in ${task.runsDone} run${task.runsDone === 1 ? "" : "s"}. Total saved: ${total}.` +
        (task.note ? `\n${task.note}` : "")
    );
  }
  if (!S.queue.length) {
    setStatusText("Queue finished.");
    await say(`Queue finished. Total leads saved: ${total}.`);
    if (S.settings.autoExport && total) await doExport(S.settings.format);
    try {
      if (S.tabId != null) await chrome.tabs.update(S.tabId, { url: "about:blank" }); // free memory while idle
    } catch (e) { /* ignore */ }
  } else if (alive() && !S.paused) {
    await napWhile(gapMs(), () => alive() && !S.paused && !rt.stop);
  }
}

async function runnerLoop(tok) {
  while (tok === loopsToken) {
    try {
      if (S.paused || !S.queue.length) {
        await sleep(1500);
        continue;
      }
      await executeTask(S.queue[0], tok);
    } catch (e) {
      console.warn("runner error:", e && e.message);
      S.lastError = "Runner error: " + (e && e.message ? e.message : e);
      save();
      await sleep(3000);
    }
  }
}

// ------------------------------------------------------------------ lifecycle
function stopLoops() {
  loopsToken++;
  loopsRunning = false;
}

function ensureLoops() {
  const want = CFG.mode === "cloud" && !!CFG.token && !(S.fatalToken && S.fatalToken === CFG.token);
  if (!want) {
    if (loopsRunning) stopLoops();
    if (CFG.mode !== "cloud" && S.conn !== "idle") {
      S.conn = "idle";
      save();
    }
    return;
  }
  if (loopsRunning) return;
  loopsRunning = true;
  const tok = ++loopsToken;
  pollLoop(tok).catch((e) => console.warn("pollLoop ended:", e && e.message));
  runnerLoop(tok);
}

let initPromise = null;
function init() {
  if (!initPromise) {
    initPromise = (async () => {
      await loadAll();
      chrome.alarms.create("gm_keepalive", { periodInMinutes: 0.5 });
      ensureLoops();
    })();
  }
  return initPromise;
}

init();
chrome.runtime.onStartup.addListener(() => init());
chrome.runtime.onInstalled.addListener(() => init());
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "gm_keepalive") init().then(ensureLoops);
});

// Disconnect button: say goodbye in Telegram, stop everything, forget the token and chat id.
async function disconnect() {
  await init();
  if (CFG.token && CFG.chatId) {
    // never let an unreachable Telegram hold the button up
    await Promise.race([say("Cloud mode was disconnected from this browser. The queue was cleared; saved leads and settings are kept."), sleep(4000)]);
  }
  stopLoops();
  await sendToTab({ cmd: "stop" }); // stop a search that is running in the Maps tab
  rt.stop = false;
  rt.skip = false;
  const tabId = S.tabId;
  S.queue = [];
  S.paused = false;
  S.pauseReason = "";
  S.bot = "";
  S.conn = "idle";
  S.lastError = "";
  S.statusText = "";
  S.announced = "";
  S.offset = 0;
  S.fatalToken = "";
  S.tabId = null;
  await save();
  if (tabId != null) {
    try {
      await chrome.tabs.remove(tabId); // close the browser tab that cloud mode was using
    } catch (e) { /* already closed */ }
  }
  await chrome.storage.local.set({ gm_cloud: { mode: "cloud", token: "", chatId: "", saved: Date.now() } });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.cmd !== "gm_disconnect") return false;
  disconnect().then(
    () => sendResponse({ ok: true }),
    (e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) })
  );
  return true; // answer arrives asynchronously
});

// the popup changed mode / token / chat id
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.gm_cloud || !S) return;
  const prev = CFG;
  CFG = Object.assign({ mode: "local", token: "", chatId: "" }, changes.gm_cloud.newValue || {});
  if (prev.token !== CFG.token) {
    S.bot = "";
    S.fatalToken = "";
    S.conn = "idle";
    S.lastError = "";
    S.announced = "";
    S.offset = 0;
  } else if (prev.chatId !== CFG.chatId) {
    S.announced = "";
  }
  if (prev.mode === "cloud" && CFG.mode !== "cloud" && rt.runActive) sendToTab({ cmd: "stop" });
  save();
  stopLoops(); // restart with the new settings
  ensureLoops();
});