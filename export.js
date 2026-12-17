// Shared by popup.js (extension page) and background.js (service worker).
// Needs xlsx.js to be loaded first (for XlsxWriter).

// Filled from Google Maps: these cannot be renamed or edited.
const DATA_COLUMNS = [
  { key: "name", title: "Name", width: 32 },
  { key: "category", title: "Category", width: 24 },
  { key: "rating", title: "Rating", width: 9, numeric: true },
  { key: "reviews", title: "Reviews", width: 10, numeric: true },
  { key: "address", title: "Address", width: 44 },
  { key: "phone", title: "Phone", width: 18 },
  { key: "latest_review", title: "Latest Review", width: 16 },
  { key: "latest_review_date", title: "Latest Review Date (approx.)", width: 26, date: true },
  { key: "google_maps_url", title: "Google Maps URL", width: 40 },
];
const WEBSITE_COLUMN = { key: "website", title: "Website", width: 36 };

// Your own columns: rename them or add more in the popup.
const DEFAULT_OWN_COLUMNS = [
  { key: "called", title: "Called", type: "yesno", def: "No" },
  { key: "follow_up", title: "Follow Up", type: "yesno", def: "No" },
  { key: "note", title: "Note", type: "text", def: "" },
];
const ownColumns = (cfg) => (cfg && cfg.columns) || DEFAULT_OWN_COLUMNS;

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

// Cleans up the business data and fills your own columns with their default values.
const forExport = (rows, own) =>
  rows.map((r) => ({
    ...r,
    name: String(r.name || "").replace(/\s*[·⋅]\s*Visited link\s*$/i, ""),
    // records saved by older versions: "Visited link" was read as the address, and the name as the category
    address: /^visited link$/i.test(String(r.address || "").trim()) ? "" : r.address,
    category: String(r.category || "").trim() === String(r.name || "").replace(/\s*[·⋅]\s*Visited link\s*$/i, "").trim() ? "" : r.category,
    google_maps_url: urlFor(r),
    ...Object.fromEntries(own.map((c) => [c.key, c.def || ""])),
  }));

function toCsv(rows, columns) {
  const esc = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
  const head = columns.map((c) => esc(c.title)).join(",");
  const body = rows.map((r) => columns.map((c) => esc(r[c.key])).join(","));
  return "\ufeff" + [head, ...body].join("\r\n"); // BOM so Excel reads UTF-8 correctly
}

// Builds the export file(s). format: "xlsx" | "csv". cfg: { split, columns } as saved in "gm_export".
// split = one file for businesses with a website and one for those without (an empty group gets no file).
function buildExportFiles(rows, format, cfg) {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const own = ownColumns(cfg);
  const all = sortByLatestReview(forExport(dedupeRows(rows.map((r) => ({ ...r }))), own));
  const groups = cfg && cfg.split
    ? [["-no-website", all.filter((r) => !r.website)], ["-with-website", all.filter((r) => r.website)]]
    : [["", all]];
  return groups
    .filter(([, list]) => list.length)
    .map(([suffix, list]) => {
      const columns = [
        ...DATA_COLUMNS,
        ...(list.some((r) => r.website) ? [WEBSITE_COLUMN] : []),
        ...own.map((c) => ({ key: c.key, title: c.title, width: c.key === "note" ? 40 : 16, list: c.type === "yesno" ? ["Yes", "No"] : null })),
      ];
      const blob = format === "csv"
        ? new Blob([toCsv(list, columns)], { type: "text/csv;charset=utf-8" })
        : XlsxWriter.build(list, columns);
      return { filename: `google-maps${suffix}-${stamp}.${format === "csv" ? "csv" : "xlsx"}`, blob, count: list.length };
    });
}
