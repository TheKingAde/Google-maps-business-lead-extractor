const $ = (id) => document.getElementById(id);

// COLUMNS, dedupeRows, forExport, buildExportFile... live in export.js (shared with the cloud-mode service worker).

// ------------------------------------------------------------------ helpers
async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function send(msg) {
  const tab = await activeTab();
  const url = (tab && tab.url) || "";
  if (!/^https:\/\/(www\.google\.[a-z.]+\/maps|maps\.google\.[a-z.]+)/i.test(url)) {
    throw new Error("Open Google Maps in this tab first.");
  }
  try {
    return await chrome.tabs.sendMessage(tab.id, msg);
  } catch (e) {
    throw new Error("Refresh the Google Maps tab (F5) once, then try again.");
  }
}

function showStatus(text, isError) {
  $("status").textContent = text;
  $("status").classList.toggle("error", !!isError);
}

let industryList = [];
function renderIndustries(list) {
  industryList = Array.isArray(list) ? list : [];
  const el = $("industries");
  el.hidden = industryList.length === 0;
  el.replaceChildren();
  if (industryList.length) {
    const b = document.createElement("b");
    b.textContent = `Industries scraped (${industryList.length}): `;
    el.append(b, industryList.join(", "));
  }
}

function render(results, status) {
  const n = (results || []).length;
  $("count").textContent = `${n} business${n === 1 ? "" : "es"} collected`;
  $("export").disabled = n === 0;
  $("clear").disabled = (n === 0 && industryList.length === 0) || !!(status && status.running);

  const running = !!(status && status.running);
  $("start").disabled = running;
  $("stop").disabled = !running;

  if (status && status.text) showStatus(status.text, status.error);
}

// ------------------------------------------------------------------ mode (local / cloud)
function applyMode(mode) {
  const cloud = mode === "cloud";
  document.body.classList.toggle("mode-cloud", cloud);
  document.body.classList.toggle("mode-local", !cloud);
  $("mode").value = cloud ? "cloud" : "local";
}

function renderCloud(state, cfg) {
  const el = $("cloudStatus");
  $("disconnectCloud").disabled = !(cfg && cfg.token);
  if (!cfg || !cfg.token) {
    el.textContent = "Paste your bot token and press Save & connect.";
    return;
  }
  if (cfg.mode !== "cloud") {
    el.textContent = "Cloud mode is off.";
    return;
  }
  if (!state) {
    el.textContent = "Connecting...";
    return;
  }
  const conn = { online: "Online", error: "Error", offline: "Offline (retrying)", idle: "Connecting..." }[state.conn] || "Connecting...";
  const lines = [`Telegram: ${conn}${state.bot ? " (@" + state.bot + ")" : ""}`];
  if (state.lastError) lines.push("Last error: " + state.lastError);
  if (!cfg.chatId) lines.push("No Chat ID yet: send /start to your bot. It replies with your ID. Paste it above and press Save.");
  const q = state.queue || [];
  lines.push(`Queue: ${q.length} search${q.length === 1 ? "" : "es"}${state.paused ? " (paused: " + (state.pauseReason || "paused") + ")" : ""}`);
  if (q[0]) lines.push(`Next/current: ${q[0].location ? q[0].query + " in " + q[0].location : q[0].query}`);
  if (state.statusText) lines.push(state.statusText);
  const s = state.settings || {};
  lines.push(`Location: ${s.location || "none"} | runs/search: ${s.repeat} | max/run: ${s.max}`);
  el.textContent = lines.join("\n");
}

async function loadState() {
  const data = await chrome.storage.local.get(["gm_results", "gm_status", "gm_options", "gm_cloud", "gm_cloud_state", "gm_industries"]);
  const o = data.gm_options || {};
  if (o.max) $("max").value = o.max;
  if (o.delay) $("delay").value = o.delay;
  if (o.format) $("format").value = o.format;
  $("includeWebsite").checked = !!o.includeWebsite;
  $("details").checked = !!o.details;
  $("reviews").checked = !!o.reviews;
  $("noBooking").checked = !!o.noBooking;
  syncChecks();
  renderIndustries(data.gm_industries);
  render(data.gm_results, data.gm_status);

  const cfg = data.gm_cloud || { mode: "local", token: "", chatId: "" };
  applyMode(cfg.mode);
  $("token").value = cfg.token || "";
  $("chatId").value = cfg.chatId || "";
  renderCloud(data.gm_cloud_state, cfg);
}

$("mode").addEventListener("change", async () => {
  const { gm_cloud } = await chrome.storage.local.get("gm_cloud");
  const cfg = Object.assign({ mode: "local", token: "", chatId: "" }, gm_cloud || {}, { mode: $("mode").value });
  applyMode(cfg.mode);
  await chrome.storage.local.set({ gm_cloud: cfg });
  renderCloud((await chrome.storage.local.get("gm_cloud_state")).gm_cloud_state, cfg);
});

