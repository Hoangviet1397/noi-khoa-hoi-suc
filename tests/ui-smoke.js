// Kiểm thử giao diện bằng trình duyệt thật (tuỳ chọn, cần Playwright + Chromium):
//   node tests/ui-smoke.js
// Mở TỪNG công cụ trên màn hình điện thoại 375×667 (sáng và tối) và kiểm tra:
//  1) không có lỗi JavaScript khi mở / tự tính;
//  2) thanh điều hướng dưới KHÔNG che phần tử bấm được cuối cùng khi cuộn hết trang (Issue #1);
//  3) không tràn ngang (cuộn ngang cả trang);
//  4) nút bấm cao ≥ 32 px (dễ bấm khi trực);
//  5) đường tắt #/sepsis, #/tenecteplase mở đúng công cụ; đường dẫn lạ được đưa vào ô tìm.
// Không lưu dữ liệu nào ngoài localStorage của trình duyệt tạm.
const path = require("path");
let chromium;
try { ({ chromium } = require("playwright")); } catch (e) {
  // Trên CI (REQUIRE_PLAYWRIGHT=1) thiếu Playwright là LỖI, không được lặng lẽ bỏ qua.
  if (process.env.REQUIRE_PLAYWRIGHT) { console.log("❌ Thiếu Playwright trên CI"); process.exit(1); }
  console.log("Bỏ qua: chưa cài Playwright (npm i -D playwright)."); process.exit(0);
}
const fs = require("fs");
const SHOTS = process.env.SCREENSHOT_DIR || ""; // CI: lưu ảnh chụp màn hình để xem lại trong Actions artifacts
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const url = "file://" + path.join(__dirname, "..", "index.html");
(async () => {
  const b = await chromium.launch();
  let fail = 0, pass = 0;
  const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  ✗ " + m); } };
  for (const scheme of ["light", "dark"]) {
    const ctx = await b.newContext({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true, colorScheme: scheme });
    await ctx.addInitScript(() => { localStorage.setItem("nkhs_hcp", "1"); localStorage.setItem("nkhs_spec", '"hoisuc"'); });
    const p = await ctx.newPage(); const errs = [];
    p.on("pageerror", e => errs.push(e.message));
    await p.goto(url); await p.waitForTimeout(600);
    const ids = await p.evaluate(() => TOOLS.map(t => t.id));
    for (const id of ids) {
      await p.evaluate(h => { location.hash = h; }, "#/" + id); await p.waitForTimeout(40);
      await p.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)); await p.waitForTimeout(60);
      const r = await p.evaluate(() => {
        const nav = document.querySelector("nav.bottomnav");
        const navTop = nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().top : innerHeight;
        const panel = [...document.querySelectorAll(".panel")].find(x => x.offsetParent !== null);
        if (!panel) return { none: true };
        const els = [...panel.querySelectorAll("button,a,input,select")].filter(e => e.offsetParent !== null && e.getBoundingClientRect().height > 0);
        const last = els[els.length - 1];
        const small = els.filter(e => e.tagName === "BUTTON" && e.getBoundingClientRect().height < 32).length;
        return { id: panel.id, covered: last ? last.getBoundingClientRect().bottom > navTop + 1 : false, overflow: document.documentElement.scrollWidth > innerWidth + 1, small };
      });
      ok(!r.none && r.id === "panel-" + id, `[${scheme}] #/${id}: không mở được bảng điều khiển`);
      ok(!r.covered, `[${scheme}] #/${id}: thanh điều hướng dưới che phần tử cuối`);
      ok(!r.overflow, `[${scheme}] #/${id}: tràn ngang`);
      ok(!r.small, `[${scheme}] #/${id}: ${r.small} nút thấp hơn 32 px`);
    }
    ok(errs.length === 0, `[${scheme}] lỗi JavaScript: ` + errs.slice(0, 3).join(" | "));
    if (scheme === "light") {
      for (const [h, want] of [["#/sepsis", "panel-px_sepsis"], ["#/tenecteplase", "panel-tnk"], ["#/tin-tuc", "panel-feed"]]) {
        await p.evaluate(x => { location.hash = x; }, h); await p.waitForTimeout(150);
        const got = await p.evaluate(() => { const v = [...document.querySelectorAll(".panel")].find(x => x.offsetParent !== null); return v ? v.id : ""; });
        ok(got === want, `${h} phải mở ${want}, nhận ${got}`);
      }
      await p.evaluate(() => { location.hash = "#/khong-co-trang"; }); await p.waitForTimeout(150);
      ok((await p.inputValue("#searchInput")) === "khong co trang", "Đường dẫn lạ phải được đưa vào ô tìm");
    }
    // v2.11.0 — tìm kiếm: kết quả lên ngay dưới ô tìm, gợi ý khi gõ sai, nút 🔍 ở mọi trang
    await p.evaluate(() => { location.hash = "#/"; }); await p.waitForTimeout(150);
    for (const [q, want] of [["sofa", "sofa"], ["soc nhiem trung", "px_sepsis"], ["sepssi", "ck_sepsis"], ["vancomycn", null], ["tenectplase", "tnk"]]) {
      await p.fill("#searchInput", q); await p.waitForTimeout(120);
      const r = await p.evaluate(() => {
        const vis = e => e && e.offsetParent !== null;
        const first = document.querySelector("#toolGrid [data-open]"), dh = document.querySelector("#drugHits");
        const top = Math.min((first && vis(first)) ? first.getBoundingClientRect().top : 9999, vis(dh) ? dh.getBoundingClientRect().top : 9999);
        const ids = [...document.querySelectorAll("#toolGrid [data-open]")].map(x => x.dataset.open);
        return { top, ids, tip: vis(document.getElementById("tipCard")), did: vis(document.getElementById("didYou")), drug: vis(dh), h: innerHeight };
      });
      ok(r.top < r.h * 0.75, `[${scheme}] tìm "${q}": kết quả đầu tiên phải nằm trong màn hình đầu (top=${Math.round(r.top)})`);
      ok(!r.tip, `[${scheme}] tìm "${q}": khung hướng dẫn phải ẩn khi đang tìm`);
      if (want) ok(r.ids.includes(want), `[${scheme}] tìm "${q}" phải ra ${want}, nhận ${r.ids.slice(0, 5)}`);
      else ok(r.ids.length || r.drug, `[${scheme}] tìm "${q}" phải có kết quả (thuốc hoặc công cụ)`);
      if (/sepssi|tenectplase|vancomycn/.test(q)) ok(r.did, `[${scheme}] gõ sai "${q}" phải hiện gợi ý`);
      if (SHOTS) await p.screenshot({ path: `${SHOTS}/tim-${scheme}-${q.replace(/\W+/g, "_")}.png` });
    }
    await p.fill("#searchInput", ""); await p.waitForTimeout(80);
    await p.evaluate(() => { location.hash = "#/sofa"; }); await p.waitForTimeout(150);
    await p.click("#findBtn"); await p.waitForTimeout(150);
    ok(await p.evaluate(() => document.activeElement && document.activeElement.id === "searchInput" && !document.querySelector("#panel-sofa:not([hidden])")?.offsetParent), `[${scheme}] nút 🔍 trên thanh đầu phải đưa về ô tìm từ mọi trang`);
    if (SHOTS) {
      for (const h of ["#/", "#/sofa", "#/tnk", "#/px_sepsis", "#/drugbook"]) { await p.evaluate(x => { location.hash = x; }, h); await p.waitForTimeout(200); await p.screenshot({ path: `${SHOTS}/${scheme}-${h.replace(/\W+/g, "_").replace(/^_+|_+$/g, "") || "trang-chu"}.png` }); }
    }
    console.log(`Giao diện [${scheme}]: ${ids.length} công cụ`);
    await ctx.close();
  }
  await b.close();
  console.log(fail ? `\n❌ ${fail} lỗi giao diện, ${pass} đạt` : `\n✅ Tất cả ${pass} kiểm tra giao diện đều đạt`);
  process.exit(fail ? 1 : 0);
})();
