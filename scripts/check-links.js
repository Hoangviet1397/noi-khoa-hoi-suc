#!/usr/bin/env node
// Kiểm tra link nguồn trong index.html có còn mở ra ĐÚNG nội dung không (không chỉ "mở được").
//   node scripts/check-links.js            → in báo cáo, ghi link-report.md, exit 1 nếu có link hỏng thật
//   LINKS_ONLY=doi,pubmed,dailymed,web     → chỉ kiểm một số loại
// Quy tắc:
//  - DOI: hỏi thẳng hệ thống DOI (doi.org/api/handles) — nhà xuất bản hay chặn máy (403) nên không GET trang báo.
//  - PubMed /PMID/: hỏi NCBI E-utilities xem PMID có tồn tại.
//  - DailyMed (Sổ tay thuốc): truy vấn đã map phải ra ≥ 1 kết quả hoặc chuyển thẳng tới 1 nhãn — không được ra trang rỗng.
//  - Link web khác: GET; 404/410/lỗi DNS = hỏng; 401/403/429 = "trang chặn máy" (cảnh báo, người mở bằng trình duyệt vẫn xem được).
// Chạy trên GitHub Actions theo lịch hằng tuần (.github/workflows/links.yml). Không gửi dữ liệu bệnh nhân nào — chỉ URL có sẵn trong app.
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
const ONLY = (process.env.LINKS_ONLY || "doi,pubmed,dailymed,web").split(",");
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36 noi-khoa-hoi-suc-linkcheck";
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- Thu thập URL ----
function grabSources() {
  const c = {}; vm.createContext(c);
  const i = html.indexOf("var SOURCES={"), j = html.indexOf("};", i);
  vm.runInContext('var DOI="https://doi.org/";' + html.slice(i, j + 2), c);
  (html.slice(j).match(/SOURCES\.[a-z_0-9]+=\[[^\n]*?\];/g) || []).forEach(e => { try { vm.runInContext(e, c); } catch (x) {} });
  const S = vm.runInContext("SOURCES", c), out = [];
  Object.keys(S).forEach(id => S[id].forEach(x => out.push({ where: "nguồn " + id, url: x[1] })));
  return out;
}
function grabFeed() {
  const out = [], re = /"?url"?:"(https?:\/\/[^"]+)"/g; let m;
  const a = html.indexOf("var FEED=["), b = html.indexOf("\n];", a);
  const seg = a > 0 ? html.slice(a, b) : "";
  while ((m = re.exec(seg))) out.push({ where: "bản tin", url: m[1] });
  return out;
}
function grabDrugQueries() {
  const c = {}; vm.createContext(c);
  const a = html.indexOf("var DRUGDB=["), b = html.indexOf("DRUGDB.forEach(function(d){d.h=");
  vm.runInContext(html.slice(a, b), c);
  const qa = html.indexOf("var DM_Q="), qb = html.indexOf("\n", html.indexOf("function drugSrcLine"));
  vm.runInContext(html.slice(qa, qb), c);
  const D = vm.runInContext("DRUGDB", c), Q = vm.runInContext("DM_Q", c), out = [];
  D.forEach(d => { const q = Object.prototype.hasOwnProperty.call(Q, d.g) ? Q[d.g] : d.g; if (q) out.push({ where: "thuốc " + d.g, q }); });
  return out;
}

