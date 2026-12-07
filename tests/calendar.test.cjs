'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve, dirname, basename } = require('node:path');
const { pathToFileURL } = require('node:url');
const { once } = require('node:events');
const { test } = require('node:test');
const { dateKey, weekDates, monthDates, moveDate, sortEntries, monthPreview, validateEntry, readEntries, overdueEntries } = require('../script.js');

const date = (year, month, day) => new Date(year, month - 1, day, 12);
const entries = [
  { name: 'Рабочая встреча', date: '2026-12-31', type: 'meeting', time: '09:00' },
  { name: 'Проверить бюджет', date: '2026-12-31', type: 'task' },
  { name: 'Подготовить отчёт', date: '2026-12-31', type: 'report' },
  { name: 'Оплатить подписку', date: '2026-12-31', type: 'payment', time: '09:00' },
  { name: 'Готовый отчёт', date: '2026-12-31', type: 'report', completed: true }
];
const names = records => records.map(entry => entry.name);

test('month dates include leap February and pad the grid with empty cells', () => {
  const february = monthDates(date(2024, 2, 1));
  assert.equal(february.length % 7, 0);
  assert.equal(february.filter(Boolean).length, 29);
  assert.equal(dateKey(february[3]), '2024-02-01');
  assert.equal(dateKey(february[31]), '2024-02-29');
  assert.deepEqual(february.slice(0, 3), [null, null, null]);
  assert.deepEqual(february.slice(32), [null, null, null]);
  assert.equal(monthDates(date(2026, 2, 1)).filter(Boolean).length, 28);
});

test('navigation crosses year boundaries and clamps the selected day in a shorter month', () => {
  assert.equal(dateKey(moveDate(date(2026, 12, 31), 'month', 1)), '2027-01-31');
  assert.equal(dateKey(moveDate(date(2027, 1, 31), 'month', -1)), '2026-12-31');
  assert.equal(dateKey(moveDate(date(2027, 1, 31), 'month', 1)), '2027-02-28');
  assert.equal(dateKey(moveDate(date(2026, 12, 31), 'day', 1)), '2027-01-01');
  assert.equal(dateKey(moveDate(date(2026, 12, 31), 'week', 1)), '2027-01-07');
  assert.equal(dateKey(moveDate(date(2027, 1, 7), 'week', -1)), '2026-12-31');
  assert.deepEqual(weekDates(date(2027, 1, 1)).map(dateKey), [
    '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'
  ]);
});

test('calendar sorts untimed entries first, preserves ties and previews active records first', () => {
  assert.deepEqual(names(sortEntries(entries)), ['Проверить бюджет', 'Подготовить отчёт', 'Готовый отчёт', 'Рабочая встреча', 'Оплатить подписку']);
  assert.deepEqual(names(monthPreview(entries).visible), ['Проверить бюджет', 'Подготовить отчёт', 'Рабочая встреча']);
  assert.equal(monthPreview(entries).hidden, 2);
  assert.deepEqual(names(monthPreview(entries.filter(entry => entry.time || entry.completed)).visible), [
    'Рабочая встреча', 'Оплатить подписку', 'Готовый отчёт'
  ]);
});

test('entry validation preserves optional fields, distinguishes zero and rejects bad dates and amounts', () => {
  const payment = { type: 'payment', name: '  Пополнить счёт  ', date: '2028-02-29', time: '', scope: 'personal', amount: '', currency: 'TRY' };
  assert.deepEqual(validateEntry(payment), {
    errors: {}, entry: { type: 'payment', name: 'Пополнить счёт', date: '2028-02-29', time: '', completed: false, scope: 'personal', amount: '', currency: '' }
  });
  for (const [input, expected] of [['0', '0'], ['125,50', '125.50'], ['125.50', '125.50'], [',5', '0.5']]) {
    const result = validateEntry({ ...payment, amount: input });
    assert.deepEqual(result.errors, {});
    assert.equal(result.entry.amount, expected);
    assert.equal(result.entry.currency, 'TRY');
  }
  const { errors } = validateEntry({ ...payment, name: ' ', date: '2027-02-29', time: '25:00', scope: '', amount: '-5' });
  assert.deepEqual(Object.keys(errors), ['name', 'date', 'time', 'scope', 'amount']);
  assert.ok(validateEntry({ ...payment, amount: 'много' }).errors.amount);
  assert.equal(validateEntry({ ...payment, type: 'task' }).entry.amount, undefined);
});

test('storage distinguishes an empty planner from unreadable or malformed data', () => {
  assert.deepEqual(readEntries({ getItem: () => null }), []);
  assert.throws(() => readEntries({ getItem: () => '{' }));
  assert.throws(() => readEntries({ getItem: () => '{"entries":[]}' }));
  assert.throws(() => readEntries({ getItem: () => '[null]' }));
  assert.throws(() => readEntries({ getItem: () => '[{"id":"1","name":"A","type":"payment","date":"2026-12-06","time":"","completed":false,"amount":12}]' }));
  assert.throws(() => readEntries({ getItem() { throw Error('Access denied'); } }));
});

