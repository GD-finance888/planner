'use strict';

const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const labels = { task: 'Задача', meeting: 'Встреча', payment: 'Платёж', report: 'Отчёт' };
const scopes = { personal: 'Личное', work: 'Рабочее' };
const storageKey = 'planner.entries.v1';
const monthFormat = new Intl.DateTimeFormat('ru', { month: 'long', year: 'numeric' });
const dateFormat = new Intl.DateTimeFormat('ru', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const weekDateFormat = new Intl.DateTimeFormat('ru', { weekday: 'long', day: 'numeric', month: 'long' });
const weekTitleFormat = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long', year: 'numeric' });
const calendarTimers = new WeakMap();

function localDate(year, month, day) {
  const date = new Date(0);
  date.setHours(12, 0, 0, 0);
  date.setFullYear(year, month, day);
  return date;
}

function dateKey(date) {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function addDays(date, count) {
  return localDate(date.getFullYear(), date.getMonth(), date.getDate() + count);
}

function mondayIndex(date) {
  return (date.getDay() + 6) % 7;
}

function weekDates(date) {
  const start = addDays(date, -mondayIndex(date));
  return weekdays.map((_, index) => addDays(start, index));
}

function monthDates(date) {
  const year = date.getFullYear();
  const month = date.getMonth();
  const first = localDate(year, month, 1);
  const length = localDate(year, month + 1, 0).getDate();
  const dates = Array.from({ length: mondayIndex(first) }, () => null);
  for (let day = 1; day <= length; day++) {
    dates.push(localDate(year, month, day));
  }
  while (dates.length % weekdays.length) dates.push(null);
  return dates;
}

function moveDate(date, view, direction) {
  if (view === 'month') {
    const year = date.getFullYear();
    const month = date.getMonth() + direction;
    const lastDay = localDate(year, month + 1, 0).getDate();
    return localDate(year, month, Math.min(date.getDate(), lastDay));
  }
  return addDays(date, direction * (view === 'week' ? 7 : 1));
}

function sortEntries(entries) {
  // The input order is the creation order. Stable sorting preserves ties.
  return [...entries].sort((first, second) => (first.time || '').localeCompare(second.time || ''));
}

function activeFirstEntries(entries) {
  const sorted = sortEntries(entries);
  return [...sorted.filter(entry => !entry.completed), ...sorted.filter(entry => entry.completed)];
}

function monthPreview(entries) {
  const ordered = activeFirstEntries(entries);
  return { visible: ordered.slice(0, 3), hidden: Math.max(0, ordered.length - 3) };
}

function uppercaseFirst(text) {
  return text.charAt(0).toLocaleUpperCase('ru') + text.slice(1);
}

function parseDate(key) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || key.startsWith('0000')) return null;
  const [year, month, day] = key.split('-').map(Number);
  const date = localDate(year, month - 1, day);
  return dateKey(date) === key ? date : null;
}

function deadline(entry) {
  const date = parseDate(entry.date);
  if (entry.time) {
    const [hours, minutes] = entry.time.split(':').map(Number);
    return date.setHours(hours, minutes, 0, 0);
  }
  return addDays(date, 1).setHours(0, 0, 0, 0) - 1;
}

function overdueEntries(entries, now) {
  return entries
    .filter(entry => !entry.completed && entry.type !== 'meeting')
    .map(entry => ({ entry, deadline: deadline(entry) }))
    .filter(item => item.deadline < now.getTime())
    .sort((first, second) => first.deadline - second.deadline)
    .map(item => item.entry);
}

