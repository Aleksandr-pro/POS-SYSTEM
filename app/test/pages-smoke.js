/**
 * «Все разделы на живых данных» — главный тест стабильности.
 *
 * Проверяем: ни один раздел не показывает «Раздел не открылся» /
 * «Не удалось показать» — ни на реальных данных, ни на мусоре
 * (null-записи, строки вместо чисел, чужие id), ни под разными ролями.
 *
 * Запуск: node test/pages-smoke.js   (нужен собранный dist/index.html)
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { makeProductionDb, makeHostileDb } = require('./helpers/prod-fixtures');

const html = fs.readFileSync(path.join(__dirname, '..', 'dist', 'index.html'), 'utf8');

const PAGES = ['dashboard', 'cash', 'products', 'stock', 'points', 'time', 'analytics', 'manual', 'changes', 'help', 'check', 'settings'];
const POINT_TABS = ['points', 'users', 'stock'];

let pass = 0;
const fails = [];

function check(name, ok, extra) {
  if (ok) { pass++; return; }
  fails.push(name + (extra ? ' :: ' + extra : ''));
}

function emptyDb() {
  return { version: 1, users: [], points: [], categories: [], products: [], stock: [], supplies: [],
    sales: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS Контроль', importedRanges: [], theme: 'light' }, session: null };
}

function sessionDb(kind, role) {
  let db;
  if (kind === 'prod') db = makeProductionDb();
  else if (kind === 'hostile') db = makeHostileDb();
  else db = emptyDb();
  if (role === 'admin') db.session = { userId: 'u_a', at: Date.now() };
  else if (role === 'seller') db.session = { userId: 'u1', at: Date.now() };
  else if (role === 'seller-no-point') db.session = { userId: 'u7', at: Date.now() };  // u7 без точки
  else db.session = { userId: 'u9', at: Date.now() };                                   // dev
  return db;
}

async function boot(db) {
  const vc = new VirtualConsole();
  const consoleErrors = [];
  vc.on('error', function () {
    consoleErrors.push(Array.prototype.map.call(arguments, function (a) {
      return a && a.stack ? String(a.stack).split('\n')[0] : String(a);
    }).join(' '));
  });
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/dashboard',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = () => {};
    }
  });
  await new Promise((r) => setTimeout(r, 1600));
  return { w: dom.window, consoleErrors };
}

function pageText(w) {
  const root = w.document.getElementById('pageRoot');
  return root ? (root.textContent || '').replace(/\s+/g, ' ') : '';
}

function brokenReason(text) {
  if (text.indexOf('не открылся') !== -1) return 'error-card';
  if (text.indexOf('Не удалось показать') !== -1) return 'block-card';
  return '';
}

async function runRole(kind, role) {
  const db = sessionDb(kind, role);
  const { w, consoleErrors } = await boot(db);
  const label = kind + '/' + role;

  const user = typeof w.currentUser === 'function' ? w.currentUser() : null;
  if (!user) {
    // В пустой базе пользователей нет — приложение обязано показать вход, а не пустой экран
    const body = (w.document.body.textContent || '').replace(/\s+/g, ' ');
    check(label + ': показан экран входа', body.length > 20, 'пустой экран');
    check(label + ': нет ошибок в консоли', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));
    try { w.close(); } catch (e) { /* ignore */ }
    return;
  }
  check(label + ': приложение запустилось', !!w.document.getElementById('pageRoot'));

  for (const page of PAGES) {
    w.location.hash = '#/' + page;
    await new Promise((r) => setTimeout(r, 260));
    const text = pageText(w);
    const reason = brokenReason(text);
    check(label + ': раздел ' + page + ' открылся', !reason && text.length > 5, reason || 'пусто');
  }

  // «Точки продаж» — все вкладки: раньше падала вкладка «Склад» точки.
  // У продавца своя упрощённая страница без вкладок — её проверяет цикл выше.
  const hasTabs = !!(w.document.querySelector('[data-tab]'));
  if (role !== 'admin' && role !== 'dev') {
    check(label + ': продавцу не показывают лишние вкладки', !hasTabs);
  }
  w.location.hash = '#/points';
  await new Promise((r) => setTimeout(r, 300));
  for (const tab of (hasTabs ? POINT_TABS : [])) {
    const btn = w.document.querySelector('[data-tab="' + tab + '"]');
    if (!btn) { check(label + ': вкладка ' + tab + ' есть', false); continue; }
    btn.click();
    await new Promise((r) => setTimeout(r, 320));
    const text = pageText(w);
    const reason = brokenReason(text);
    check(label + ': вкладка «' + tab + '» работает', !reason && text.length > 5, reason || 'пусто');
  }

  const safety = w.PosSafety ? w.PosSafety.all() : [];
  const pageFails = safety.filter((e) => e.kind === 'page');
  const blockFails = safety.filter((e) => e.kind === 'block');
  check(label + ': нет сбоев раздела', pageFails.length === 0, pageFails.map((e) => e.message).join('; '));
  check(label + ': нет сбоев блоков', blockFails.length === 0, blockFails.map((e) => e.message).join('; '));
  check(label + ': нет ошибок в консоли', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

  try { w.close(); } catch (e) { /* ignore */ }
}

(async function main() {
  const roles = ['admin', 'seller', 'seller-no-point', 'dev'];
  for (const kind of ['prod', 'hostile', 'empty']) {
    for (const role of roles) {
      await runRole(kind, role);
    }
  }

  console.log('Тест: все разделы × роли × данные');
  console.log('Проверок: ' + (pass + fails.length) + ', провалов: ' + fails.length);
  fails.slice(0, 40).forEach((f) => console.log('  ✗ ' + f));
  console.log(fails.length ? 'РЕЗУЛЬТАТ: ЕСТЬ ПРОБЛЕМЫ' : 'РЕЗУЛЬТАТ: OK — ни один раздел не падает');
  process.exit(fails.length ? 1 : 0);
})();
