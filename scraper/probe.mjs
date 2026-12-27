// Zaman–mekân deneyi (27 Ara 2026): tek bir seferin güzergâhındaki istasyonları 10 dakikada bir sorgulayıp TCDD'nin
// "Trenim Nerede" sayfasında o anda ne yazdığını (tarife saati, beklenen saat, GİTTİ, listede yok) kaydeder.
// Canlı toplayıcıdan (scrape.mjs) ayrı bir makinede, ayrı bir iş olarak çalışır; onun sorgularına ve önbelleğine dokunmaz.
// TCDD'yi yormamak için her istasyon yalnızca trenin o istasyondan tarifeye göre geçiş saatinin PROBE_WIN dk öncesi ile
// sonrası arasında sorgulanır. Bir istasyon sorgusu o istasyondaki bütün trenleri getirdiği için ters yöndeki ve aynı
// istasyonlardan geçen trenler de kayda girer. Sonuçlar POST /api/probe ile siteye gönderilir.
//
// Ortam: SITE_URL, PUSH_SECRET, PROBE_EXP, PROBE_TRAIN, PROBE_SERVICE, PROBE_WIN (dk), PROBE_STEP (dk), PROBE_WATCH, LOOP_MIN
import { chromium } from "playwright-core";
import { existsSync } from "node:fs";
import { TRAINS } from "./logic.mjs";

const PAGE = process.env.TCDD_URL || "https://ebilet.tcddtasimacilik.gov.tr/trenim-nerede";
const SITE = (process.env.SITE_URL || "").replace(/\/$/, "");
const SECRET = process.env.PUSH_SECRET || "";
const EXP = process.env.PROBE_EXP || "dogu-92009-2026-12-28";
const TRAIN = process.env.PROBE_TRAIN || "92009";
const SERVICE = process.env.PROBE_SERVICE || "2026-12-28";
const WIN = +(process.env.PROBE_WIN || 180), STEP = +(process.env.PROBE_STEP || 10);
const WATCH = (process.env.PROBE_WATCH || "").split(",").map(s => s.trim()).filter(Boolean);
const LOOP_MIN = +(process.env.LOOP_MIN || 62);
const DRY = process.argv.includes("--dry");
const MIN_GAP_MS = 2500;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const T = TRAINS.find(t => t.no === TRAIN);
if (!T) { log("tren bulunamadı:", TRAIN); process.exit(1); }
const day0 = Date.parse(SERVICE + "T00:00:00+03:00");
// her istasyonun tarifedeki geçiş anı (son durakta varış)
const ST = T.st.map((s, i) => ({ i, name: s.tcdd, at: day0 + (T.DEP + (i === T.LAST ? s.arr : s.dep)) * 60000 }));
const first = ST[0].at - WIN * 60000, last = ST[T.LAST].at + WIN * 60000;
const now0 = Date.now();
if (now0 > last) { log("deney bitti"); process.exit(0); }
if (now0 < first - 15 * 60000) { log(`deney henüz başlamadı (${new Date(first).toISOString()})`); process.exit(0); }