function validateEntry(values) {
  const { type, date, time, scope } = values;
  const name = values.name.trim();
  const amount = type === 'payment' ? values.amount.trim().replace(',', '.').replace(/^\.(?=\d)/, '0.') : '';
  const hasScope = type === 'meeting' || type === 'payment';
  const errors = {};
  if (!Object.hasOwn(labels, type)) errors.type = 'Выбери тип записи.';
  if (!name) errors.name = 'Введи наименование.';
  if (!parseDate(date)) errors.date = 'Укажи действительную дату.';
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) errors.time = 'Укажи часы и минуты.';
  if (hasScope && !Object.hasOwn(scopes, scope)) errors.scope = 'Выбери сферу записи.';
  if (amount && !/^\d+(\.\d+)?$/.test(amount)) errors.amount = 'Введи неотрицательную сумму, например 125,50.';
  return {
    errors,
    entry: {
      type, name, date, time, completed: false,
      ...(hasScope ? { scope } : {}),
      ...(type === 'payment' ? { amount, currency: amount ? values.currency.trim() : '' } : {})
    }
  };
}

class InvalidStoredEntriesError extends Error {}

function readEntries(storage) {
  const raw = storage.getItem(storageKey);
  const entries = raw === null ? [] : JSON.parse(raw);
  if (!Array.isArray(entries)) throw new InvalidStoredEntriesError();
  return entries.map(stored => {
    if (!isStoredEntry(stored)) throw new InvalidStoredEntriesError();
    const { entry, errors } = validateEntry(stored);
    if (Object.keys(errors).length > 0) throw new InvalidStoredEntriesError();
    return { ...stored, ...entry, completed: stored.completed };
  });
}

function isStoredEntry(entry) {
  return entry && typeof entry.id === 'string' && typeof entry.name === 'string' && typeof entry.date === 'string' &&
    typeof entry.time === 'string' && typeof entry.completed === 'boolean' &&
    (entry.type !== 'payment' || (typeof entry.amount === 'string' && typeof entry.currency === 'string'));
}

