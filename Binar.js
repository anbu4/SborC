(() => {
"use strict";

// ########## ОБЩЕЕ: какая страница открыта ##########
if (window.__bigoAll) {
  console.warn("Скрипт уже запущен. Чтобы запустить заново, обнови страницу.");
  return;
}
window.__bigoAll = true;

// Страница статистики = видна таблица с колонками Operator и Sampling amount.
function isStatsPage() {
  const names = new Set();
  for (const th of document.querySelectorAll("thead th")) {
    if (th.getClientRects().length) names.add(th.textContent.replace(/\s+/g, " ").trim().toLowerCase());
  }
  return names.has("operator") && names.has("sampling amount");
}

// Один таймер на весь скрипт. Части узнают только о смене страницы.
const listeners = [];
const onPage = (fn) => listeners.push(fn);
let lastPage = null;
let leaving = 0;
function checkPage() {
  if (document.hidden) return; // вкладка не на экране, не тратим ресурсы
  const stats = isStatsPage();
  if (stats === lastPage) {
    leaving = 0;
    return;
  }
  // Таблица может мигнуть при загрузке: уход со статистики подтверждаем дважды.
  if (lastPage && ++leaving < 2) return;
  leaving = 0;
  lastPage = stats;
  listeners.forEach((fn) => fn(stats));
}

// ########## ЧАСТЬ 1: статистика ##########
(function () {
  'use strict';

  // ===== КУСОК 1. Какие колонки брать и в каком порядке =====
  // Слева имя колонки на сайте, справа имя в твоей таблице.
  // Поменять порядок = поменять строки местами.
  // Для общей таблицы (строка Total):
  const COLUMNS = [
    ['Sampling amount', 'Samples'],
    ['Error amount', 'errors'],
    ['Accuracy', 'Accuracy'],
    ['Missed violation volume', 'Pure missed error'],
    ['Pure missed rate', 'Pure missed%'],
    ['Total Wrong Punishment Amount', 'Total wrong punishment error'],
    ['Total Wrong Punishment Rate', 'Total wrong punishment%'],
  ];
  // Для таблицы модераторов:
  const MOD_COLUMNS = [
    ['Operator', 'Moderator'],
    ['Sampling amount', 'Sample Amount'],
    ['Error amount', 'errors Statistics'],
    ['Accuracy', 'Accuracy'],
    ['Pure missed rate', 'Pure missed rate'],
    ['Total Wrong Punishment Rate', 'Total Wrong Punishment Rate'],
  ];
  const MOD_ROWS = 7; // сколько строк для людей в блоке одного дня

  // ===== КУСОК 2. Мелкие помощники =====
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (el) => el.textContent.replace(/\s+/g, ' ').trim();
  const isVisible = (el) => el.getClientRects().length > 0;

  // Копирование: в Tampermonkey его командой, в консоли через невидимое поле.
  function copyText(text) {
    if (typeof GM_setClipboard === 'function') {
      GM_setClipboard(text, 'text');
      return true;
    }
    const field = document.createElement('textarea');
    field.value = text;
    field.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.appendChild(field);
    field.select();
    const ok = document.execCommand('copy');
    field.remove();
    return ok;
  }

  // ===== КУСОК 3. Найти таблицу и прочитать её =====
  // Колонки ищем по названию, а не по номеру.
  function readTable() {
    const boxes = [...document.querySelectorAll('.ant-table-wrapper, .ant-table, table')];
    for (const box of boxes) {
      if (!isVisible(box)) continue;
      const headers = [...box.querySelectorAll('thead th')].map((th) => clean(th).toLowerCase());
      if (!headers.includes('operator') || !headers.includes('sampling amount')) continue;
      const rows = [...box.querySelectorAll('tbody tr')]
        .map((tr) => [...tr.children].map(clean))
        .filter((cells) => cells.length === headers.length && cells.some(Boolean));
      return { headers, rows };
    }
    return null;
  }

  // Берёт из строки сайта нужные колонки в нужном порядке.
  function pick(table, row, columns) {
    return columns.map(([siteName]) => {
      const at = table.headers.indexOf(siteName.toLowerCase());
      if (at === -1) throw new Error('На странице нет колонки «' + siteName + '». Проверь custom columns.');
      return row[at];
    });
  }

  function takeTotal(table) {
    const nameAt = table.headers.indexOf('operator');
    const row = table.rows.find((cells) => cells[nameAt].toLowerCase() === 'total');
    return row ? pick(table, row, COLUMNS) : null;
  }

  // Все строки, кроме Total, это модераторы.
  function takeModerators(table) {
    const nameAt = table.headers.indexOf('operator');
    return table.rows
      .filter((cells) => cells[nameAt] && cells[nameAt].toLowerCase() !== 'total')
      .map((cells) => pick(table, cells, MOD_COLUMNS));
  }

  // Проверка: сумма Samples по людям должна совпасть с Total.
  function checkModerators(values, mods) {
    if (!mods.length) return 'модераторов нет';
    const number = (text) => Number(String(text).replace(/[^\d.-]/g, ''));
    const sum = mods.reduce((all, mod) => all + number(mod[1]), 0);
    const notes = [];
    if (values && sum !== number(values[0])) {
      notes.push('по людям ' + sum + ', а в Total ' + values[0] + '. Возможно, список на нескольких страницах');
    }
    if (mods.length > MOD_ROWS) {
      notes.push('людей ' + mods.length + ', а строк в блоке ' + MOD_ROWS + '. Сначала добавь строки над total');
    }
    return notes.join('; ');
  }

  // ===== КУСОК 4. Вкладки дней =====
  function dayTabs() {
    const tabs = new Map();
    for (const el of document.querySelectorAll('.ant-tabs-tab, [role="tab"]')) {
      const found = clean(el).match(/^\d{4}-\d{2}-\d{2}/);
      if (found && isVisible(el) && !tabs.has(found[0])) tabs.set(found[0], el);
    }
    return tabs;
  }

  const isActive = (el) =>
    /(^|\s)ant-tabs-tab-active(\s|$)/.test(el.className) ||
    el.getAttribute('aria-selected') === 'true' ||
    !!el.querySelector('[aria-selected="true"]');

  const isLoading = () => [...document.querySelectorAll('.ant-spin-spinning')].some(isVisible);

  // Открывает день и ждёт, пока цифры загрузятся и перестанут меняться.
  async function openDay(date, previous) {
    const tab = dayTabs().get(date);
    if (!tab) throw new Error('Пропала вкладка ' + date);
    if (!isActive(tab)) (tab.querySelector('.ant-tabs-tab-btn') || tab).click();

    const start = Date.now();
    let last = null;
    let stableSince = start;
    while (Date.now() - start < 20000) {
      await sleep(150);
      const table = readTable();
      const now = JSON.stringify(table);
      if (now !== last) {
        last = now;
        stableSince = Date.now();
      }
      const current = dayTabs().get(date);
      const ready = table && current && isActive(current) && !isLoading() && Date.now() - stableSince > 700;
      if (!ready) continue;
      // Всё как в прошлом дне? Возможно, сайт ещё не обновился: ждём дольше.
      const same = now === previous;
      if (same && Date.now() - start < 5000) continue;
      return { table, text: now, same };
    }
    throw new Error('День ' + date + ' не загрузился за 20 секунд');
  }

  // ===== КУСОК 5. Собрать все дни по порядку =====
  function allDates(first, last) {
    const list = [];
    const day = new Date(first + 'T00:00:00Z');
    while (day.toISOString().slice(0, 10) <= last) {
      list.push(day.toISOString().slice(0, 10));
      day.setUTCDate(day.getUTCDate() + 1);
    }
    return list;
  }

  // Память скрипта: сюда складываются дни из всех поисков (сайт даёт по 4 дня).
  // Живёт, пока страница открыта. Обновил страницу = память пустая.
  const memory = new Map();

  async function collect(onStep) {
    const tabs = dayTabs();
    const dates = [...tabs.keys()].sort();
    if (!dates.length) throw new Error('Не вижу вкладок с датами. Сначала нажми Search.');
    // Запоминаем, что на экране сейчас, чтобы не принять старые цифры за новые.
    let previous = isActive(tabs.get(dates[0])) ? null : JSON.stringify(readTable());
    const fresh = [];
    for (const date of dates) {
      onStep(date);
      const day = await openDay(date, previous);
      previous = day.text;
      const values = takeTotal(day.table);
      let note = '';
      if (!values) note = 'нет строки Total, строка будет пустой';
      else if (day.same) note = 'цифры как на прошлой вкладке, проверь';
      const mods = takeModerators(day.table);
      let modNote = checkModerators(values, mods);
      if (day.same) modNote = [modNote, 'цифры как на прошлой вкладке, проверь'].filter(Boolean).join('; ');
      const old = memory.get(date);
      if (old && (String(old.values) !== String(values) || String(old.mods) !== String(mods))) {
        modNote = [modNote, 'раньше за этот день были другие цифры'].filter(Boolean).join('; ');
        note = 'раньше за этот день были другие цифры. Другой Assigned Task?';
      }
      fresh.push({ date, values, note, mods, modNote });
    }
    // Сохраняем только если все дни прочитались без ошибок.
    fresh.forEach((day) => memory.set(day.date, day));
  }

  // Все накопленные дни подряд; пропущенный день = пустая строка.
  function collectedDays() {
    const dates = [...memory.keys()].sort();
    return allDates(dates[0], dates[dates.length - 1]).map((date) =>
      memory.get(date) || { date, values: null, note: 'день ещё не собран, строка будет пустой', mods: null });
  }

  // ===== КУСОК 6. Окно проверки и копирование =====
  function add(parent, tag, text, css) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (css) el.style.cssText = css;
    parent.appendChild(el);
    return el;
  }

  const CELL = 'border:1px solid #999;padding:4px 8px;text-align:center';
  const BTN = 'padding:8px 16px;margin:0 8px 8px 0;cursor:pointer;color:#111;background:#eee;border:1px solid #888;border-radius:4px';

  function addButton(parent, text, onClick) {
    const el = add(parent, 'button', text, BTN);
    el.onclick = () => onClick(el);
    return el;
  }

  function addTable(parent, names, rows) {
    const table = add(parent, 'table', '', 'border-collapse:collapse;margin:8px 0');
    const head = add(table, 'tr');
    names.forEach((name) => add(head, 'th', name, CELL));
    for (const { cells, yellow } of rows) {
      const tr = add(table, 'tr', '', yellow ? 'background:#ffe9a8' : '');
      cells.forEach((text) => add(tr, 'td', text, CELL));
    }
  }

  function copyRows(el, rows) {
    const ok = copyText(rows.map((cells) => cells.join('\t')).join('\n'));
    el.textContent = ok ? 'Готово, теперь Ctrl+V в таблице' : 'Не скопировалось, нажми ещё раз';
    if (ok) el.style.background = '#b7ebb0';
  }

  const emptyRow = (columns) => columns.map(() => '');

  // Вид 1: строка Total за все дни, одна вставка.
  function drawTotal(parent, days) {
    add(parent, 'p', 'Вставляй в ячейку Samples напротив даты ' + days[0].date);
    addButton(parent, 'Скопировать Total', (el) =>
      copyRows(el, days.map((day) => day.values || emptyRow(COLUMNS))));
    addTable(parent, ['Дата', ...COLUMNS.map((c) => c[1]), 'Заметка'], days.map((day) => ({
      cells: [day.date, ...(day.values || emptyRow(COLUMNS)), day.note],
      yellow: !!day.note,
    })));
  }

  // Вид 2: модераторы, на каждый день своя кнопка.
  function drawModerators(parent, days) {
    add(parent, 'p', 'Вставляй в первую ячейку под Moderator в блоке этого дня');
    for (const day of days.filter((d) => d.mods)) {
      const part = add(parent, 'div', '', 'border-top:2px solid #999;padding-top:8px;margin-top:8px');
      const label = day.date.slice(8) + '.' + day.date.slice(5, 7);
      if (day.mods.length) {
        addButton(part, 'Скопировать ' + label, (el) => {
          const rows = [...day.mods];
          while (rows.length < MOD_ROWS) rows.push(emptyRow(MOD_COLUMNS));
          copyRows(el, rows);
          el.textContent = label + ': ' + el.textContent;
        });
      } else {
        add(part, 'b', label);
      }
      if (day.modNote) add(part, 'div', 'Внимание: ' + day.modNote, 'background:#ffe9a8;padding:6px');
      if (day.mods.length) {
        addTable(part, MOD_COLUMNS.map((c) => c[1]), day.mods.map((cells) => ({ cells })));
      }
    }
  }

  let openBox = null;
  function showResult(days) {
    if (openBox) openBox.remove();
    const box = add(document.body, 'div', '',
      'position:fixed;top:5%;left:5%;right:5%;max-height:85%;overflow:auto;z-index:100000;' +
      'background:#fff;color:#111;padding:16px;border-radius:8px;box-shadow:0 0 30px #000;font:14px Arial');
    openBox = box;
    add(box, 'p', 'Собрано дней: ' + memory.size + '. Проверь цифры перед вставкой.', 'font-weight:bold');
    const top = add(box, 'div');
    const body = add(box, 'div');
    const show = (draw) => {
      body.textContent = '';
      draw(body, days);
      totalTab.style.fontWeight = draw === drawTotal ? 'bold' : 'normal';
      modTab.style.fontWeight = draw === drawModerators ? 'bold' : 'normal';
    };
    const totalTab = addButton(top, 'Total', () => show(drawTotal));
    const modTab = addButton(top, 'Модераторы', () => show(drawModerators));
    addButton(top, 'Закрыть, собрать ещё дни', () => box.remove());
    addButton(top, 'Очистить (новая таблица)', () => {
      memory.clear();
      box.remove();
    });
    show(drawTotal);
  }

  // ===== КУСОК 7. Кнопка на странице =====
  const LABEL = 'Собрать дни';
  const button = add(document.body, 'button', LABEL,
    'display:none;position:fixed;right:24px;bottom:24px;z-index:99999;padding:12px 18px;' +
    'background:#1677ff;color:#fff;border:0;border-radius:8px;font:14px Arial;cursor:pointer');
  button.id = 'bigo-stats-button';
  button.onclick = async () => {
    button.disabled = true;
    try {
      await collect((date) => { button.textContent = 'Читаю ' + date + '...'; });
      showResult(collectedDays());
    } catch (error) {
      alert('Эти дни не добавлены. ' + error.message);
    } finally {
      button.disabled = false;
      button.textContent = LABEL;
    }
  };
  // Кнопка видна только на странице статистики.
  onPage((stats) => {
    button.style.display = stats || button.disabled ? 'block' : 'none';
  });
})();

// ########## ЧАСТЬ 2: панель банов ##########
(() => {
  "use strict";
  const menu = document.querySelector(".user-dropdown-menu");
  if (!menu || !/0003|0007/.test(menu.innerText)) {
    console.warn("Панель банов не запущена: в меню сайта не найден номер 0003 или 0007.");
    return;
  }
  const COLUMNS = {
    id: "A",
    ban: "Q",
    teg: "G",
    extra: "S",
    color: "S"
  };
  const SKIP_HEADER = true;
  const SHEET_NUMBER = 0;
  const IGNORE_TEXT = "Not meeting the punish requirements";
  const PUNISH_COLOR = 0;
  const PUNISH_COLOR_RE = /red|красн/i;
  const DB_NAME = "MyDB";
  const DB_KEY = "table";
  const AUTO_DELAY_MIN_MS = 14000;
  const AUTO_DELAY_MAX_MS = 25000;
  const PUNISH_OK_WAIT_MS = 5000;
  const TOGGLE_KEY_CODE = "Backslash";
  const SECRET = "zebo.";
  const CONFIRM_MS = 3000;
  const CASE_SCROLL_SELECTOR = "";
  const CASE_SCROLL_STEP = .85;
  const MODES = {
    min: "ручной",
    normal: "авто"
  };
  async function unzip(buffer) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    let eocd = bytes.length - 22;
    while (eocd >= 0 && view.getUint32(eocd, true) !== 101010256) eocd--;
    if (eocd < 0) throw new Error("Это не .xlsx файл (не ZIP)");
    const count = view.getUint16(eocd + 10, true);
    let p = view.getUint32(eocd + 16, true);
    const files = {};
    const dec = new TextDecoder;
    for (let i = 0; i < count; i++) {
      const method = view.getUint16(p + 10, true);
      const compSize = view.getUint32(p + 20, true);
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const commentLen = view.getUint16(p + 32, true);
      const localOffset = view.getUint32(p + 42, true);
      const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      files[name] = async () => {
        const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
        const data = bytes.subarray(start, start + compSize);
        if (method === 0) return dec.decode(data);
        if (method !== 8) throw new Error("Неизвестное сжатие: " + method);
        const stream = new Blob([ data ]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        return await new Response(stream).text();
      };
    }
    return files;
  }
  const unescapeXml = s => s.indexOf("&") === -1 ? s : s.replace(/&(lt|gt|amp|quot|apos|#x[0-9a-fA-F]+|#\d+);/g, (m, e) => e === "lt" ? "<" : e === "gt" ? ">" : e === "amp" ? "&" : e === "quot" ? '"' : e === "apos" ? "'" : e[1] === "x" ? String.fromCodePoint(parseInt(e.slice(2), 16)) : String.fromCodePoint(parseInt(e.slice(1), 10)));
  const allText = xml => {
    if (xml.indexOf("<rPh") !== -1) xml = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
    let out = "";
    for (const m of xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>|<t\b[^>]*\/>/g)) out += m[1] || "";
    return unescapeXml(out);
  };
  const letterToIndex = letters => {
    let n = 0;
    for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  };
  const getAttr = (tag, re) => {
    const m = re.exec(tag);
    return m ? m[1] : null;
  };
  const RE_R = /\sr="([A-Z]*)(\d*)"/;
  const RE_T = /\st="([^"]*)"/;
  const RE_ROW_R = /\sr="(\d+)"/;
  async function readColumns(buffer, letters) {
    const want = letters.map(letterToIndex);
    const slot = new Map(want.map((c, k) => [ c, k ]));
    const out = letters.map(() => []);
    const files = await unzip(buffer);
    const workbook = await files["xl/workbook.xml"]();
    const relsFile = files["xl/_rels/workbook.xml.rels"];
    const rels = relsFile ? await relsFile() : "";
    const sheetTag = ([ ...workbook.matchAll(/<sheet\b[^>]*>/g) ][SHEET_NUMBER] || [ "" ])[0];
    const rId = getAttr(sheetTag, /\sr:id="([^"]*)"/);
    let sheetPath = "xl/worksheets/sheet" + (SHEET_NUMBER + 1) + ".xml";
    for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
      if (getAttr(m[0], /\sId="([^"]*)"/) === rId) {
        const t = getAttr(m[0], /\sTarget="([^"]*)"/);
        sheetPath = t.startsWith("/") ? t.slice(1) : "xl/" + t;
      }
    }
    const sheet = await files[sheetPath]();
    const sharedIdx = [];
    const neededShared = new Set;
    let rowNum = 0;
    let firstRow = true;
    for (const rm of sheet.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const r = getAttr(rm[1], RE_ROW_R);
      const thisRow = r ? +r : rowNum + 1;
      if (firstRow && SKIP_HEADER) {
        firstRow = false;
        rowNum = thisRow;
        continue;
      }
      if (firstRow) firstRow = false;
      while (rowNum + 1 < thisRow) {
        for (const a of out) a.push(null);
        rowNum++;
      }
      rowNum = thisRow;
      const values = new Array(out.length).fill(null);
      let col = 0;
      const body = rm[2] || "";
      for (const cm of body.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = RE_R.exec(cm[1]);
        if (ref && ref[1]) col = letterToIndex(ref[1]);
        const k = slot.get(col);
        col++;
        if (k === undefined || !cm[2]) continue;
        const type = getAttr(cm[1], RE_T);
        const inner = cm[2];
        if (type === "inlineStr") {
          values[k] = allText(inner);
          continue;
        }
        const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
        if (!v) continue;
        if (type === "s") {
          const idx = +v[1];
          neededShared.add(idx);
          sharedIdx.push({
            k: k,
            pos: out[k].length,
            idx: idx
          });
          values[k] = idx;
        } else {
          values[k] = unescapeXml(v[1]);
        }
      }
      for (let k = 0; k < out.length; k++) out[k].push(values[k]);
    }
    if (neededShared.size) {
      const ss = await files["xl/sharedStrings.xml"]();
      const text = new Map;
      let i = 0;
      for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)) {
        if (neededShared.has(i)) text.set(i, m[1] ? allText(m[1]) : "");
        i++;
      }
      for (const {k: k, pos: pos, idx: idx} of sharedIdx) out[k][pos] = text.get(idx) ?? null;
    }
    for (const a of out) for (let i = 0; i < a.length; i++) if (a[i] === "") a[i] = null;
    return out;
  }
  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains("data")) db.createObjectStore("data", {
          keyPath: "id"
        });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function loadTable() {
    const db = await openDb();
    try {
      return await new Promise(resolve => {
        const req = db.transaction("data", "readonly").objectStore("data").get(DB_KEY);
        req.onsuccess = () => resolve(req.result ? req.result.data : null);
        req.onerror = () => resolve(null);
      });
    } finally {
      db.close();
    }
  }
  async function saveTable(table) {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction("data", "readwrite");
        tx.objectStore("data").put({
          id: DB_KEY,
          data: table
        });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }
  const storedMs = (key, def) => {
    const v = localStorage.getItem(key);
    const n = Number(v);
    return v !== null && Number.isFinite(n) && n >= 0 ? n : def;
  };
  let table = null;
  let currentId = null;
  let currentDone = false;
  let busy = false;
  let autoMode = false;
  let autoTimer = null;
  let mode = "min";
  let armedId = null;
  let armedTimer = null;
  let delayMin = storedMs("mh_delay_min", AUTO_DELAY_MIN_MS);
  let delayMax = storedMs("mh_delay_max", AUTO_DELAY_MAX_MS);
  if (delayMax < delayMin) [delayMin, delayMax] = [ delayMax, delayMin ];
  let secretBuf = "";
  let modal = null;
  let panelVisible = mode === "min";
  const norm = v => v == null ? "" : String(v).trim();
  const sec = ms => +(ms / 1000).toFixed(1);
  const randomDelay = () => Math.round(delayMin + Math.random() * (delayMax - delayMin));
  const delayText = () => (delayMin === delayMax ? sec(delayMin) : sec(delayMin) + "–" + sec(delayMax)) + " с";
  function rowsFor(id) {
    if (!table || id == null) return [];
    const key = norm(id);
    const out = [];
    const colorSrc = table.color || (COLUMNS.color && COLUMNS.color === COLUMNS.extra ? table.extra : null);
    for (let i = 0; i < table.ids.length; i++) {
      if (table.ids[i] === key) {
        out.push({
          ban: norm(table.ban[i]),
          teg: norm(table.teg[i]),
          extra: norm(table.extra[i]),
          color: colorSrc ? norm(colorSrc[i]) : ""
        });
      }
    }
    return out;
  }
  const COLOR_WORDS = [ "Red", "Orange", "Yellow", "Green", "Blue", "Purple", "Grey", "Gray", "Black" ];
  function rowColor(row) {
    if (!row.color) return "";
    for (const w of COLOR_WORDS) {
      if (new RegExp("\\b" + w + "\\b", "i").test(row.color)) return w;
    }
    return "";
  }
  function rowSuggestion(row) {
    if (!row) return {
      type: "none"
    };
    if (row.ban === "" || row.ban.includes(IGNORE_TEXT)) return {
      type: "ignore"
    };
    // Бан определяем по столбцу Q. Если S пустая, это бан без цвета: color = "".
    return {
      type: "punish",
      reason: row.ban.split(",").at(-1).trim(),
      color: rowColor(row)
    };
  }
  function suggestion(id) {
    const rows = rowsFor(id);
    if (!rows.length) return {
      type: "none"
    };
    for (const r of rows) {
      const s = rowSuggestion(r);
      if (s.type === "punish") return s;
    }
    return {
      type: "ignore"
    };
  }
  function infoLines(id) {
    const rows = rowsFor(id);
    if (!rows.length) return [ "Нет в таблице" ];
    if (rows.length === 1) {
      const r = rows[0];
      const out = [ "Ban: " + (r.ban || "—"), "Teg: " + (r.teg || "—"), "S: " + (r.extra || "—") ];
      const c = rowColor(r);
      if (c) out.push("Цвет: " + c);
      return out;
    }
    const lines = [ "Записей: " + rows.length ];
    rows.forEach((r, k) => {
      const mark = rowSuggestion(r).type === "punish" ? "БАН" : "игнор";
      lines.push(k + 1 + ") [" + mark + "] Ban: " + (r.ban || "—"));
      let extra = "   Teg: " + (r.teg || "—") + " | S: " + (r.extra || "—");
      const c = rowColor(r);
      if (c) extra += " | Цвет: " + c;
      lines.push(extra);
    });
    return lines;
  }
  const panel = document.createElement("div");
  Object.assign(panel.style, {
    position: "fixed",
    top: "15px",
    right: "15px",
    zIndex: "2147483647",
    width: "320px",
    maxHeight: "60vh",
    overflow: "auto",
    background: "#fff",
    border: "2px solid #888",
    borderRadius: "8px",
    padding: "10px",
    font: "13px/1.4 sans-serif",
    color: "#222",
    boxShadow: "0 2px 10px rgba(0,0,0,.25)",
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    display: "none"
  });
  const head = document.createElement("div");
  Object.assign(head.style, {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    fontWeight: "bold",
    marginBottom: "6px"
  });
  const dot = document.createElement("span");
  Object.assign(dot.style, {
    width: "16px",
    height: "16px",
    borderRadius: "50%",
    background: "grey",
    flex: "none"
  });
  const title = document.createElement("span");
  title.style.flex = "1";
  const hideBtn = document.createElement("button");
  hideBtn.textContent = "✕";
  hideBtn.title = "Скрыть панель (клавиша \\)";
  hideBtn.style.cssText = "border:none;background:none;cursor:pointer;font-size:14px;padding:0 4px";
  hideBtn.addEventListener("click", () => setPanelVisible(false));
  head.append(dot, title, hideBtn);
  const body = document.createElement("div");
  const status = document.createElement("div");
  Object.assign(status.style, {
    marginTop: "6px",
    fontStyle: "italic",
    color: "#555"
  });
  panel.append(head, body, status);
  document.body.appendChild(panel);
  function setPanelVisible(v) {
    panelVisible = v;
    panel.style.display = v && !isStatsPage() ? "block" : "none";
  }
  setPanelVisible(panelVisible);
  function setStatus(text, isError) {
    if (mode === "min" && !isError) text = "";
    status.textContent = text || "";
    status.style.color = isError ? "#c00" : "#555";
  }
  function disarm() {
    clearTimeout(armedTimer);
    if (armedId !== null) {
      armedId = null;
      render();
    }
  }
  function render() {
    body.textContent = "";
    head.style.display = "flex";
    panel.style.borderColor = "#888";
    if (!table) {
      dot.style.background = "grey";
      title.textContent = "Таблица не загружена";
      setPanelVisible(true);
      showFilePicker();
      return;
    }
    if (mode === "min") {
      head.style.display = "none";
      panel.style.borderColor = armedId !== null && norm(armedId) === norm(currentId) ? "orange" : "#888";
      body.textContent = [ "ID: " + (currentId ?? "—"), ...infoLines(currentId) ].join("\n");
      return;
    }
    if (currentId == null) {
      dot.style.background = "grey";
      title.textContent = "Ждём кейс…";
      return;
    }
    const s = suggestion(currentId);
    dot.style.background = s.type === "none" ? "grey" : s.type === "ignore" ? "green" : "red";
    title.textContent = "ID: " + currentId;
    const lines = infoLines(currentId);
    lines.push("");
    if (s.type === "punish" && !s.color) lines.push("Бан без цвета (авто пропустит)");
    if (s.type === "ignore") lines.push("Enter → Ignore");
    if (s.type === "punish") lines.push("Enter → Punish: " + s.reason);
    if (currentDone) lines.push("", "✔ уже выполнено");
    lines.push("", "Режим: " + MODES[mode]);
    lines.push("Авто: " + (autoMode ? "ВКЛ (" + delayText() + ")" : "выкл"));
    body.textContent = lines.join("\n");
  }
  async function findColorColumn(buf) {
    const letters = [];
    for (let i = 0; i < 52; i++) letters.push(i < 26 ? String.fromCharCode(65 + i) : "A" + String.fromCharCode(39 + i));
    const skip = new Set([ COLUMNS.id, COLUMNS.ban, COLUMNS.teg, COLUMNS.extra ]);
    const re = new RegExp("\\b(" + COLOR_WORDS.join("|") + ")\\b", "i");
    const all = await readColumns(buf, letters);
    let best = "", bestN = 0;
    all.forEach((col, k) => {
      if (skip.has(letters[k])) return;
      const n = col.filter(v => v != null && re.test(String(v))).length;
      if (n > bestN) {
        bestN = n;
        best = letters[k];
      }
    });
    return best;
  }
  function showFilePicker() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".xlsx";
    input.style.marginTop = "6px";
    body.appendChild(input);
    input.addEventListener("change", async () => {
      const file = input.files[0];
      if (!file) return;
      setStatus("Читаю " + file.name + "…");
      try {
        const buf = await file.arrayBuffer();
        let colorLetter = COLUMNS.color;
        if (!colorLetter) colorLetter = await findColorColumn(buf);
        const cols = [ COLUMNS.id, COLUMNS.ban, COLUMNS.teg, COLUMNS.extra ];
        const known = cols.indexOf(colorLetter);
        if (colorLetter && known === -1) cols.push(colorLetter);
        const res = await readColumns(buf, cols);
        const [ids, ban, teg, extra] = res;
        const color = !colorLetter ? null : known !== -1 ? res[known] : res[4];
        table = {
          ids: ids.map(norm),
          ban: ban,
          teg: teg,
          extra: extra,
          color: color,
          colorCol: colorLetter || ""
        };
        await saveTable(table);
        render();
        status.textContent = "Загружено строк: " + ids.length + (colorLetter ? ", цвет: столбец " + colorLetter : ", столбец цвета не найден");
        status.style.color = colorLetter ? "#555" : "#c00";
        render();
      } catch (e) {
        setStatus("Ошибка: " + e.message, true);
      }
    });
  }
  function onNewCase(id) {
    if (norm(id) === norm(currentId)) return;
    currentId = id;
    currentDone = false;
    armedId = null;
    clearTimeout(armedTimer);
    setStatus("");
    render();
    scheduleAuto();
  }
  function scheduleAuto() {
    clearTimeout(autoTimer);
    if (!autoMode || mode === "min" || currentId == null || currentDone) return;
    const s = suggestion(currentId);
    if (s.type === "none") return;
    // Баны без цвета авто не трогает, их решает человек.
    if (s.type === "punish" && !s.color) {
      setStatus("Бан без цвета: авто ждёт вас. Enter → Ban", true);
      return;
    }
    const id = currentId;
    const d = randomDelay();
    setStatus("Авто через " + sec(d) + " с");
    autoTimer = setTimeout(() => {
      if (autoMode && mode !== "min" && norm(id) === norm(currentId)) runAction(s.type);
    }, d);
  }
  function setMode(m) {
    // Режим можно вписать и по-русски: «ручной» или «авто».
    m = Object.keys(MODES).find(k => k === m || MODES[k] === m);
    if (!MODES[m]) return false;
    mode = m;
    armedId = null;
    clearTimeout(armedTimer);
    if (m === "min") {
      autoMode = false;
      clearTimeout(autoTimer);
    }
    if (m === "min") setPanelVisible(true);
    setStatus("Режим: " + MODES[m]);
    render();
    scheduleAuto();
    return true;
  }
  function openModeWindow() {
    if (modal) return;
    modal = document.createElement("div");
    Object.assign(modal.style, {
      position: "fixed",
      top: "50%",
      left: "50%",
      transform: "translate(-50%,-50%)",
      zIndex: "2147483647",
      background: "#fff",
      border: "2px solid #444",
      borderRadius: "10px",
      padding: "16px",
      width: "300px",
      font: "14px/1.5 sans-serif",
      color: "#222",
      boxShadow: "0 4px 20px rgba(0,0,0,.35)"
    });
    const h = document.createElement("div");
    h.textContent = "Режим (сейчас: " + MODES[mode] + ")";
    h.style.fontWeight = "bold";
    modal.appendChild(h);
    const cmd = document.createElement("input");
    cmd.placeholder = "ручной / авто";
    cmd.style.cssText = "width:100%;margin:8px 0;box-sizing:border-box";
    modal.appendChild(cmd);
    for (const m of Object.keys(MODES)) {
      const b = document.createElement("button");
      b.textContent = MODES[m];
      b.style.cssText = "display:block;width:100%;margin:4px 0;text-align:left" + (m === mode ? ";font-weight:bold" : "");
      b.addEventListener("click", () => {
        setMode(m);
        closeModeWindow();
      });
      modal.appendChild(b);
    }
    const dl = document.createElement("div");
    dl.textContent = "Задержка авто, сек (случайно от … до):";
    dl.style.marginTop = "8px";
    const delayRow = document.createElement("div");
    delayRow.style.cssText = "display:flex;gap:6px;align-items:center";
    const mkNum = val => {
      const i = document.createElement("input");
      i.type = "number";
      i.min = "0";
      i.step = "0.5";
      i.value = String(sec(val));
      i.style.cssText = "flex:1;min-width:0;box-sizing:border-box";
      return i;
    };
    const minInput = mkNum(delayMin);
    const maxInput = mkNum(delayMax);
    const dash = document.createElement("span");
    dash.textContent = "—";
    delayRow.append(minInput, dash, maxInput);
    modal.append(dl, delayRow);
    const toggle = document.createElement("button");
    toggle.textContent = panelVisible ? "Скрыть панель" : "Показать панель";
    toggle.style.cssText = "display:block;width:100%;margin-top:10px";
    toggle.addEventListener("click", () => {
      setPanelVisible(!panelVisible);
      toggle.textContent = panelVisible ? "Скрыть панель" : "Показать панель";
    });
    modal.appendChild(toggle);
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:8px;margin-top:10px";
    const save = document.createElement("button");
    save.textContent = "Сохранить";
    const close = document.createElement("button");
    close.textContent = "Закрыть";
    row.append(save, close);
    modal.appendChild(row);
    const apply = () => {
      let a = Number(minInput.value);
      let b = Number(maxInput.value);
      if (Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= 0) {
        if (a > b) [a, b] = [ b, a ];
        delayMin = Math.round(a * 1000);
        delayMax = Math.round(b * 1000);
        localStorage.setItem("mh_delay_min", String(delayMin));
        localStorage.setItem("mh_delay_max", String(delayMax));
      } else {
        setStatus("Неверная задержка", true);
        return;
      }
      const c = cmd.value.trim().toLowerCase();
      if (c && !setMode(c)) {
        setStatus("Нет режима «" + c + "»", true);
        return;
      }
      render();
      scheduleAuto();
      closeModeWindow();
    };
    save.addEventListener("click", apply);
    close.addEventListener("click", closeModeWindow);
    modal.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.key === "Escape") closeModeWindow();
      if (e.key === "Enter") {
        e.preventDefault();
        apply();
      }
    });
    document.body.appendChild(modal);
    cmd.focus();
  }
  function closeModeWindow() {
    modal?.remove();
    modal = null;
  }
  const oldLog = console.log;
  console.log = function(...args) {
    try {
      for (const arg of args) {
        if (arg && typeof arg === "object" && "postId" in arg) {
          window.__lastFirstRemark = arg.postId;
          onNewCase(arg.postId);
        }
      }
    } catch (e) {}
    return oldLog.apply(this, args);
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function waitFor(selector, text, timeout = 5000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const el = text ? [ ...document.querySelectorAll(selector) ].find(e => e.textContent.trim() === text && !e.classList.contains("ant-cascader-menu-item-disabled")) : document.querySelector(selector);
      if (el) return el;
      await sleep(100);
    }
    throw new Error("Не найден элемент: " + selector + (text ? " «" + text + "»" : ""));
  }
  const isVisible = el => {
    if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none" && st.opacity !== "0";
  };
  function findCaseScroller() {
    if (CASE_SCROLL_SELECTOR) return document.querySelector(CASE_SCROLL_SELECTOR);
    let best = null, bestH = 0;
    for (const el of document.querySelectorAll("*")) {
      if (panel.contains(el)) continue;
      const over = el.scrollHeight - el.clientHeight;
      if (over < 40 || el.clientHeight < 80 || !isVisible(el)) continue;
      const o = getComputedStyle(el).overflowY;
      if (o !== "auto" && o !== "scroll") continue;
      if (over > bestH) {
        bestH = over;
        best = el;
      }
    }
    return best;
  }
  function scrollCase() {
    const el = findCaseScroller();
    if (!el) {
      setStatus("Не нашёл блок кейса для прокрутки", true);
      return;
    }
    const step = Math.max(40, el.clientHeight * CASE_SCROLL_STEP);
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 4) el.scrollTop = 0; else el.scrollTop += step;
  }
  async function findOkButton(timeout) {
    const isOk = t => /^(ok|ок)$/i.test(t.replace(/\s+/g, ""));
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const btns = [ ...document.querySelectorAll("button, .ant-btn") ].filter(b => isOk(b.textContent) && !b.disabled && !panel.contains(b) && isVisible(b));
      if (btns.length) return btns[btns.length - 1];
      await sleep(100);
    }
    return null;
  }
  async function clickOk(timeout) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const btn = await findOkButton(attempt === 0 ? timeout : 1000);
      if (!btn) return attempt > 0;
      btn.click();
      const t0 = Date.now();
      while (Date.now() - t0 < 1500) {
        await sleep(100);
        if (!isVisible(btn)) return true;
      }
    }
    return false;
  }
  function doIgnore() {
    document.querySelector(".pos-3-4")?.click();
    document.querySelector(".pos-4-4")?.click();
  }
  const NAMED_RGB = {
    red: [ 200, 40, 40 ],
    orange: [ 240, 160, 40 ],
    yellow: [ 230, 210, 40 ],
    green: [ 40, 170, 60 ],
    blue: [ 40, 100, 220 ],
    purple: [ 150, 60, 200 ],
    grey: [ 130, 130, 130 ],
    gray: [ 130, 130, 130 ],
    black: [ 20, 20, 20 ]
  };
  const COLOR_ALIAS = {
    "красн": "red",
    "оранж": "orange",
    "жёлт": "yellow",
    "желт": "yellow",
    "зелён": "green",
    "зелен": "green",
    "син": "blue",
    "голуб": "blue",
    "фиолет": "purple",
    "сер": "grey",
    "чёрн": "black",
    "черн": "black"
  };
  function colorKey(name) {
    const n = (name || "").toLowerCase();
    for (const k in NAMED_RGB) if (n.includes(k)) return k;
    for (const a in COLOR_ALIAS) if (n.includes(a)) return COLOR_ALIAS[a];
    return "";
  }
  async function doPunish(path, colorName, colorIndex) {
    (await waitFor(".color_red_live")).click();
    (await waitFor(".ant-cascader-picker")).click();
    for (const step of path) {
      (await waitFor("li.ant-cascader-menu-item", step)).click();
      await sleep(150);
    }
    const COLOR_FIELD = ".violation-grades-input .ant-select-selection__rendered";
    if (!norm(colorName)) {
      // Бан без цвета: поля цвета на сайте нет, сразу OK.
      await sleep(700);
      if (isVisible(document.querySelector(COLOR_FIELD))) {
        throw new Error("Сайт просит цвет, а в таблице его нет. Выберите вручную");
      }
      if (!await clickOk(PUNISH_OK_WAIT_MS)) throw new Error("Не получилось нажать OK");
      return;
    }
    (await waitFor(COLOR_FIELD)).click();
    await waitFor(".color-dot");
    const dots = [ ...document.querySelectorAll(".color-dot") ].filter(isVisible);
    if (!dots.length) throw new Error("Список цветов не найден");
    const rowOf = d => d.closest('li,[role="option"],.ant-select-item,.ant-select-dropdown-menu-item') || d.parentElement || d;
    const textOf = d => (rowOf(d).textContent || "").toLowerCase().trim();
    const rgbOf = d => {
      const m = getComputedStyle(d).backgroundColor.match(/\d+/g);
      return m ? m.map(Number) : null;
    };
    const nearRgb = (d, want) => {
      const g = rgbOf(d);
      if (!g) return false;
      return Math.abs(g[0] - want[0]) + Math.abs(g[1] - want[1]) + Math.abs(g[2] - want[2]) < 170;
    };
    let pick = null;
    const want = norm(colorName);
    if (want) {
      const w = want.toLowerCase();
      pick = dots.find(d => textOf(d).includes(w));
      if (!pick) {
        const w0 = w.split(/\s+/)[0];
        pick = dots.find(d => textOf(d).includes(w0));
      }
      if (!pick) {
        const key = colorKey(want);
        if (key) pick = dots.find(d => nearRgb(d, NAMED_RGB[key]));
      }
      if (!pick) throw new Error("Цвет «" + want + "» не найден в списке");
    } else {
      pick = dots.find(d => PUNISH_COLOR_RE.test(textOf(d)));
      if (!pick) pick = dots.find(d => nearRgb(d, NAMED_RGB.red));
      if (!pick) pick = dots[colorIndex];
      if (!pick) throw new Error("Красный цвет не найден");
    }
    (rowOf(pick) || pick).click();
    await sleep(400);
    if (!await clickOk(PUNISH_OK_WAIT_MS)) throw new Error("Не получилось нажать OK");
  }
  async function runAction(type) {
    if (busy || currentDone || currentId == null || isStatsPage()) return;
    const s = suggestion(currentId);
    if (type === "punish" && s.type !== "punish") {
      setStatus("По таблице бана нет — решайте вручную", true);
      return;
    }
    busy = true;
    clearTimeout(autoTimer);
    try {
      if (type === "ignore") {
        doIgnore();
        setStatus("Ignore нажат");
      } else {
        setStatus("Punish: " + s.reason + (s.color ? " / " + s.color : "") + "…");
        await doPunish([ s.reason ], s.color, PUNISH_COLOR);
        setStatus("Punish + OK: " + s.reason + (s.color ? " (" + s.color + ")" : ""));
      }
      currentDone = true;
      render();
    } catch (e) {
      setStatus("Ошибка: " + e.message, true);
    } finally {
      busy = false;
    }
  }
  const isTyping = el => el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
  document.addEventListener("keydown", e => {
    if (modal || isTyping(e.target) || isStatsPage()) return;
    if (e.code === TOGGLE_KEY_CODE && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      setPanelVisible(!panelVisible);
      return;
    }
    if (e.key === "+") {
      e.preventDefault();
      setPanelVisible(false);
      return;
    }
    if (e.key === "-") {
      e.preventDefault();
      setPanelVisible(true);
      return;
    }
    if (e.key === "0") {
      e.preventDefault();
      scrollCase();
      return;
    }
    if (e.key.length === 1 && /[a-z.]/i.test(e.key)) {
      secretBuf = (secretBuf + e.key.toLowerCase()).slice(-SECRET.length);
      if (secretBuf === SECRET) {
        secretBuf = "";
        openModeWindow();
        return;
      }
    }
    if (mode === "min") {
      if (e.key === " ") {
        e.preventDefault();
        disarm();
        runAction("punish");
      }
      if (e.key === "Enter") {
        e.preventDefault();
        if (currentId == null || currentDone) return;
        const s = suggestion(currentId);
        if (s.type === "punish" && norm(armedId) !== norm(currentId)) {
          armedId = currentId;
          clearTimeout(armedTimer);
          armedTimer = setTimeout(disarm, CONFIRM_MS);
          render();
          return;
        }
        disarm();
        runAction("ignore");
      }
    } else {
      if (e.key === " ") {
        e.preventDefault();
        if (autoMode) {
          autoMode = false;
          clearTimeout(autoTimer);
          setStatus("Авто остановлено (пробел). * — включить снова");
          render();
        }
        const s = suggestion(currentId);
        if (s.type !== "punish") return;
        const reason = s.reason;
        navigator.clipboard.writeText(reason).then(() => setStatus("Скопировано: " + reason)).catch(() => setStatus("Не удалось скопировать", true));
      }
      if (e.key === "*") {
        autoMode = true;
        render();
        scheduleAuto();
      }
      if (e.key === "/") {
        autoMode = false;
        clearTimeout(autoTimer);
        setStatus("Авто выкл");
        render();
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const s = suggestion(currentId);
        if (s.type === "none") setStatus("Кейса нет в таблице — решайте вручную"); else runAction(s.type);
      }
    }
    if (e.key === "`") {
      if (confirm("Удалить сохранённую таблицу?")) {
        indexedDB.deleteDatabase(DB_NAME);
        table = null;
        setStatus("Таблица удалена");
        render();
      }
    }
  });
  // Excel читаем один раз и только когда ушли со страницы статистики.
  let loaded = false;
  function loadOnce() {
    if (loaded) return;
    loaded = true;
    loadTable().then(t => {
      table = t;
      render();
      scheduleAuto();
    }).catch(e => {
      setStatus("Ошибка БД: " + e.message, true);
      render();
    });
  }
  onPage(stats => {
    if (stats) {
      // На статистике панель спрятана, а авто выключено.
      autoMode = false;
      clearTimeout(autoTimer);
      closeModeWindow();
      panel.style.display = "none";
    } else {
      loadOnce();
      setPanelVisible(panelVisible);
      if (table) render();
    }
  });
  if (window.__lastFirstRemark != null) onNewCase(window.__lastFirstRemark);
})();

checkPage();
setInterval(checkPage, 1000);
console.log("Скрипт запущен.");
})();