test('storage applies the same field validation as the entry form', () => {
  const payment = { id: 'test-1', type: 'payment', name: 'Платёж', date: '2026-12-06', time: '12:30', scope: 'work', amount: '0', currency: 'TRY', completed: true };
  const read = record => readEntries({ getItem: () => JSON.stringify([record]) });
  assert.deepEqual(read(payment), [payment]);
  for (const changes of [{ time: '25:90' }, { name: '   ' }, { date: '2026-02-30' }, { scope: '' }, { amount: '-1' }]) {
    assert.throws(() => read({ ...payment, ...changes }));
  }
});

test('overdue deadlines use local time, end of day, creation order and active status', () => {
  const deadline = { date: '2026-12-31', time: '12:00', type: 'report', name: 'First report' };
  const sample = [
    deadline,
    { ...deadline, name: 'Second report' },
    { ...deadline, name: 'Untimed', time: '' },
    { ...deadline, name: 'Older task', date: '2026-12-30', time: '', type: 'task' },
    { ...deadline, name: 'Meeting', type: 'meeting' },
    { ...deadline, name: 'Completed', completed: true }
  ];
  assert.deepEqual(names(overdueEntries(sample, new Date(2026, 11, 31, 11, 59))), ['Older task']);
  assert.deepEqual(names(overdueEntries(sample, new Date(2026, 11, 31, 12))), ['Older task']);
  assert.deepEqual(names(overdueEntries(sample, new Date(2026, 11, 31, 12, 0, 1))), ['Older task', 'First report', 'Second report']);
  assert.deepEqual(names(overdueEntries(sample, new Date(2027, 0, 1))), ['Older task', 'First report', 'Second report', 'Untimed']);
});