const CHROME = process.env.CHROME_PATH || ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"].find(p => existsSync(p));
// TCDD bir makineyi engelleyebiliyor (sayfa açılır, istasyon listesi gelmez). Art arda 3 hata: aynı deneyi başka makine tipinde başlat.
const RUNNERS = ["ubuntu-latest", "windows-latest", "ubuntu-24.04-arm"], HOP = +(process.env.HOP || 0);
async function newMachine() {
  const token = process.env.GH_TOKEN, repo = process.env.GITHUB_REPOSITORY; if (!token || !repo || HOP >= 3) return false;
  const cur = process.env.RUNNER_LABEL || RUNNERS[0], next = RUNNERS[(Math.max(0, RUNNERS.indexOf(cur)) + 1) % RUNNERS.length];
  const left = Math.max(5, Math.round((deadline - Date.now()) / 60000));
  const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/probe.yml/dispatches`, { method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
    body: JSON.stringify({ ref: "main", inputs: { exp: EXP, train: TRAIN, service: SERVICE, loop: String(left), runner: next, hop: String(HOP + 1) } }) }).catch(e => ({ status: e.message }));
  log(`makine engelli görünüyor; yeni makine istendi (${next}): ${r.status}`); return r.status === 204;
}
const browser = await chromium.launch({ args: ["--no-sandbox"], ...(CHROME ? { executablePath: CHROME } : {}) });
let page = null, lastQueryAt = 0, pageReady = false, uses = 0;

async function open() {
  if (!page) {
    page = await browser.newPage({ locale: "tr-TR", timezoneId: "Europe/Istanbul" });
    page.setDefaultTimeout(25000);
    await page.route("**/*", r => ["image", "font", "media"].includes(r.request().resourceType()) ? r.abort() : r.continue());
  }
  // istasyon listesi sayfa açıldıktan sonra ayrı bir dosyadan gelir (train-where-station-pairs.json). Gelmeden yazılırsa
  // kutuda "Sonuç Bulunamadı" kalır. Liste gelene kadar en çok 3 kez, aralarda bekleyerek sayfayı aç.
  for (let k = 1; k <= 3; k++) {
    const pairs = page.waitForResponse(r => /station-pairs/i.test(r.url()), { timeout: 30000 }).catch(() => null);
    await page.goto(PAGE, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Sorgula" }).waitFor();
    const r = await pairs, st = r ? r.status() : "yok";
    await page.waitForLoadState("networkidle").catch(() => {}); await page.waitForTimeout(800);
    if (r && r.ok()) { pageReady = true; uses = 0; if (k > 1) log(`  istasyon listesi ${k}. denemede geldi`); return; }
    log(`  istasyon listesi gelmedi (${st}), ${k}. deneme`); await sleep(15000 * k);
  }
  throw new Error("istasyon listesi gelmedi");
}
const tableSig = () => page.evaluate(() => { const b = document.querySelector("table.b-table tbody"); return b ? b.textContent.replace(/\s+/g, " ").slice(0, 4000) : ""; }).catch(() => "");
// istasyonu seç, "Tüm Seferler", sorgula; tüm satırları oku. Sayfa yeniden yüklenmez (60 sorguda bir tazelenir).
async function query(name) {
  const wait = MIN_GAP_MS - (Date.now() - lastQueryAt); if (wait > 0) await sleep(wait);
  lastQueryAt = Date.now();
  if (!pageReady || uses >= 60) await open();
  else await page.getByRole("button", { name: "Sorgula" }).waitFor();
  uses++;
  const before = await tableSig();
  const term = name.replace(/^İZMİR \(BASMANE\)$/, "BASMANE").replace(/ YHT$/, "").replace(/ GAR$/, "");
  const box = page.locator("input.dropdown-toggle").first();
  await box.click().catch(e => { throw new Error("istasyon kutusu: " + e.message.split("\n")[0]); }); await box.press("Control+A"); await box.pressSequentially(term, { delay: 40 });
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const option = page.locator(".dropdown-menu.show button.dropdown-item.station").filter({ hasText: new RegExp(`(^|\\s)${esc}\\s*$`) }).first();
  // liste geç geldiyse bir kez daha yaz
  if (!(await option.waitFor({ timeout: 8000 }).then(() => true).catch(() => false))) {
    await page.waitForTimeout(2000); await box.click(); await box.press("Control+A"); await box.press("Backspace"); await box.pressSequentially(term, { delay: 60 }); }
  await option.waitFor().catch(async e => {
    const dbg = await page.evaluate(() => ({ v: document.querySelector("input.dropdown-toggle")?.value, menus: [...document.querySelectorAll(".dropdown-menu")].map(m => m.className + ":" + m.textContent.replace(/\s+/g, " ").trim().slice(0, 120)).slice(0, 4), url: location.href, title: document.title, body: document.body.innerText.replace(/\s+/g, " ").slice(0, 200) })).catch(x => ({ err: x.message }));
    log("  ayrıntı", JSON.stringify(dbg));
    throw new Error("istasyon seçeneği: " + e.message.split("\n")[0]); });
  await option.click();
  // "Tüm Seferler" varsayılan seçili; düğme bulunamazsa olduğu gibi devam
  await page.getByText("Tüm Seferler", { exact: true }).first().click({ timeout: 3000 }).catch(() => {});
  await page.getByRole("button", { name: "Sorgula" }).click().catch(e => { throw new Error("sorgula: " + e.message.split("\n")[0]); });
  await page.locator("table.b-table").first().waitFor();
  await page.waitForFunction(b => { const t = document.querySelector("table.b-table tbody"); return t && t.textContent.replace(/\s+/g, " ").slice(0, 4000) !== b; }, before, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(300);
  const total = await page.evaluate(() => { const m = document.body.innerText.match(/Toplam Tren Say\u0131s\u0131:\s*(\d+)/); return m ? +m[1] : null; }).catch(() => null);
  const nRows = () => page.evaluate(() => document.querySelectorAll("table.b-table tbody tr").length).catch(() => 0);
  if (total == null || (await nRows()) < total) {
    const btn = page.locator("div.bootstrap-select button.dropdown-toggle:visible").first();
    if (await btn.count()) { try { await btn.click({ timeout: 3000 }); await page.getByRole("option", { name: "50", exact: true }).first().click({ timeout: 3000 }); await page.waitForTimeout(400); } catch { await page.keyboard.press("Escape").catch(() => {}); } }
  }
  // satır: [tren no, kalkış/varış saati, beklenen tarih ve saat, güzergâh]
  const rows = await page.evaluate(() => [...document.querySelectorAll("table.b-table tbody tr")].map(tr => [...tr.cells].map(x => x.textContent.replace(/\s+/g, " ").trim()))
    .filter(c => c.length >= 5 && /^\d+$/.test(c[0])).map(c => [c[0], c[3], c[4], c[2]]));
  return { rows, total };
}

async function send(slot, results) {
  if (DRY || !SITE || !SECRET) { log("gönderilmedi (DRY/ayar yok)", results.length); return; }
  try {
    const r = await fetch(SITE + "/api/probe", { method: "POST", headers: { "content-type": "application/json", "x-push-secret": SECRET },
      body: JSON.stringify({ exp: EXP, train: TRAIN, service: SERVICE, slot, watch: WATCH, results }) });
    log("gönderildi", results.length, r.status);
  } catch (e) { log("gönderilemedi:", e.message); }
}

const deadline = now0 + LOOP_MIN * 60000; let consec = 0;
log(`deney ${EXP}: ${TRAIN} ${SERVICE}, pencere ±${WIN} dk, ${STEP} dk aralık, ${ST.length} istasyon`);
while (Date.now() < deadline && Date.now() <= last) {
  const slot = Math.floor(Date.now() / (STEP * 60000)) * STEP * 60000;
  const due = ST.filter(s => Math.abs(slot - s.at) <= WIN * 60000);
  log(`tur ${new Date(slot + 3 * 3600e3).toISOString().slice(11, 16)}: ${due.length} istasyon`);
  const results = [];
  for (const s of due) {
    const t0 = Date.now();
    try { const { rows, total } = await query(s.name); results.push({ i: s.i, st: s.name, ts: t0, ms: Date.now() - t0, ok: 1, total, rows }); consec = 0; }
    catch (e) { pageReady = false; consec++; results.push({ i: s.i, st: s.name, ts: t0, ms: Date.now() - t0, ok: 0, err: e.message.split("\n")[0].slice(0, 200) }); log("  hata", s.name, e.message.split("\n")[0]);
      if (consec >= 3) break; }
  }
  if (consec >= 3) { await send(slot, results); if (await newMachine()) { await browser.close(); process.exit(0); } consec = 0; }
  await send(slot, results);
  const next = slot + STEP * 60000;
  if (next >= deadline) break;
  await sleep(Math.max(1000, next - Date.now() + 5000));
}
await browser.close();
log("bitti");