function cloudMsg(text, isError) {
  $("cloudMsg").textContent = text;
  $("cloudMsg").classList.toggle("error", !!isError);
}

$("saveCloud").addEventListener("click", async () => {
  const token = $("token").value.trim();
  const chatId = $("chatId").value.trim();
  if (!/^\d{5,}:[\w-]{20,}$/.test(token)) {
    cloudMsg("That does not look like a bot token (like 123456789:AA...). Get it from @BotFather.", true);
    return;
  }
  if (chatId && !/^-?\d{3,}$/.test(chatId)) {
    cloudMsg("The Chat ID must be a number (it can start with a minus for groups).", true);
    return;
  }
  // "saved" makes the value change every time, so the background worker reconnects even when nothing else changed
  await chrome.storage.local.set({ gm_cloud: { mode: "cloud", token, chatId, saved: Date.now() } });
  cloudMsg(chatId ? "Saved. Connecting..." : "Saved. Now send /start to your bot to get your Chat ID.", false);
});

$("disconnectCloud").addEventListener("click", async () => {
  if (
    !confirm(
      "Disconnect from Telegram?\n\n- The bot token and chat ID are removed from this browser\n- The current search is stopped and the queue is cleared\n- Saved leads and your settings are kept"
    )
  )
    return;
  $("disconnectCloud").disabled = true;
  cloudMsg("Disconnecting...", false);
  try {
    // the background worker says goodbye in Telegram, stops the run, clears the queue and removes the token
    const r = await chrome.runtime.sendMessage({ cmd: "gm_disconnect" });
    if (!r || !r.ok) throw new Error((r && r.error) || "no answer");
  } catch (e) {
    await chrome.storage.local.set({ gm_cloud: { mode: "cloud", token: "", chatId: "", saved: Date.now() } }); // fallback
  }
  $("token").value = "";
  $("chatId").value = "";
  cloudMsg("Disconnected. Enter a token to connect again, or switch Mode to Local.", false);
});

// ------------------------------------------------------------------ options
function currentOptions() {
  return {
    max: Number($("max").value) || 40,
    delay: Number($("delay").value) || 1500,
    details: $("details").checked || $("reviews").checked || $("noBooking").checked,
    reviews: $("reviews").checked,
    noBooking: $("noBooking").checked,
    includeWebsite: $("includeWebsite").checked,
    format: $("format").value,
  };
}

// reading review dates needs every place opened, so that box is switched on and locked
function syncChecks() {
  const forced = $("reviews").checked || $("noBooking").checked;
  if (forced) $("details").checked = true;
  $("details").disabled = forced;
}
$("noBooking").addEventListener("change", () => {
  syncChecks();
  chrome.storage.local.set({ gm_options: currentOptions() });
});
$("reviews").addEventListener("change", () => {
  syncChecks();
  chrome.storage.local.set({ gm_options: currentOptions() });
});

$("includeWebsite").addEventListener("change", () => chrome.storage.local.set({ gm_options: currentOptions() }));

// ------------------------------------------------------------------ export settings and your own columns
let exportCfg = { split: false, columns: DEFAULT_OWN_COLUMNS.map((c) => ({ ...c })) };
const saveExportCfg = () => chrome.storage.local.set({ gm_export: exportCfg });

function field(tag, value, label, onChange) {
  const el = document.createElement(tag);
  if (tag === "select") {
    el.add(new Option("Text", "text"));
    el.add(new Option("Yes / No", "yesno"));
  }
  el.value = value;
  el.setAttribute("aria-label", label);
  el.addEventListener("change", () => onChange(el.value));
  return el;
}

function renderColumns() {
  $("columnList").replaceChildren(
    ...exportCfg.columns.map((c) => {
      const row = document.createElement("div");
      row.className = "col";
      const title = field("input", c.title, "Column name", (v) => {
        const name = v.trim();
        const taken = [...DATA_COLUMNS, WEBSITE_COLUMN, ...exportCfg.columns]
          .some((x) => x !== c && x.title.toLowerCase() === name.toLowerCase());
        $("columnMsg").textContent = !name ? "A column needs a name." : taken ? `"${name}" is already used.` : "";
        if (name && !taken) c.title = name;
        saveExportCfg();
        renderColumns();
      });
      const type = field("select", c.type, "Column type", (v) => {
        c.type = v;
        c.def = v === "yesno" ? "No" : "";
        saveExportCfg();
        renderColumns();
      });
      const def = field("input", c.def, "Starting value", (v) => {
        c.def = c.type === "yesno" ? (/^\s*y(es)?\s*$/i.test(v) ? "Yes" : "No") : v;
        def.value = c.def;
        saveExportCfg();
      });
      def.placeholder = "empty";
      const remove = document.createElement("button");
      remove.textContent = "\u00d7";
      remove.title = "Remove column";
      remove.addEventListener("click", () => {
        exportCfg.columns = exportCfg.columns.filter((x) => x !== c);
        saveExportCfg();
        renderColumns();
      });
      row.append(title, type, def, remove);
      return row;
    })
  );
}