async function chromePage(context) {
  const tempRoot = resolve(tmpdir());
  const profile = await mkdtemp(join(tempRoot, 'planner-chrome-'));
  const chrome = process.env.CHROME_PATH || join(process.env.ProgramFiles || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe');
  const child = spawn(chrome, [
    '--headless=new', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
  ], { windowsHide: true });
  let socket;
  let call;
  context.after(async () => {
    try {
      if (socket?.readyState === WebSocket.OPEN) await call('Browser.close');
    } catch {
      // A browser that has already exited has no DevTools session to close.
    }
    socket?.close();
    if (child.exitCode === null && child.pid) {
      child.kill();
      await once(child, 'exit');
    }
    if (dirname(profile) === tempRoot && basename(profile).startsWith('planner-chrome-')) {
      await rm(profile, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  const browserUrl = await new Promise((accept, reject) => {
    let diagnostic = '';
    const timeout = setTimeout(() => reject(Error('Chrome did not start in 12 seconds')), 12000);
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('exit', code => { clearTimeout(timeout); reject(Error(`Chrome exited with ${code}. ${diagnostic}`)); });
    child.stderr.on('data', chunk => {
      diagnostic += chunk;
      const match = diagnostic.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/);
      if (match) {
        clearTimeout(timeout);
        accept(match[1]);
      }
    });
  });
  socket = new WebSocket(browserUrl);
  await once(socket, 'open');

  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const handlers = pending.get(message.id);
    if (!handlers) return;
    pending.delete(message.id);
    if (message.error) handlers.reject(new Error(message.error.message));
    else handlers.accept(message.result);
  });
  socket.addEventListener('close', () => {
    for (const { reject } of pending.values()) reject(Error('Chrome DevTools closed'));
    pending.clear();
  });
  call = (method, params = {}, sessionId) => new Promise((accept, reject) => {
    const id = ++sequence;
    pending.set(id, { accept, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  let targetId;
  let sessionId;
  const pageCall = (method, params) => call(method, params, sessionId);

  async function evaluate(fn, ...args) {
    const response = await pageCall('Runtime.evaluate', {
      expression: `(${fn})(...${JSON.stringify(args)})`,
      returnByValue: true
    });
    assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
    return response.result.value;
  }

  function waitForPageEvent(method) {
    return new Promise(accept => {
      socket.addEventListener('message', function handleEvent({ data }) {
        const message = JSON.parse(data);
        if (message.method !== method || message.sessionId !== sessionId) return;
        socket.removeEventListener('message', handleEvent);
        accept(message.params);
      });
    });
  }

  const url = pathToFileURL(join(__dirname, '../index.html')).href;
  async function openLocalFile({ closePrevious = true } = {}) {
    const previous = targetId;
    ({ targetId } = await call('Target.createTarget', { url: 'about:blank' }));
    ({ sessionId } = await call('Target.attachToTarget', { targetId, flatten: true }));
    if (previous && closePrevious) await call('Target.closeTarget', { targetId: previous });
    await pageCall('Page.enable');
    const loaded = waitForPageEvent('Page.loadEventFired');
    const navigation = await pageCall('Page.navigate', { url });
    assert.equal(navigation.errorText, undefined);
    await loaded;
    return { targetId, sessionId };
  }

  async function reload() {
    const loaded = waitForPageEvent('Page.loadEventFired');
    await pageCall('Page.reload');
    await loaded;
  }

  async function activateTab(tab) {
    ({ targetId, sessionId } = tab);
    await call('Target.activateTarget', { targetId });
  }

  const firstTab = await openLocalFile();
  return { call: pageCall, evaluate, reload, openLocalFile, firstTab, activateTab, waitForPageEvent };
}

test('Chrome: local page, navigation buttons, entry previews and mobile scroll', { timeout: 35000 }, async context => {
  const { call, evaluate } = await chromePage(context);
  const click = selector => evaluate(selector => document.querySelector(selector).click(), selector);
  const selected = () => evaluate(() => document.querySelector('.date-button.selected')?.dataset.date);
  const view = () => evaluate(() => document.querySelector('[data-view][aria-pressed=true]').dataset.view);
  const dates = () => evaluate(() => Array.from(document.querySelectorAll('.date-button'), button => button.dataset.date));
  assert.equal(await view(), 'month');
  assert.equal(await evaluate(() => location.protocol), 'file:');
  assert.equal(await evaluate(() => document.querySelectorAll('.entry').length), 0);
  assert.equal(await selected(), dateKey(new Date()));
  assert.equal(await evaluate(() => document.querySelector('[aria-current=date]').dataset.date), dateKey(new Date()));
  await click('[data-view=day]');
  assert.equal(await evaluate(() => Boolean(document.querySelector('.day-content p'))), true);

  await evaluate(records => {
    mountCalendar(document.querySelector('#planner'), { entries: records, now: () => new Date(2026, 11, 31, 12) });
  }, entries);
  const december = await dates();
  assert.deepEqual([december[0], december.at(-1)], ['2026-12-01', '2026-12-31']);
  assert.equal(december.length, 31);
  assert.equal(await evaluate(() => document.querySelectorAll('.month-grid th').length), 7);
  assert.deepEqual(await evaluate(() => Array.from(document.querySelectorAll('.month-grid .entry-title'), element => element.textContent)),
    ['Проверить бюджет', 'Подготовить отчёт', 'Рабочая встреча']);
  assert.deepEqual(await evaluate(() => Array.from(document.querySelectorAll('.month-grid .entry-label'), element => element.textContent)),
    ['Задача', 'Отчёт', 'Встреча']);
  assert.equal(await evaluate(() => document.querySelector('.more').textContent), 'Ещё 2');
  await click('.more');
  assert.equal(await view(), 'day');
  assert.equal(await evaluate(() => document.querySelectorAll('.day-content .entry').length), 5);
  assert.equal(await evaluate(() => document.querySelector('.day-content .entry-label.payment').textContent), 'Платёж');
  assert.equal(await evaluate(() => document.activeElement.id), 'period');
  await click('#next');
  await click('[data-view=week]');
  assert.equal(await selected(), '2027-01-01');
  assert.deepEqual([(await dates())[0], (await dates()).at(-1)], ['2026-12-28', '2027-01-03']);
  await click('#next');
  assert.equal(await selected(), '2027-01-08');
  await click('#previous');
  assert.equal(await selected(), '2027-01-01');
  await click('[data-date="2026-12-31"]');
  assert.equal(await view(), 'day');
  await click('[data-view=month]');
  assert.equal(await selected(), '2026-12-31');
  await click('#next');
  assert.equal(await selected(), '2027-01-31');
  await click('#previous');
  assert.equal(await selected(), '2026-12-31');
  await click('#next');
  await click('#next');
  assert.equal(await selected(), '2027-02-28');
  assert.equal((await dates()).length, 28);
  await click('#today');
  assert.equal(await selected(), '2026-12-31');
  assert.equal(await view(), 'month');

  await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 1, mobile: true });
  assert.deepEqual(await evaluate(() => {
    const scroll = document.querySelector('.month-scroll');
    scroll.scrollLeft = scroll.scrollWidth;
    return [document.documentElement.scrollWidth, innerWidth, scroll.scrollLeft > 0, getComputedStyle(scroll).overflowX];
  }), [360, 360, true, 'auto']);
});

function entryControls(evaluate) {
  return {
    click: selector => evaluate(selector => document.querySelector(selector).click(), selector),
    openEntry: (name, within = '#calendar-content') => evaluate((name, within) => {
      const title = [...document.querySelectorAll(`${within} .entry-title`)].find(node => node.textContent === name);
      title.closest('button').click();
    }, name, within),
    fill: (field, value) => evaluate((field, value) => {
      const control = document.querySelector(`#entry-${field}`);
      control.value = value;
      control.dispatchEvent(new Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    }, field, value),
    visible: selector => evaluate(selector => document.querySelector(selector).getClientRects().length > 0, selector),
    records: () => evaluate(() => JSON.parse(localStorage.getItem(storageKey) || '[]'))
  };
}

test('Chrome: overdue list across views, clock updates, unchanged dates and manual rescheduling', { timeout: 35000 }, async context => {
  const { evaluate } = await chromePage(context);
  const { click, fill, openEntry, records } = entryControls(evaluate);
  const sample = [
    { id: 'old', date: '2026-11-28', time: '15:30', type: 'task', name: 'Старая задача', completed: false },
    { id: 'due', date: '2026-12-31', time: '12:00', type: 'report', name: 'Отчёт к полудню', completed: false },
    { id: 'untimed', date: '2026-12-31', time: '', type: 'task', name: 'Задача без времени', completed: false },
    { id: 'meeting', date: '2026-12-31', time: '08:00', type: 'meeting', name: 'Прошедшая встреча', scope: 'work', completed: false }
  ];
  await evaluate(sample => {
    localStorage.setItem(storageKey, JSON.stringify(sample));
    window.testClock = new Date(2026, 11, 31, 11, 59).getTime();
    const setInterval = window.setInterval;
    try {
      window.setInterval = (callback, delay) => {
        window.testTick = callback;
        window.testInterval = delay;
        return setInterval.call(window, callback, delay);
      };
      mountCalendar(document.querySelector('#planner'), { now: () => new Date(window.testClock) });
    } finally {
      window.setInterval = setInterval;
    }
  }, sample);
  const overdue = () => evaluate(() => [...document.querySelectorAll('#overdue-content .entry-title')].map(node => node.textContent));
  assert.deepEqual(await overdue(), ['Старая задача']);
  assert.equal(await evaluate(() => document.querySelector('#overdue-content .entry-time').textContent), '15:30');
  assert.match(await evaluate(() => document.querySelector('#overdue-content .entry-date').textContent), /28 ноября/);
  assert.ok(await evaluate(() => window.testInterval <= 60000));

  await evaluate(() => {
    window.testClock = new Date(2026, 11, 31, 12).getTime();
    window.testTick();
  });
  assert.deepEqual(await overdue(), ['Старая задача']);
  await evaluate(() => {
    window.testClock = new Date(2026, 11, 31, 12, 0, 1).getTime();
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.deepEqual(await overdue(), ['Старая задача', 'Отчёт к полудню']);
  assert.equal(await evaluate(() => document.querySelector('#calendar-content .overdue-badge').closest('td').querySelector('.date-button').dataset.date), '2026-12-31');
  assert.deepEqual(await records(), sample);

  for (const view of ['day', 'week', 'month']) {
    await click(`[data-view=${view}]`);
    assert.deepEqual(await overdue(), ['Старая задача', 'Отчёт к полудню']);
  }
  await evaluate(() => {
    window.testClock = new Date(2027, 0, 1).getTime();
    window.testTick();
  });
  assert.deepEqual(await overdue(), ['Старая задача', 'Отчёт к полудню', 'Задача без времени']);
  assert.equal(await evaluate(() => document.querySelector('.date-button.selected').dataset.date), '2026-12-31');
  assert.equal(await evaluate(() => document.querySelector('.month-grid [aria-current=date]')), null);
  await click('#today');
  assert.equal(await evaluate(() => document.querySelector('.month-grid [aria-current=date]').dataset.date), '2027-01-01');

  await openEntry('Отчёт к полудню', '#overdue-content');
  assert.match(await evaluate(() => document.querySelector('#entry-details').textContent), /31 декабря/);
  await click('#edit-entry');
  await fill('date', '2027-01-02');
  await click('#entry-form [type=submit]');
  assert.deepEqual(await overdue(), ['Старая задача', 'Задача без времени']);
  assert.equal((await records()).find(entry => entry.id === 'due').date, '2027-01-02');
  assert.equal(await evaluate(() => document.querySelectorAll('#calendar-content .overdue-badge').length), 0);
});

test('Chrome: adding all entry types, details, form errors and reopening the local file', { timeout: 35000 }, async context => {
  const { call, evaluate, reload, openLocalFile } = await chromePage(context);
  const { click, fill, visible, records } = entryControls(evaluate);
  const add = () => click('#add-entry');
  const save = () => click('#entry-form [type=submit]');
  const open = () => evaluate(() => document.querySelector('#entry-dialog').open);
  const activeView = () => evaluate(() => document.querySelector('[data-view][aria-pressed=true]').dataset.view);
  await add();
  assert.equal(await evaluate(() => document.querySelector('#entry-date').value), dateKey(new Date()));
  await fill('date', '');
  await fill('name', ' ');
  await save();
  assert.equal(await open(), true);
  assert.equal(await visible('#error-type'), true);
  assert.equal(await visible('#error-name'), true);
  assert.equal(await visible('#error-date'), true);
  assert.deepEqual(await records(), []);
  await click('#cancel-entry');
  assert.equal(await open(), false);

  await click('[data-view=week]');
  await click('#next');
  const selected = await evaluate(() => document.querySelector('.date-button.selected').dataset.date);
  await add();
  assert.equal(await evaluate(() => document.querySelector('#entry-date').value), selected);
  await click('#cancel-entry');
  await click('#today');
  await click('[data-view=month]');
  await add();
  await fill('type', 'meeting');
  await fill('name', '  Встреча по бюджету  ');
  await save();
  assert.equal(await visible('#error-scope'), true);
  assert.equal(await evaluate(() => document.querySelector('#entry-name').value), '  Встреча по бюджету  ');
  await fill('scope', 'work');
  await save();
  assert.equal(await open(), false);
  assert.equal(await activeView(), 'month');
  await click('.entry-button');
  assert.equal(await evaluate(() => document.querySelector('#details-dialog').open), true);
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('#entry-details dd')].map(node => node.textContent).filter(text => !/\d{4}/.test(text))),
    ['Встреча', 'Встреча по бюджету', 'Рабочее']);
  await click('#details-dialog button');

  await add();
  await fill('type', 'payment');
  await fill('name', 'Личный платёж');
  await fill('scope', 'personal');
  assert.equal(await visible('#fields-payment'), true);
  assert.equal(await visible('#field-currency'), false);
  await fill('amount', '-5');
  await save();
  assert.equal(await visible('#error-amount'), true);
  assert.equal(await evaluate(() => document.querySelector('#entry-amount').value), '-5');
  await fill('amount', '0');
  await fill('currency', 'TRY');
  assert.equal(await visible('#field-currency'), true);
  await fill('amount', '');
  assert.equal(await visible('#field-currency'), false);
  await save();
  assert.equal((await records()).find(entry => entry.type === 'payment').amount, '');

  await add();
  await fill('type', 'task');
  await fill('name', 'Сверить таблицу');
  await fill('time', '11:30');
  assert.equal(await visible('#fields-scope'), false);
  assert.equal(await visible('#fields-payment'), false);
  await save();

  await add();
  await fill('type', 'report');
  await fill('name', 'Обязательный отчёт');
  const futureDate = await evaluate(() => {
    const today = new Date();
    return dateKey(localDate(today.getFullYear(), today.getMonth() + 1, 1));
  });
  await fill('date', futureDate);
  await save();
  assert.equal(await activeView(), 'day');
  assert.equal(await evaluate(() => document.querySelector('.entry-title').textContent), 'Обязательный отчёт');

  for (const [input, expected] of [['0', '0'], ['125,50', '125.50'], ['135.25', '135.25']]) {
    await add();
    await fill('type', 'payment');
    await fill('name', `Платёж ${input}`);
    await fill('scope', 'work');
    await fill('amount', input);
    await fill('currency', 'TRY');
    await save();
    assert.equal(await open(), false);
    const payment = (await records()).at(-1);
    assert.deepEqual([payment.amount, payment.currency], [expected, 'TRY']);
  }

  const saved = await records();
  assert.deepEqual(saved.map(entry => entry.type), ['meeting', 'payment', 'task', 'report', 'payment', 'payment', 'payment']);
  assert.equal(new Set(saved.map(entry => entry.id)).size, saved.length);
  await reload();
  assert.deepEqual(await records(), saved);
  await openLocalFile();
  assert.deepEqual(await records(), saved);
  assert.equal(await evaluate(() => document.querySelectorAll('.month-grid .entry').length), 3);

  await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 1, mobile: true });
  await add();
  assert.equal(await evaluate(() => {
    const dialog = document.querySelector('#entry-dialog');
    return dialog.scrollWidth <= dialog.clientWidth && document.documentElement.scrollWidth === innerWidth;
  }), true);
});

test('Chrome: editing keeps the entry identity, reuses validation and navigates to the new date', { timeout: 35000 }, async context => {
  const { evaluate, openLocalFile } = await chromePage(context);
  const { click, fill, openEntry, visible, records } = entryControls(evaluate);
  const setDate = () => evaluate(() => mountCalendar(document.querySelector('#planner'), { now: () => new Date(2026, 11, 14, 10) }));
  const save = () => click('#entry-form [type=submit]');
  await setDate();
  await click('#add-entry');
  await fill('type', 'meeting');
  await fill('name', 'Бюджет');
  await fill('scope', 'work');
  await save();
  const original = (await records())[0];
  await click('[data-view=week]');
  await openEntry('Бюджет');
  await click('#edit-entry');
  assert.deepEqual(await evaluate(() => {
    const form = document.querySelector('#entry-form');
    return [form.elements.type.value, form.elements.type.disabled, form.elements.scope.value, form.elements.time.value];
  }), ['meeting', true, 'work', '']);
  await fill('name', 'Черновик');
  await click('#cancel-entry');
  assert.deepEqual(await records(), [original]);

  await openEntry('Бюджет');
  await click('#edit-entry');
  await fill('time', '11:00');
  await fill('date', '2026-12-15');
  await fill('name', ' ');
  await save();
  assert.equal(await visible('#error-name'), true);
  assert.equal(await evaluate(() => document.querySelector('#entry-time').value), '11:00');
  await fill('name', 'Бюджет на декабрь');
  await save();
  assert.equal(await evaluate(() => document.querySelector('[data-view=week]').getAttribute('aria-pressed')), 'true');
  assert.equal(await evaluate(() => document.querySelector('[data-date="2026-12-14"]').parentElement.querySelector('.entry')), null);
  assert.equal(await evaluate(() => document.querySelector('[data-date="2026-12-15"]').parentElement.querySelector('.entry-time').textContent), '11:00');

  await openEntry('Бюджет на декабрь');
  await click('#edit-entry');
  await fill('date', '2027-01-04');
  await save();
  assert.equal(await evaluate(() => document.querySelector('[data-view=day]').getAttribute('aria-pressed')), 'true');
  assert.deepEqual(await records(), [{ ...original, name: 'Бюджет на декабрь', date: '2027-01-04', time: '11:00' }]);

  await click('#add-entry');
  await fill('type', 'payment');
  assert.equal(await evaluate(() => document.querySelector('#entry-type').disabled), false);
  await fill('name', 'Лицензия');
  await fill('scope', 'work');
  await fill('amount', '150,50');
  await fill('currency', 'TRY');
  await save();
  await openEntry('Лицензия');
  await click('#edit-entry');
  assert.equal(await evaluate(() => document.querySelector('#entry-currency').value), 'TRY');
  await fill('amount', '');
  assert.equal(await visible('#field-currency'), false);
  await save();
  const saved = await records();
  assert.deepEqual([saved[1].amount, saved[1].currency], ['', '']);
  await openLocalFile();
  assert.deepEqual(await records(), saved);
});

test('Chrome: changing an active task to a past date asks before saving and allows cancellation', { timeout: 35000 }, async context => {
  const { call, evaluate, waitForPageEvent } = await chromePage(context);
  const { click, fill, openEntry, records, visible } = entryControls(evaluate);
  const today = '2026-12-16';
  const yesterday = '2026-12-15';
  const tomorrow = '2026-12-17';
  const save = () => click('#entry-form [type=submit]');
  await evaluate(() => mountCalendar(document.querySelector('#planner'), { now: () => new Date(2026, 11, 16, 16) }));

  async function addTask(name, date, type = 'task') {
    await click('#add-entry');
    await fill('type', type);
    await fill('name', name);
    await fill('date', date);
    await save();
  }

  async function edit(name, date) {
    await click('[data-view=month]');
    await click(`.month-grid [data-date="${date}"]`);
    await openEntry(name);
    await click('#edit-entry');
  }

  async function answerConfirmation(accept) {
    const dialog = waitForPageEvent('Page.javascriptDialogOpening');
    const submission = save();
    const prompt = await Promise.race([dialog, submission.then(() => null)]);
    assert.ok(prompt, 'Saving a past-date move must show confirmation');
    await call('Page.handleJavaScriptDialog', { accept });
    await submission;
    assert.equal(prompt.type, 'confirm');
    assert.equal(prompt.message, 'Эта дата уже прошла. Задача будет просрочена. Всё равно перенести?');
  }

  await addTask('Проверить баланс', today);
  const original = (await records())[0];
  await edit(original.name, today);
  await fill('name', 'Проверить остатки');
  await fill('date', yesterday);
  await answerConfirmation(false);
  assert.equal(await visible('#entry-dialog'), true);
  assert.deepEqual(await records(), [original]);
  assert.deepEqual(await evaluate(() => {
    const form = document.querySelector('#entry-form');
    return [form.elements.name.value, form.elements.date.value];
  }), ['Проверить остатки', yesterday]);

  await answerConfirmation(true);
  assert.equal(await visible('#entry-dialog'), false);
  assert.deepEqual(await records(), [{ ...original, name: 'Проверить остатки', date: yesterday }]);
  assert.equal(await evaluate(() => document.querySelector('#overdue-content .entry-title').textContent), 'Проверить остатки');

  await evaluate(() => {
    window.confirmationCalls = 0;
    window.confirm = () => { window.confirmationCalls++; return true; };
  });
  await addTask('Новая задача задним числом', yesterday);
  await edit('Проверить остатки', yesterday);
  await fill('name', 'Уточнённая задача');
  await save();
  await edit('Уточнённая задача', yesterday);
  await fill('date', today);
  await fill('time', '10:00');
  await save();
  await edit('Уточнённая задача', today);
  await fill('date', tomorrow);
  await save();
  await openEntry('Уточнённая задача');
  await click('#toggle-completed');
  await click('#details-dialog button[type=submit]');
  await edit('Уточнённая задача', tomorrow);
  await fill('date', yesterday);
  await save();
  await addTask('Сдать вымышленный отчёт', today, 'report');
  await edit('Сдать вымышленный отчёт', today);
  await fill('date', yesterday);
  await save();

  assert.equal(await evaluate(() => window.confirmationCalls), 0);
  assert.deepEqual((await records()).map(entry => [entry.name, entry.date, entry.completed]), [
    ['Уточнённая задача', yesterday, true],
    ['Новая задача задним числом', yesterday, false],
    ['Сдать вымышленный отчёт', yesterday, false]
  ]);
});

test('Chrome: read and write failures preserve existing records and the open form', { timeout: 35000 }, async context => {
  const { call, evaluate, reload } = await chromePage(context);
  const { click, fill, visible, records } = entryControls(evaluate);
  async function enterTask(name) {
    await click('#add-entry');
    await fill('type', 'task');
    await fill('name', name);
    await click('#entry-form [type=submit]');
  }
  await enterTask('Сохранённая задача');
  const saved = await records();
  assert.equal(saved.length, 1);
  await evaluate(() => {
    Storage.prototype.setItem = () => { throw Error('Storage is full'); };
  });
  await enterTask('Несохранённая задача');
  assert.equal(await visible('#error-save'), true);
  assert.equal(await visible('#entry-dialog'), true);
  assert.equal(await evaluate(() => document.querySelector('#entry-name').value), 'Несохранённая задача');
  assert.deepEqual(await records(), saved);
  assert.equal(await evaluate(() => document.querySelectorAll('.entry').length), 1);

  const { identifier } = await call('Page.addScriptToEvaluateOnNewDocument', {
    source: 'Storage.prototype.getItem = () => { throw Error("Access denied"); };'
  });
  await reload();
  assert.equal(await visible('#storage-error'), true);
  await enterTask('Не перезаписывать');
  assert.equal(await visible('#error-save'), true);
  await call('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await reload();
  assert.deepEqual(await records(), saved);
  assert.equal(await visible('#storage-error'), false);
  assert.equal(await evaluate(() => document.querySelector('.entry-title').textContent), 'Сохранённая задача');
});

test('Chrome: two tabs refresh on activation and save both independently added entries', { timeout: 35000 }, async context => {
  const { evaluate, firstTab, activateTab, openLocalFile } = await chromePage(context);
  const { click, fill, records } = entryControls(evaluate);
  const secondTab = await openLocalFile({ closePrevious: false });
  const titles = () => evaluate(() => [...document.querySelectorAll('#calendar-content .entry-title')].map(node => node.textContent));
  async function addTask(name) {
    await click('#add-entry');
    await fill('type', 'task');
    await fill('name', name);
    await click('#entry-form [type=submit]');
  }
  async function expectTitles(expected) {
    let actual;
    for (let i = 0; i < 20; i++) {
      actual = await titles();
      if (JSON.stringify(actual) === JSON.stringify(expected)) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.deepEqual(actual, expected);
  }

  await activateTab(firstTab);
  await addTask('Первая вымышленная запись');
  const original = (await records())[0];
  await activateTab(secondTab);
  await expectTitles([original.name]);

  await addTask('Вторая вымышленная запись');
  const updated = await records();
  assert.equal(updated.length, 2);
  assert.deepEqual(updated[0], original);
  const expected = names(updated);
  assert.deepEqual(expected, [original.name, 'Вторая вымышленная запись']);
  await expectTitles(expected);
  await activateTab(firstTab);
  await expectTitles(expected);
});

test('Chrome: invalid stored time warns and prevents overwriting the original data', { timeout: 35000 }, async context => {
  const { evaluate, reload } = await chromePage(context);
  const { click, fill, visible } = entryControls(evaluate);
  const raw = await evaluate(() => {
    const row = { id: 'test-1', type: 'task', name: 'Вымышленная задача', date: dateKey(new Date()), time: '', completed: false };
    const data = JSON.stringify([row, { ...row, id: 'test-2', time: '25:90' }]);
    localStorage.setItem(storageKey, data);
    return data;
  });
  await reload();
  assert.equal(await visible('#storage-error'), true);
  assert.match(await evaluate(() => document.querySelector('#storage-error').textContent), /некорректные данные/);
  assert.equal(await evaluate(() => document.querySelectorAll('#calendar-content .entry').length), 0);
  assert.equal(await evaluate(() => localStorage.getItem(storageKey)), raw);
  await click('#add-entry');
  await fill('type', 'task');
  await fill('name', 'Попытка сохранить тестовую запись');
  await click('#entry-form [type=submit]');
  assert.equal(await visible('#error-save'), true);
  assert.equal(await visible('#entry-dialog'), true);
  assert.equal(await evaluate(() => localStorage.getItem(storageKey)), raw);
});

test('Chrome: completed entries stay on their date and can be restored after reopening', { timeout: 35000 }, async context => {
  const { call, evaluate, reload, openLocalFile } = await chromePage(context);
  const { click, fill, openEntry, records, visible } = entryControls(evaluate);
  const planned = ['Отчёт по продажам', 'Второй отчёт', 'Третий отчёт', 'Сверить данные', 'Проверить остатки'];
  const day = await evaluate(() => dateKey(addDays(new Date(), -1)));
  const showDay = async () => {
    await click('[data-view=month]');
    const inMonth = await evaluate(day => Boolean(document.querySelector(`.month-grid [data-date="${day}"]`)), day);
    if (!inMonth) await click('#previous');
    await click(`.month-grid [data-date="${day}"]`);
  };
  const overdueNames = () => evaluate(() => [...document.querySelectorAll('#overdue-content .entry-title')].map(title => title.textContent));
  const statusText = () => evaluate(() => document.querySelector('#toggle-completed').textContent);
  const closeDetails = () => click('#details-dialog button[type=submit]');
  const toggle = () => click('#toggle-completed');
  for (const [index, name] of planned.entries()) {
    await click('#add-entry');
    await fill('type', index < 3 ? 'report' : 'task');
    await fill('name', name);
    await fill('date', day);
    await click('#entry-form [type=submit]');
  }
  const original = await records();
  assert.deepEqual(await overdueNames(), planned);
  await showDay();

  await openEntry(planned[0]);
  await evaluate(() => {
    window.originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw Error('Storage is full'); };
  });
  await toggle();
  assert.equal(await visible('#error-status'), true);
  assert.equal(await statusText(), 'Отметить выполненной');
  assert.deepEqual(await records(), original);
  assert.deepEqual(await overdueNames(), planned);
  await evaluate(() => { Storage.prototype.setItem = window.originalSetItem; });
  await toggle();
  assert.equal(await visible('#error-status'), false);
  assert.equal(await statusText(), 'Вернуть в активные');
  await closeDetails();
  for (const name of planned.slice(1, 3)) {
    await openEntry(name);
    await toggle();
    await closeDetails();
  }
  const completed = original.map((entry, index) => ({ ...entry, completed: index < 3 }));
  assert.deepEqual(await records(), completed);
  assert.deepEqual(await overdueNames(), planned.slice(3));
  await click('[data-view=month]');
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.month-grid .entry-title')].map(title => title.textContent)),
    [planned[3], planned[4], planned[0]]);
  assert.equal(await evaluate(() => document.querySelector('.month-grid .completed [role=img]').textContent), '✓');
  assert.equal(await evaluate(() => document.querySelector('.month-grid .more').textContent), 'Ещё 2');
  await click('.month-grid .more');
  assert.equal(await evaluate(() => document.querySelectorAll('.day-content .entry').length), 5);
  await click('[data-view=week]');
  assert.equal(await evaluate(() => document.querySelectorAll('.week-content .completed').length), 3);

  await reload();
  assert.deepEqual(await records(), completed);
  await showDay();
  await openEntry(planned[0]);
  assert.equal(await statusText(), 'Вернуть в активные');
  await toggle();
  assert.equal(await statusText(), 'Отметить выполненной');
  const restored = completed.map((entry, index) => index === 0 ? original[0] : entry);
  assert.deepEqual(await records(), restored);
  assert.deepEqual(await overdueNames(), [planned[0], ...planned.slice(3)]);
  await openLocalFile();
  assert.deepEqual(await records(), restored);
  await showDay();
  assert.equal(await evaluate(() => document.querySelectorAll('.day-content .completed').length), 2);

  await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 1, mobile: true });
  await openEntry(planned[1]);
  assert.equal(await evaluate(() => {
    const dialog = document.querySelector('#details-dialog');
    return dialog.scrollWidth <= dialog.clientWidth && document.documentElement.scrollWidth === innerWidth;
  }), true);
});

