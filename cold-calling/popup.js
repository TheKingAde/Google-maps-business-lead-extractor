const $ = (id) => document.getElementById(id);

// Only these columns are exported.
const COLUMNS = [
  { key: "name", title: "Name", width: 32 },
  { key: "category", title: "Category", width: 24 },
  { key: "rating", title: "Rating", width: 9, numeric: true },
  { key: "reviews", title: "Reviews", width: 10, numeric: true },
  { key: "address", title: "Address", width: 44 },
  { key: "phone", title: "Phone", width: 18 },
  { key: "latest_review", title: "Latest Review", width: 16 },
  { key: "latest_review_date", title: "Latest Review Date (approx.)", width: 26, date: true },
  { key: "google_maps_url", title: "Google Maps URL", width: 40 },
  { key: "called", title: "Called", width: 10, list: ["Yes", "No"] }, // dropdown in Excel; plain "No" in CSV
  { key: "follow_up", title: "Follow Up", width: 11, list: ["Yes", "No"] }, // same: dropdown in Excel, plain "No" in CSV
  { key: "note", title: "Note", width: 40 }, // left empty for your own notes
];

// Link for a record: the stored one, else rebuilt from the saved place id (records saved by v1.1 / v1.2).
function urlFor(r) {
  if (r.google_maps_url) return r.google_maps_url;
  const k = r._key || "";
  const m = k.match(/^id:0x[0-9a-f]+:(0x[0-9a-f]+)$/i);
  if (m) return "https://www.google.com/maps?cid=" + BigInt(m[1]).toString();
  return k.startsWith("url:") ? k.slice(4) : "";
}

// ---- export safety net: duplicates removed, newest latest-review first ----
const normText = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function dedupeRows(rows) {
  const owner = new Map();
  const out = [];
  for (const r of rows) {
    const digits = String(r.phone || "").replace(/\D/g, "");
    const keys = [
      r._key,
      urlFor(r) && "u:" + urlFor(r),
      digits.length >= 7 && "ph:" + digits.slice(-9),
      r.name && r.address && "na:" + normText(r.name) + "|" + normText(r.address),
    ].filter(Boolean);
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

// Most recent latest-review date first; places without a review date go last.
function sortByLatestReview(rows) {
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const da = a.r.latest_review_date || "";
      const db = b.r.latest_review_date || "";
      if (da !== db) return da < db ? 1 : -1; // "" sorts last
      return a.i - b.i;
    })
    .map((x) => x.r);
}

// Adds the export-only columns. "Called" and "Follow Up" always start as "No"; "Note" starts empty.
const forExport = (rows) =>
  rows.map((r) => ({
    ...r,
    name: String(r.name || "").replace(/\s*[·⋅]\s*Visited link\s*$/i, ""),
    // records saved by older versions: "Visited link" was read as the address, and the name as the category
    address: /^visited link$/i.test(String(r.address || "").trim()) ? "" : r.address,
    category: String(r.category || "").trim() === String(r.name || "").replace(/\s*[·⋅]\s*Visited link\s*$/i, "").trim() ? "" : r.category,
    google_maps_url: urlFor(r),
    called: "No",
    follow_up: "No",
    note: "",
  }));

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

function render(results, status) {
  const n = (results || []).length;
  $("count").textContent = `${n} business${n === 1 ? "" : "es"} collected`;
  $("export").disabled = n === 0;
  $("clear").disabled = n === 0 || !!(status && status.running);

  const running = !!(status && status.running);
  $("start").disabled = running;
  $("stop").disabled = !running;

  if (status && status.text) showStatus(status.text, status.error);
}

async function loadState() {
  const data = await chrome.storage.local.get(["gm_results", "gm_status", "gm_options"]);
  const o = data.gm_options || {};
  if (o.max) $("max").value = o.max;
  if (o.delay) $("delay").value = o.delay;
  if (o.format) $("format").value = o.format;
  $("details").checked = !!o.details;
  $("reviews").checked = !!o.reviews;
  syncChecks();
  render(data.gm_results, data.gm_status);
}

// ------------------------------------------------------------------- export
function toCsv(rows) {
  const esc = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
  const head = COLUMNS.map((c) => esc(c.title)).join(",");
  const body = rows.map((r) => COLUMNS.map((c) => esc(r[c.key])).join(","));
  return "\ufeff" + [head, ...body].join("\r\n"); // BOM so Excel reads UTF-8 correctly
}

function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// ------------------------------------------------------------------ buttons
function currentOptions() {
  return {
    max: Number($("max").value) || 40,
    delay: Number($("delay").value) || 1500,
    details: $("details").checked || $("reviews").checked,
    reviews: $("reviews").checked,
    format: $("format").value,
  };
}

// reading review dates needs every place opened, so that box is switched on and locked
function syncChecks() {
  if ($("reviews").checked) $("details").checked = true;
  $("details").disabled = $("reviews").checked;
}
$("reviews").addEventListener("change", () => {
  syncChecks();
  chrome.storage.local.set({ gm_options: currentOptions() });
});

$("format").addEventListener("change", () => chrome.storage.local.set({ gm_options: currentOptions() }));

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
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const out = sortByLatestReview(forExport(dedupeRows(rows.map((r) => ({ ...r })))));
  if ($("format").value === "xlsx") {
    downloadBlob(`google-maps-${stamp}.xlsx`, XlsxWriter.build(out, COLUMNS));
  } else {
    downloadBlob(`google-maps-${stamp}.csv`, new Blob([toCsv(out)], { type: "text/csv;charset=utf-8" }));
  }
});

$("clear").addEventListener("click", async () => {
  if (!confirm("Remove all collected businesses? New runs will then start from an empty list (places previously skipped for having a website are re-checked too).")) return;
  await chrome.storage.local.set({ gm_results: [], gm_rejected: [], gm_status: { running: false, text: "Cleared.", ts: Date.now() } });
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

// live updates while the content script works
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  if (changes.gm_results || changes.gm_status) {
    const data = await chrome.storage.local.get(["gm_results", "gm_status"]);
    render(data.gm_results, data.gm_status);
  }
});

loadState();
