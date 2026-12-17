// Shared by popup.js (extension page) and background.js (service worker).
// Needs xlsx.js to be loaded first (for XlsxWriter).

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

function toCsv(rows) {
  const esc = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
  const head = COLUMNS.map((c) => esc(c.title)).join(",");
  const body = rows.map((r) => COLUMNS.map((c) => esc(r[c.key])).join(","));
  return "\ufeff" + [head, ...body].join("\r\n"); // BOM so Excel reads UTF-8 correctly
}

// Builds the export file for a list of saved leads. format: "xlsx" | "csv".
function buildExportFile(rows, format) {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const out = sortByLatestReview(forExport(dedupeRows(rows.map((r) => ({ ...r })))));
  if (format === "csv") {
    return {
      filename: `google-maps-${stamp}.csv`,
      blob: new Blob([toCsv(out)], { type: "text/csv;charset=utf-8" }),
      count: out.length,
    };
  }
  return { filename: `google-maps-${stamp}.xlsx`, blob: XlsxWriter.build(out, COLUMNS), count: out.length };
}