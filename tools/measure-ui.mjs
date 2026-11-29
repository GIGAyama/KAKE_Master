/**
 * 実ブラウザで「見え方」を測る。
 *
 * 読むだけでは分からないことが多すぎるので、実際に Chromium で開いて
 * コントラスト比・タップ領域・横スクロール・JS エラー・CSP 違反を数える。
 *
 *   node tools/measure-ui.mjs [--base http://127.0.0.1:8000] [--json out.json]
 *
 * ⚠️ コントラスト・タップ領域・横へのはみ出しの測り方は、艦隊で共通の
 *    .claude/skills/giga-measure/scripts/inpage.mjs（scanPage）に任せる。
 *    ここに手書きの測定を戻さないこと。リポジトリごとに書くと、半透明の面や
 *    祖先の opacity・絵文字の扱いがそれぞれ違う形でずれ、同じ画面なのに
 *    道具によって合否が変わる。
 *    このファイルが持つのは、九九カード固有の「どの画面をどう開くか」と集計だけ。
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { scanPage } from '../.claude/skills/giga-measure/scripts/inpage.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
};
const BASE = arg('--base', 'http://127.0.0.1:8000');
const JSON_OUT = arg('--json', null);

// タップ領域の下限。quality.config.json に measure.tapMinPx があればそれを使い、
// 無ければこれまでどおり 44px（giga-measure の測り方と同じ値を見るため）。
const TAP_MIN = (() => {
  try {
    const cfg = JSON.parse(readFileSync(new URL('../quality.config.json', import.meta.url), 'utf8'));
    const n = Number(cfg?.measure?.tapMinPx);
    return n > 0 ? n : 44;
  } catch {
    return 44;
  }
})();

// 測る画面。ホームから順に開いていく（アプリ内は URL が変わらないので DOM 操作で遷移する）
const SCREENS = [
  { id: 'home',    label: 'ホーム',        open: null },
  { id: 'setup',   label: 'せってい',      open: () => document.querySelector('.mode-card[data-mode="flash"]').click() },
  { id: 'flash',   label: 'カードれんしゅう', open: () => { document.querySelector('.mode-card[data-mode="flash"]').click(); document.querySelector('#btn-start').click(); } },
  { id: 'quiz',    label: 'クイズ',        open: () => { document.querySelector('.mode-card[data-mode="quiz"]').click(); document.querySelector('#btn-start').click(); } },
  { id: 'pair',    label: 'ふたりで',      open: () => { document.querySelector('.mode-card[data-mode="pair"]').click(); document.querySelector('#btn-start').click(); } },
  { id: 'records', label: 'きろく',        open: () => document.querySelector('.mode-card[data-mode="records"]').click() },
];

const VIEWPORTS = [
  { name: '320x568', width: 320, height: 568 },
  { name: '375x667', width: 375, height: 667 },
  { name: '1366x768', width: 1366, height: 768 },
];

// 環境に用意済みの Chromium を使う（CHROMIUM_PATH が無ければ Playwright の既定を使う）
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
const report = { base: BASE, screens: [], errors: [], csp: [] };

for (const vp of VIEWPORTS) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => report.errors.push(`[${vp.name}] ${e.message}`));
  page.on('console', (m) => {
    const t = m.text();
    if (m.type() === 'error') report.errors.push(`[${vp.name}] console: ${t}`);
    if (/Content Security Policy/i.test(t)) report.csp.push(`[${vp.name}] ${t}`);
  });

  for (const sc of SCREENS) {
    await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(400);
    if (sc.open) {
      await page.evaluate(sc.open);
      await page.waitForTimeout(500);
    }
    const scan = await page.evaluate(scanPage, { tapMinPx: TAP_MIN });
    // 画面が本当に出ているか（.screen.active）は、このアプリの作りに固有なのでここで見る
    const screenActive = await page.evaluate(() => !!document.querySelector('.screen.active'));
    report.screens.push({
      viewport: vp.name, screen: sc.id, label: sc.label,
      // ⚠️ 「0件」が「問題なし」なのか「そもそも何も測れていない」のかを区別するための数。
      //    scanPage が実際に比を出せた文字と、見えているタップ対象だけを数える。
      scanned: { texts: scan.checked.texts, buttons: scan.checked.taps, screenActive },
      contrast: scan.contrast.map((c) => ({
        sel: c.selector, text: c.text, color: c.color, bg: c.background,
        fs: c.fontSizePx, bold: c.bold, need: c.required, ratio: c.ratio,
      })),
      taps: scan.taps.map((t) => ({ sel: t.selector, text: t.label, w: Math.round(t.width), h: Math.round(t.height) })),
      hScroll: scan.overflow.scrollWidth > scan.overflow.clientWidth + 1,
      scrollW: scan.overflow.scrollWidth,
      clientW: scan.overflow.clientWidth,
      overflowBy: scan.overflow.offenders.map((o) => o.selector),
    });
  }
  await ctx.close();
}
await browser.close();

// ---- 集計 ----
const allContrast = new Map();
const allTaps = new Map();
let hScroll = [];
for (const s of report.screens) {
  for (const c of s.contrast) {
    const k = c.sel + '|' + c.text;
    if (!allContrast.has(k) || allContrast.get(k).ratio > c.ratio) allContrast.set(k, { ...c, where: `${s.label}/${s.viewport}` });
  }
  for (const t of s.taps) if (!allTaps.has(t.sel)) allTaps.set(t.sel, { ...t, where: `${s.label}/${s.viewport}` });
  if (s.hScroll) hScroll.push(`${s.label}/${s.viewport} (${s.scrollW}>${s.clientW}${s.overflowBy.length ? ': ' + s.overflowBy.join(', ') : ''})`);
}

const contrast = [...allContrast.values()].sort((a, b) => a.ratio - b.ratio);
const taps = [...allTaps.values()].sort((a, b) => Math.min(a.w, a.h) - Math.min(b.w, b.h));

// 何も測れていないのに「0件」と報告しないための歯止め。
// サーバーが落ちている・画面が出ていない状態で測ると、全部 0 件に見えてしまう。
const thin = report.screens.filter((s) => !s.scanned.screenActive || s.scanned.texts < 5);
if (thin.length) {
  console.error('⚠️ 測れていない画面がある（サーバーは動いているか／画面は出ているか）:');
  for (const t of thin) console.error(`   ${t.label}/${t.viewport} — 文字要素 ${t.scanned.texts} 個, 画面表示 ${t.scanned.screenActive}`);
  process.exit(2);
}
const totalTexts = report.screens.reduce((a, s) => a + s.scanned.texts, 0);
const totalBtns = report.screens.reduce((a, s) => a + s.scanned.buttons, 0);
console.log(`=== 走査した数 === 文字要素 ${totalTexts} 個 / ボタン ${totalBtns} 個（${report.screens.length} 画面ぶん）`);
console.log('=== コントラスト基準未満 ===', contrast.length, '件');
for (const c of contrast) console.log(`  ${String(c.ratio).padStart(5)}  (要 ${c.need})  ${c.sel}  「${c.text}」  ${c.color} on ${c.bg}  ${c.fs}px${c.bold ? '/太字' : ''}  @${c.where}`);
console.log(`=== タップ${TAP_MIN}px未満 ===`, taps.length, '件');
for (const t of taps) console.log(`  ${t.w}x${t.h}  ${t.sel}  「${t.text}」  @${t.where}`);
console.log('=== 横スクロール ===', hScroll.length ? hScroll.join(', ') : 'なし');
console.log('=== JS エラー ===', report.errors.length, '件');
for (const e of [...new Set(report.errors)]) console.log('  ' + e);
console.log('=== CSP 違反 ===', report.csp.length, '件');
for (const e of [...new Set(report.csp)]) console.log('  ' + e);

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ contrast, taps, hScroll, errors: [...new Set(report.errors)], csp: [...new Set(report.csp)] }, null, 2));