function mountCalendar(root, { entries, now = () => new Date() } = {}) {
  let view = 'month';
  let selectedDate = now();
  let editingEntry = null;
  let storageReadable = true;
  let overdue = new Set();
  let renderedToday;
  const browser = root.ownerDocument.defaultView;
  const heading = root.querySelector('#period');
  const content = root.querySelector('#calendar-content');
  const overdueContent = root.querySelector('#overdue-content');
  const viewButtons = root.querySelectorAll('[data-view]');
  const entryDialog = root.querySelector('#entry-dialog');
  const detailsDialog = root.querySelector('#details-dialog');
  const statusButton = root.querySelector('#toggle-completed');
  const statusError = root.querySelector('#error-status');
  const form = root.querySelector('#entry-form');
  const formFields = [...form.querySelectorAll('input, select')];
  const saveError = root.querySelector('#error-save');
  const storageWarning = root.querySelector('#storage-error');
  const usesStorage = entries === undefined;

  if (usesStorage) entries = loadStoredEntries() ?? [];

  function loadStoredEntries() {
    try {
      const stored = readEntries(browser.localStorage);
      storageReadable = true;
      storageWarning.hidden = true;
      return stored;
    } catch (error) {
      storageReadable = false;
      const invalid = error instanceof InvalidStoredEntriesError || error instanceof SyntaxError;
      storageWarning.textContent = invalid
        ? 'В сохранённых записях есть некорректные данные. Исходные данные не изменены. Сохранение временно недоступно.'
        : 'Не удалось прочитать записи. Сохранение недоступно. Открой страницу заново, чтобы повторить загрузку.';
      storageWarning.hidden = false;
      return null;
    }
  }

  function append(parent, tag, { className = '', text = '' } = {}) {
    const element = root.ownerDocument.createElement(tag);
    element.className = className;
    element.textContent = text;
    return parent.appendChild(element);
  }

  function openDay(date) {
    selectedDate = date;
    view = 'day';
    render();
    heading.focus();
  }

  function dateButton(parent, date, text, today) {
    const key = dateKey(date);
    const button = append(parent, 'button', { className: 'date-button', text });
    button.type = 'button';
    button.dataset.date = key;
    button.setAttribute('aria-label', dateFormat.format(date));
    if (key === today) button.setAttribute('aria-current', 'date');
    if (key === dateKey(selectedDate)) button.classList.add('selected');
    button.onclick = () => openDay(date);
  }

  function openDetails(entry) {
    const details = root.querySelector('#entry-details');
    details.replaceChildren();
    const fields = [
      ['Тип', labels[entry.type]],
      ['Наименование', entry.name],
      ['Дата', uppercaseFirst(dateFormat.format(parseDate(entry.date)))],
      ['Время', entry.time],
      ['Сфера', scopes[entry.scope]],
      ['Сумма', entry.amount?.replace('.', ',')],
      ['Валюта', entry.currency]
    ];
    for (const [label, value] of fields) {
      if (!value) continue;
      append(details, 'dt', { text: label });
      append(details, 'dd', { text: value });
    }
    root.querySelector('#edit-entry').onclick = () => {
      detailsDialog.close();
      openEntryForm(entry);
    };
    statusError.hidden = true;
    statusButton.textContent = entry.completed ? 'Вернуть в активные' : 'Отметить выполненной';
    statusButton.onclick = () => {
      let updated;
      try {
        updateEntry(entry.id, current => {
          updated = { ...current, completed: !entry.completed };
          return updated;
        });
      } catch {
        statusError.textContent = 'Не удалось сохранить статус. Запись осталась без изменений.';
        statusError.hidden = false;
        return;
      }
      render();
      openDetails(updated);
      statusButton.focus();
    };
    if (!detailsDialog.open) detailsDialog.showModal();
  }

  function entryList(parent, records, showDate = false) {
    if (records.length === 0) return;
    const list = append(parent, 'ul', { className: 'entries' });
    for (const entry of records) {
      const item = append(list, 'li', { className: entry.completed ? 'entry completed' : 'entry' });
      item.dataset.type = entry.type;
      const button = append(item, 'button', { className: 'entry-button' });
      button.type = 'button';
      button.onclick = () => openDetails(entry);
      append(button, 'span', { className: `entry-label ${entry.type}`, text: labels[entry.type] });
      if (entry.time) append(button, 'span', { className: 'entry-time', text: entry.time });
      if (!showDate && overdue.has(entry)) append(button, 'span', { className: 'overdue-badge', text: 'Просрочено' });
      if (entry.completed) {
        const checkmark = append(button, 'span', { className: 'entry-time', text: '✓' });
        checkmark.setAttribute('role', 'img');
        checkmark.setAttribute('aria-label', 'Выполнено');
      }
      append(button, 'span', { className: 'entry-title', text: entry.name });
      if (showDate) append(button, 'span', { className: 'entry-date', text: uppercaseFirst(dateFormat.format(parseDate(entry.date))) });
    }
  }

  function entriesOn(date) {
    const key = dateKey(date);
    return entries.filter(entry => entry.date === key);
  }

  function renderMonth(today) {
    heading.textContent = uppercaseFirst(monthFormat.format(selectedDate));
    const scroll = append(content, 'div', { className: 'month-scroll' });
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', 'Сетка месяца');
    const table = append(scroll, 'table', { className: 'month-grid' });
    table.setAttribute('aria-labelledby', 'period');
    const header = table.createTHead().insertRow();
    for (const text of weekdays) append(header, 'th', { text }).scope = 'col';

    const dates = monthDates(selectedDate);
    const body = table.createTBody();
    for (let index = 0; index < dates.length; index += weekdays.length) {
      const row = body.insertRow();
      for (const date of dates.slice(index, index + weekdays.length)) {
        const cell = row.insertCell();
        if (!date) continue;
        if (dateKey(date) === today) cell.classList.add('today');
        dateButton(cell, date, String(date.getDate()), today);
        const { visible, hidden } = monthPreview(entriesOn(date));
        entryList(cell, visible);
        if (hidden) {
          const button = append(cell, 'button', { className: 'more', text: `Ещё ${hidden}` });
          button.type = 'button';
          button.onclick = () => openDay(date);
        }
      }
    }
  }

  function renderWeek(today) {
    const dates = weekDates(selectedDate);
    heading.textContent = weekTitleFormat.formatRange(dates[0], dates[6]);
    const week = append(content, 'div', { className: 'week-content' });
    for (const date of dates) {
      const day = append(week, 'section');
      dateButton(day, date, uppercaseFirst(weekDateFormat.format(date)), today);
      entryList(day, activeFirstEntries(entriesOn(date)));
    }
  }

  function renderDay() {
    heading.textContent = uppercaseFirst(dateFormat.format(selectedDate));
    const day = append(content, 'div', { className: 'day-content' });
    const records = sortEntries(entriesOn(selectedDate));
    if (records.length === 0) {
      append(day, 'p', { text: 'На эту дату ничего не запланировано' });
      return;
    }
    const untimed = records.filter(entry => !entry.time);
    if (untimed.length) {
      const group = append(day, 'section');
      append(group, 'h3', { text: 'Без времени' });
      entryList(group, untimed);
    }
    entryList(day, records.filter(entry => entry.time));
  }

  function render(current = now(), lateEntries = overdueEntries(entries, current)) {
    const today = dateKey(current);
    renderedToday = today;
    overdue = new Set(lateEntries);
    for (const button of viewButtons) button.setAttribute('aria-pressed', String(button.dataset.view === view));
    content.replaceChildren();
    if (view === 'month') renderMonth(today);
    else if (view === 'week') renderWeek(today);
    else renderDay();
    overdueContent.replaceChildren();
    if (lateEntries.length) entryList(overdueContent, lateEntries, true);
    else append(overdueContent, 'p', { text: 'Просроченных записей нет' });
  }

  function refreshDates(entriesChanged = false) {
    const current = now();
    const today = dateKey(current);
    const lateEntries = overdueEntries(entries, current);
    if (!entriesChanged && today === renderedToday && lateEntries.length === overdue.size && lateEntries.every(entry => overdue.has(entry))) return;
    const scrollLeft = content.querySelector('.month-scroll')?.scrollLeft;
    render(current, lateEntries);
    if (scrollLeft) content.querySelector('.month-scroll').scrollLeft = scrollLeft;
  }

  function refreshFromStorage() {
    let entriesChanged = false;
    if (usesStorage) {
      const stored = loadStoredEntries();
      if (stored && JSON.stringify(stored) !== JSON.stringify(entries)) {
        entries = stored;
        entriesChanged = true;
      }
    }
    refreshDates(entriesChanged);
  }

  function showFormErrors(errors = {}) {
    for (const field of formFields) {
      const message = root.querySelector(`#error-${field.name}`);
      const error = errors[field.name];
      if (error) field.setAttribute('aria-invalid', 'true');
      else field.removeAttribute('aria-invalid');
      if (message) {
        message.textContent = error ?? '';
        message.hidden = !error;
      }
    }
  }

  function updateOptionalFields() {
    const type = form.elements.type.value;
    const hasScope = type === 'meeting' || type === 'payment';
    const hasAmount = type === 'payment' && Boolean(form.elements.amount.value.trim());
    root.querySelector('#fields-scope').hidden = !hasScope;
    form.elements.scope.required = hasScope;
    root.querySelector('#fields-payment').hidden = type !== 'payment';
    root.querySelector('#field-currency').hidden = !hasAmount;
    if (!hasAmount) form.elements.currency.value = '';
  }

  function dateInView(date) {
    if (view === 'day') return dateKey(date) === dateKey(selectedDate);
    if (view === 'week') return weekDates(selectedDate).some(day => dateKey(day) === dateKey(date));
    return date.getFullYear() === selectedDate.getFullYear() && date.getMonth() === selectedDate.getMonth();
  }

  function openEntryForm(entry = null) {
    editingEntry = entry;
    form.reset();
    form.elements.date.value = dateKey(selectedDate);
    form.elements.type.disabled = Boolean(entry);
    root.querySelector('#entry-form-title').textContent = entry ? 'Редактирование записи' : 'Новая запись';
    if (entry) {
      for (const field of formFields) field.value = entry[field.name] ?? '';
    }
    showFormErrors();
    saveError.hidden = true;
    updateOptionalFields();
    entryDialog.showModal();
    if (entry) form.elements.name.focus();
  }

  function saveEntries(update) {
    if (!storageReadable) throw new Error('Planner data could not be read');
    const stored = loadStoredEntries();
    if (!stored) throw new Error('Planner data could not be read');
    const updated = update(stored);
    browser.localStorage.setItem(storageKey, JSON.stringify(updated));
    entries = updated;
  }

  function updateEntry(id, update) {
    saveEntries(records => {
      const index = records.findIndex(record => record.id === id);
      if (index === -1) throw new Error('Planner record could not be found');
      records[index] = update(records[index]);
      return records;
    });
  }

  function confirmPastTaskMove(entry) {
    if (entry.type !== 'task' || entry.date >= dateKey(now())) return true;
    const current = loadStoredEntries()?.find(record => record.id === editingEntry.id);
    if (current?.type !== 'task' || current.completed || current.date === entry.date) return true;
    return browser.confirm('Эта дата уже прошла. Задача будет просрочена. Всё равно перенести?');
  }

  root.querySelector('#add-entry').onclick = () => openEntryForm();
  root.querySelector('#cancel-entry').onclick = () => entryDialog.close();
  form.elements.type.onchange = updateOptionalFields;
  form.elements.amount.oninput = updateOptionalFields;
  form.onsubmit = event => {
    event.preventDefault();
    saveError.hidden = true;
    const values = Object.fromEntries(new browser.FormData(form));
    if (editingEntry) values.type = editingEntry.type;
    const { entry, errors } = validateEntry(values);
    if (form.elements.time.validity.badInput) errors.time = 'Укажи часы и минуты.';
    showFormErrors(errors);
    const invalidField = formFields.find(field => errors[field.name]);
    if (invalidField) {
      invalidField.focus();
      return;
    }

    try {
      if (editingEntry) {
        if (!confirmPastTaskMove(entry)) return;
        updateEntry(editingEntry.id, current => ({ ...current, ...entry, completed: current.completed }));
      } else {
        saveEntries(records => [...records, { ...entry, id: browser.crypto.randomUUID() }]);
      }
    } catch {
      saveError.textContent = 'Не удалось сохранить запись. Ранее сохранённые записи остались без изменений.';
      saveError.hidden = false;
      return;
    }

    const savedDate = parseDate(entry.date);
    if (!dateInView(savedDate)) view = 'day';
    selectedDate = savedDate;
    entryDialog.close();
    render();
    heading.focus();
  };

  for (const button of viewButtons) {
    button.onclick = () => {
      view = button.dataset.view;
      render();
    };
  }
  root.querySelector('#previous').onclick = () => {
    selectedDate = moveDate(selectedDate, view, -1);
    render();
  };
  root.querySelector('#next').onclick = () => {
    selectedDate = moveDate(selectedDate, view, 1);
    render();
  };
  root.querySelector('#today').onclick = () => {
    selectedDate = now();
    render();
  };
  render();

  // Remounting the same page in controlled browser tests replaces its previous clock.
  calendarTimers.get(root)?.();
  const timer = browser.setInterval(refreshDates, 30000);
  root.ownerDocument.addEventListener('visibilitychange', refreshFromStorage);
  browser.addEventListener('focus', refreshFromStorage);
  calendarTimers.set(root, () => {
    browser.clearInterval(timer);
    root.ownerDocument.removeEventListener('visibilitychange', refreshFromStorage);
    browser.removeEventListener('focus', refreshFromStorage);
  });
}

if (typeof document !== 'undefined') {
  mountCalendar(document.querySelector('#planner'));
} else {
  module.exports = { dateKey, weekDates, monthDates, moveDate, sortEntries, monthPreview, validateEntry, readEntries, overdueEntries };
}