test('Chrome: week groups active and completed entries, with restoration from details', { timeout: 35000 }, async context => {
  const { evaluate } = await chromePage(context);
  const { click, openEntry, records } = entryControls(evaluate);
  const date = '2026-12-07';
  const sample = [
    { id: 'complete-late', name: 'Выполненная поздняя', time: '16:00', completed: true },
    { id: 'active-late', name: 'Активная поздняя', time: '16:00', completed: false },
    { id: 'complete-untimed', name: 'Выполненная без времени', time: '', completed: true },
    { id: 'active-untimed', name: 'Активная без времени', time: '', completed: false },
    { id: 'complete-early', name: 'Выполненная ранняя', time: '08:00', completed: true },
    { id: 'active-early', name: 'Активная ранняя', time: '08:00', completed: false }
  ].map(record => ({ ...record, date, type: 'task' }));
  await evaluate(sample => {
    localStorage.setItem(storageKey, JSON.stringify(sample));
    mountCalendar(document.querySelector('#planner'), { now: () => new Date(2026, 11, 8, 12) });
  }, sample);
  await click('[data-view=week]');

  const weekRecords = () => evaluate(date => {
    const day = document.querySelector(`.week-content [data-date="${date}"]`).closest('section');
    return [...day.querySelectorAll('.entry')].map(item => [
      item.querySelector('.entry-title').textContent,
      item.classList.contains('completed'),
      item.querySelector('[role=img][aria-label="Выполнено"]')?.textContent ?? ''
    ]);
  }, date);
  const overdue = () => evaluate(() => [...document.querySelectorAll('#overdue-content .entry-title')].map(item => item.textContent));
  const expected = [
    ['Активная без времени', false, ''],
    ['Активная ранняя', false, ''],
    ['Активная поздняя', false, ''],
    ['Выполненная без времени', true, '✓'],
    ['Выполненная ранняя', true, '✓'],
    ['Выполненная поздняя', true, '✓']
  ];
  assert.deepEqual(await weekRecords(), expected);
  assert.deepEqual(await overdue(), ['Активная ранняя', 'Активная поздняя', 'Активная без времени']);

  await openEntry('Выполненная без времени', '.week-content');
  assert.equal(await evaluate(() => document.querySelector('#toggle-completed').textContent), 'Вернуть в активные');
  await click('#toggle-completed');
  await click('#details-dialog button[type=submit]');
  assert.deepEqual(await weekRecords(), [['Выполненная без времени', false, ''], ...expected.slice(0, 3), ...expected.slice(4)]);
  assert.deepEqual(await overdue(), ['Активная ранняя', 'Активная поздняя', 'Выполненная без времени', 'Активная без времени']);
  assert.deepEqual(await records(), sample.map(record => record.id === 'complete-untimed' ? { ...record, completed: false } : record));
});