$("addColumn").addEventListener("click", () => {
  let n = 1;
  while (exportCfg.columns.some((c) => c.title === "New column " + n)) n++;
  exportCfg.columns.push({ key: "c_" + Date.now(), title: "New column " + n, type: "text", def: "" });
  saveExportCfg();
  renderColumns();
});

$("split").addEventListener("change", () => {
  exportCfg.split = $("split").value === "split";
  saveExportCfg();
});

chrome.storage.local.get("gm_export").then(({ gm_export }) => {
  Object.assign(exportCfg, gm_export || {});
  $("split").value = exportCfg.split ? "split" : "combined";
  renderColumns();
});

$("format").addEventListener("change", () => chrome.storage.local.set({ gm_options: currentOptions() }));

// ------------------------------------------------------------------ buttons
$("start").addEventListener("click", async () => {
  const options = currentOptions();
  await chrome.storage.local.set({ gm_options: options });
  try {
    const res = await send({ cmd: "start", options });
    if (!res || !res.ok) throw new Error((res && res.error) || "Could not start.");
    showStatus("Started...", false);
    $("start").disabled = true;
    $("stop").disabled = false;
  } catch (e) {
    showStatus(e.message, true);
  }
});

$("stop").addEventListener("click", async () => {
  try {
    await send({ cmd: "stop" });
    showStatus("Stopping after the current step...", false);
  } catch (e) {
    showStatus(e.message, true);
  }
});

$("export").addEventListener("click", async () => {
  const { gm_results } = await chrome.storage.local.get("gm_results");
  const rows = gm_results || [];
  if (!rows.length) return;
  for (const f of buildExportFiles(rows, $("format").value, exportCfg)) {
  const url = URL.createObjectURL(f.blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = f.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
});

$("clear").addEventListener("click", async () => {
  if (!confirm("Remove all collected businesses and the list of industries scraped? New runs will then start from an empty list (places previously skipped for having a website are re-checked too).")) return;
  await chrome.storage.local.set({ gm_results: [], gm_rejected: [], gm_rejected_nophone: [], gm_rejected_booking: [], gm_industries: [], gm_status: { running: false, text: "Cleared.", ts: Date.now() } });
});

$("diagnose").addEventListener("click", async () => {
  try {
    const res = await send({ cmd: "diagnose" });
    $("debugOut").textContent = JSON.stringify(res, null, 2);
  } catch (e) {
    $("debugOut").textContent = e.message;
  }
});

async function copyHtml(cmd, label) {
  try {
    const res = await send({ cmd });
    if (!res || !res.ok || !res.html) {
      $("debugOut").textContent =
        cmd === "sampleCard"
          ? "No result card found. Make sure the list of results is visible on the left."
          : "No place panel found. Click one business in the list first so its details open, then try again.";
      return;
    }
    await navigator.clipboard.writeText(res.html);
    $("debugOut").textContent = `${label} copied to the clipboard (${res.html.length} characters). Paste it into the chat.`;
  } catch (e) {
    $("debugOut").textContent = e.message;
  }
}
$("testReviews").addEventListener("click", async () => {
  $("debugOut").textContent = "Testing... (this opens the Reviews tab and changes the sort order of this place)";
  try {
    const res = await send({ cmd: "testReviews" });
    const text =
      (res.log || []).join("\n") + (res.ok ? "\n\nResult: " + JSON.stringify(res.result) : "");
    $("debugOut").textContent = text;
    await navigator.clipboard.writeText(text);
    $("debugOut").textContent += "\n\n(Copied to the clipboard.)";
  } catch (e) {
    $("debugOut").textContent = e.message;
  }
});
$("copyCard").addEventListener("click", () => copyHtml("sampleCard", "Sample card HTML"));
$("copyPanel").addEventListener("click", () => copyHtml("samplePanel", "Place panel HTML"));

// live updates while the content script / background worker work
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  if (changes.gm_results || changes.gm_status || changes.gm_industries) {
    const data = await chrome.storage.local.get(["gm_results", "gm_status", "gm_industries"]);
    renderIndustries(data.gm_industries);
    render(data.gm_results, data.gm_status);
  }
  if (changes.gm_cloud || changes.gm_cloud_state) {
    const data = await chrome.storage.local.get(["gm_cloud", "gm_cloud_state"]);
    renderCloud(data.gm_cloud_state, data.gm_cloud);
  }
});

loadState();