// ---- Kiểm từng loại ----
async function get(url, opt = {}) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { redirect: "follow", headers: { "User-Agent": UA, Accept: "text/html,application/json" }, signal: AbortSignal.timeout(45000), ...opt });
      return r;
    } catch (e) { if (i === 2) throw e; await sleep(1500 * (i + 1)); }
  }
}
async function checkDOI(doi) {
  const r = await get("https://doi.org/api/handles/" + encodeURIComponent(doi).replace(/%2F/g, "/"));
  if (r.status === 404) return { bad: "DOI không tồn tại" };
  const j = await r.json().catch(() => ({}));
  return j.responseCode === 1 ? { ok: true } : { bad: "DOI không phân giải (responseCode " + j.responseCode + ")" };
}
async function checkPMIDs(pmids) {
  const res = {};
  for (let i = 0; i < pmids.length; i += 150) {
    const ids = pmids.slice(i, i + 150);
    const r = await get("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=" + ids.join(","));
    const j = await r.json(); await sleep(400);
    ids.forEach(id => { const x = j.result && j.result[id]; res[id] = x && !x.error ? { ok: true, title: x.title } : { bad: "PMID không tồn tại" }; });
  }
  return res;
}
async function checkDailyMed(q) {
  const r = await get("https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=" + encodeURIComponent(q) + "&searchdb=all");
  const t = await r.text();
  const m = t.match(/([\d,]+) results?\)/);
  if (m) return +m[1].replace(/,/g, "") > 0 ? { ok: true } : { bad: "DailyMed 0 kết quả" };
  return /drugInfo\.cfm|setid=/i.test(r.url) || /<title>DailyMed - [^<]+<\/title>/.test(t) ? { ok: true } : { bad: "DailyMed không ra nhãn" };
}
async function checkWeb(url) {
  try {
    const r = await get(url);
    if ([404, 410].includes(r.status)) return { bad: "HTTP " + r.status };
    if ([401, 403, 429, 503].includes(r.status)) return { warn: "trang chặn máy (HTTP " + r.status + ") — mở bằng trình duyệt" };
    if (r.status >= 400) return { warn: "HTTP " + r.status };
    return { ok: true };
  } catch (e) { return { bad: "không kết nối được: " + (e.cause && e.cause.code || e.message) }; }
}
async function pool(items, n, fn) { const out = new Array(items.length); let k = 0; await Promise.all(Array.from({ length: n }, async () => { while (k < items.length) { const i = k++; try { out[i] = await fn(items[i]); } catch (e) { out[i] = { warn: "lỗi kiểm: " + e.message }; } } })); return out; }

(async () => {
  const links = grabSources().concat(grabFeed());
  const uniq = new Map(); links.forEach(l => { if (!uniq.has(l.url)) uniq.set(l.url, []); uniq.get(l.url).push(l.where); });
  const rows = [];
  const doi = [], pm = [], web = [];
  for (const [url, where] of uniq) {
    let m;
    if ((m = url.match(/^https?:\/\/(?:dx\.)?doi\.org\/(.+)$/))) doi.push({ url, where, doi: decodeURIComponent(m[1]) });
    else if ((m = url.match(/^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)\/?$/))) pm.push({ url, where, id: m[1] });
    else web.push({ url, where });
  }
  if (ONLY.includes("doi")) (await pool(doi, 6, x => checkDOI(x.doi))).forEach((r, i) => rows.push({ ...doi[i], ...r, kind: "DOI" }));
  if (ONLY.includes("pubmed") && pm.length) { const R = await checkPMIDs(pm.map(x => x.id)); pm.forEach(x => rows.push({ ...x, ...R[x.id], kind: "PubMed" })); }
  if (ONLY.includes("web")) (await pool(web, 6, x => checkWeb(x.url))).forEach((r, i) => rows.push({ ...web[i], ...r, kind: "Web" }));
  if (ONLY.includes("dailymed")) { const dq = grabDrugQueries(); (await pool(dq, 4, x => checkDailyMed(x.q))).forEach((r, i) => rows.push({ url: "DailyMed: " + dq[i].q, where: [dq[i].where], ...r, kind: "DailyMed" })); }

  const bad = rows.filter(r => r.bad), warn = rows.filter(r => r.warn);
  const lines = ["# Báo cáo kiểm tra link nguồn", "", `Ngày: ${new Date().toISOString().slice(0, 10)} · Đã kiểm ${rows.length} link (DOI ${rows.filter(r => r.kind === "DOI").length}, PubMed ${rows.filter(r => r.kind === "PubMed").length}, DailyMed ${rows.filter(r => r.kind === "DailyMed").length}, web ${rows.filter(r => r.kind === "Web").length})`, "",
    `## ❌ Hỏng (${bad.length})`, ...(bad.length ? bad.map(r => `- [${r.kind}] ${r.url} — ${r.bad} (${r.where.join(", ")})`) : ["- Không có"]), "",
    `## ⚠️ Cần mở tay (${warn.length})`, ...(warn.length ? warn.map(r => `- [${r.kind}] ${r.url} — ${r.warn} (${r.where.join(", ")})`) : ["- Không có"]), ""];
  fs.writeFileSync(path.join(__dirname, "..", "link-report.md"), lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  console.log(lines.join("\n"));
  process.exit(bad.length ? 1 : 0);
})();
