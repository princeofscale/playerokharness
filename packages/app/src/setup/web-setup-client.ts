/** Self-contained browser behavior; all user and server text is written via textContent. */
export function renderSetupClient(csrfToken: string, stepTitles: readonly string[]): string {
  const csrfJson = JSON.stringify(csrfToken).replaceAll('<', '\\u003c');
  return `(() => {
  'use strict';

  const CSRF = ${csrfJson};
  const STEP_TITLES = ${JSON.stringify(stepTitles)};
  const NL = String.fromCharCode(10);
  const form = document.getElementById('setup-form');
  if (!form) return;

  const panels = [...form.querySelectorAll('.panel[data-step]')];
  const navButtons = [...document.querySelectorAll('.step-nav')];
  const lastStep = panels.length - 1;
  let current = 0;
  let saving = false;
  let saved = false;

  function el(id) { return document.getElementById(id); }
  function setShown(node, shown) {
    if (node && node.hidden === shown) node.hidden = !shown;
  }

  function chk(id) { var node = el(id); return !!node && node.checked; }
  function val(id) { var node = el(id); return node ? String(node.value) : ''; }
  function txt(id) { var node = el(id); return node ? String(node.value).trim() : ''; }
  function num(id, fallback) {
    var node = el(id);
    if (!node) return fallback;
    var parsed = parseInt(String(node.value), 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  function radio(name) {
    var node = form.querySelector('input[name="' + name + '"]:checked');
    return node ? String(node.value) : '';
  }

  /* ---------------- условные блоки ---------------- */
  function syncMode() {
    var mode = radio('controlMode') || 'web';
    var telegramOn = mode !== 'web';
    var webOn = mode !== 'telegram';
    setShown(el('tg-fields'), telegramOn);
    setShown(el('tg-disabled-notice'), !telegramOn);
    if (el('webEnabled')) el('webEnabled').checked = webOn;
    syncWeb();
    setShown(el('nav-telegram').querySelector('.step-optional'), !telegramOn);
  }

  function syncWeb() {
    var on = chk('webEnabled');
    setShown(el('web-fields'), on);
  }

  function syncAntibot() {
    var enabled = chk('antibotEnabled');
    var mode = val('antibotMode');
    setShown(el('antibot-fields'), enabled && mode !== 'off');
    syncAntibotProviders();
  }

  function syncAntibotProviders() {
    setShown(el('antibot-browser-fields'), chk('antibotProviderBrowser'));
    setShown(el('antibot-flaresolverr-fields'), chk('antibotProviderFlareSolverr'));
  }

  function syncBump() {
    var on = chk('autoBumpEnabled');
    setShown(el('bump-fields'), on);
    var mode = val('autoBumpMode');
    setShown(el('autoBumpInterval-wrap'), on && mode === 'interval');
    setShown(el('autoBumpPosition-wrap'), on && mode === 'position');
    syncNight();
  }

  function syncNight() {
    setShown(el('night-fields'), chk('autoBumpEnabled') && chk('autoBumpNightEnabled'));
  }

  function syncWithdrawal() {
    var on = chk('withdrawalEnabled');
    setShown(el('withdrawal-fields'), on);
    var type = val('withdrawalType');
    setShown(el('withdrawal-card-fields'), on && type === 'card');
    setShown(el('withdrawal-sbp-fields'), on && type === 'sbp');
    setShown(el('withdrawal-usdt-fields'), on && type === 'usdt');
  }

  function syncNotifications() {
    setShown(el('notif-events'), chk('notificationsEnabled'));
  }
  function syncWatermark() {
    setShown(el('watermark-fields'), chk('watermarkEnabled'));
  }

  /* ---------------- пресеты ---------------- */
  var PRESETS = {
    quick: { sold: true, expired: false, recreate: false, complete: false, bump: false, withdrawal: false, refund: false, notify: true, strict: false },
    'full-shop': { sold: true, expired: true, recreate: false, complete: true, bump: true, withdrawal: false, refund: true, notify: true, strict: true },
    monitor: { sold: false, expired: false, recreate: false, complete: false, bump: false, withdrawal: false, refund: false, notify: true, strict: false },
    custom: null
  };

  function setChecked(id, value) { var node = el(id); if (node) node.checked = value; }

  function applyPreset(name) {
    var preset = PRESETS[name];
    if (!preset) return;
    setChecked('autoRestoreSold', preset.sold);
    setChecked('autoRestoreExpired', preset.expired);
    setChecked('autoRestoreRecreate', preset.recreate);
    setChecked('autoCompleteEnabled', preset.complete);
    setChecked('autoBumpEnabled', preset.bump);
    setChecked('withdrawalEnabled', preset.withdrawal);
    setChecked('blacklistAutoRefund', preset.refund);
    setChecked('notificationsEnabled', preset.notify);
    setChecked('strictPluginIntegrity', preset.strict);
    syncBump();
    syncWithdrawal();
    syncNotifications();
  }

  const fieldChanges = new Map([
    ['controlMode', syncMode], ['webEnabled', syncWeb],
    ['antibotEnabled', syncAntibot], ['antibotMode', syncAntibot],
    ['antibotProviderBrowser', syncAntibotProviders],
    ['antibotProviderFlareSolverr', syncAntibotProviders],
    ['autoBumpEnabled', syncBump], ['autoBumpMode', syncBump], ['autoBumpNightEnabled', syncNight],
    ['withdrawalEnabled', syncWithdrawal], ['withdrawalType', syncWithdrawal],
    ['notificationsEnabled', syncNotifications], ['watermarkEnabled', syncWatermark],
  ]);
  form.addEventListener('change', function (event) {
    const field = event.target;
    if (field.name === 'preset') applyPreset(field.value);
    else fieldChanges.get(field.name)?.();
  });

  /* ---------------- навигация ---------------- */
  function adjacentStep(direction) {
    const next = current + direction;
    if (next === 2 && radio('controlMode') === 'web') return next + direction;
    return next;
  }

  function syncStepControls() {
    el('setup-progress').value = current + 1;
    el('progress-step').textContent = 'Шаг ' + (current + 1) + ' из ' + panels.length;
    el('progress-name').textContent = STEP_TITLES[current];
    setShown(el('prev-btn'), current > 0);
    setShown(el('next-btn'), current < lastStep);
    setShown(el('save-btn'), current === lastStep);
    if (current < lastStep) el('next-label').textContent = 'Далее: ' + STEP_TITLES[adjacentStep(1)];
  }

  function goToStep(index, focus) {
    if (saving || saved || !Number.isInteger(index) || index < 0 || index > lastStep) return;
    if (index !== current) {
      setShown(panels[current], false);
      navButtons[current].removeAttribute('aria-current');
      current = index;
      setShown(panels[current], true);
      navButtons[current].setAttribute('aria-current', 'step');
      syncStepControls();
      if (current === lastStep) renderSummary();
    }

    if (focus) {
      window.scrollTo(0, 0);
      const heading = el('setup-title-' + current);
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'nearest' });
    }
  }

  document.querySelector('.stepper').addEventListener('click', function (event) {
    const button = event.target.closest('button[data-go-step]');
    if (button) goToStep(Number(button.dataset.goStep), true);
  });
  el('next-btn').addEventListener('click', advance);
  el('prev-btn').addEventListener('click', function () { goToStep(adjacentStep(-1), true); });

  /* ---------------- баннеры ---------------- */
  function checkIcon() {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'check-mark');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.4');
    svg.setAttribute('aria-hidden', 'true');
    var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M20 6.4 9 17l-5-5');
    svg.appendChild(path);
    return svg;
  }

  function renderBanner(node, kind, title, body, pills) {
    if (!node) return;
    node.className = 'banner is-' + kind;
    var row = document.createElement('div');
    row.className = 'banner-row';
    var ico = document.createElement('span');
    ico.className = 'banner-ico';
    ico.setAttribute('aria-hidden', 'true');
    if (kind === 'ok') ico.appendChild(checkIcon());
    else ico.textContent = kind === 'warn' ? '!' : '×';
    var text = document.createElement('div');
    var heading = document.createElement('p');
    heading.className = 'banner-title';
    heading.textContent = title;
    text.appendChild(heading);
    if (body) {
      var paragraph = document.createElement('p');
      paragraph.className = 'banner-body';
      paragraph.textContent = body;
      text.appendChild(paragraph);
    }
    row.appendChild(ico);
    row.appendChild(text);
    node.replaceChildren(row);
    if (pills && pills.length) {
      var list = document.createElement('div');
      list.className = 'banner-pills';
      pills.forEach(function (label) {
        var pill = document.createElement('span');
        pill.className = 'pill';
        pill.textContent = label;
        list.appendChild(pill);
      });
      node.appendChild(list);
    }
  }

  /* ---------------- проверка буфера cookies ---------------- */
  var cookieStatusPill = el('cookie-status-pill');

  function stripQuotes(raw) {
    var value = String(raw || '');
    var first = value.charAt(0);
    var last = value.charAt(value.length - 1);
    var quote = String.fromCharCode(39);
    var dquote = String.fromCharCode(34);
    if ((first === quote || first === dquote) && last === first) value = value.slice(1, -1);
    return value.trim();
  }

  function normalizeCookies(raw) {
    var text = String(raw || '').trim();
    if (!text) return null;
    if (text.charAt(0) === '[') {
      try {
        var list = JSON.parse(text);
        if (Array.isArray(list)) {
          var pairs = [];
          list.forEach(function (item) {
            if (item && typeof item.name === 'string' && typeof item.value === 'string' && item.name.trim()) {
              pairs.push(item.name.trim() + '=' + item.value.trim());
            }
          });
          if (pairs.length) return { cookies: pairs.join('; '), count: pairs.length, label: 'Cookie-Editor JSON' };
        }
      } catch (err) {}
    }
    var lower = text.toLowerCase();
    if (lower.indexOf('curl ') === 0 || lower.indexOf('curl%20') === 0) {
      var marker = text.indexOf('--cookie');
      var skip = 8;
      if (marker < 0) { marker = text.indexOf('-b '); skip = 2; }
      if (marker >= 0) {
        var tail = text.slice(marker + skip).trim();
        var stop = tail.indexOf(' -');
        if (stop < 0) stop = tail.indexOf(' -H');
        var candidate = stripQuotes(stop > 0 ? tail.slice(0, stop) : tail);
        if (candidate.indexOf('=') > 0) {
          return { cookies: candidate, count: countPairs(candidate), label: 'cURL' };
        }
      }
    }
    var header = text;
    if (header.slice(0, 7).toLowerCase() === 'cookie:') header = header.slice(7).trim();
    if (header.indexOf('=') > 0) {
      var parts = header.split(';').map(function (part) { return part.trim(); }).filter(Boolean);
      if (parts.length && parts.every(function (part) { return part.indexOf('=') > 0; })) {
        return { cookies: parts.join('; '), count: parts.length, label: 'Header String' };
      }
    }
    return null;
  }

  function countPairs(raw) {
    return String(raw).split(';').filter(function (part) { return part.indexOf('=') > 0; }).length;
  }

  function hasToken(raw) {
    return String(raw).split(';').some(function (part) {
      return part.trim().toLowerCase().indexOf('token=') === 0;
    });
  }

  function applyCookies(raw) {
    var parsed = normalizeCookies(raw);
    if (!parsed) return false;
    el('playerokCookies').value = parsed.cookies;
    cookieStatusPill.textContent = 'Формат распознан';
    return true;
  }

  el('paste-cookies-btn') && el('paste-cookies-btn').addEventListener('click', function () {
    var target = el('playerokCookies');
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      renderBanner(el('cookie-test-result'), 'warn', 'Браузер не дал доступ к буферу', 'Вставьте cookies вручную: Ctrl+V или ⌘+V прямо в поле — авторазбор сработает автоматически.');
      if (target) target.focus();
      return;
    }
    navigator.clipboard.readText().then(function (text) {
      if (!text || !text.trim()) {
        renderBanner(el('cookie-test-result'), 'warn', 'Буфер обмена пуст', 'Сначала скопируйте данные сессии.');
        return;
      }
      if (applyCookies(text)) {
        renderBanner(el('cookie-test-result'), hasToken(el('playerokCookies').value) ? 'ok' : 'warn',
          'Cookies вставлены и распознаны',
          hasToken(el('playerokCookies').value)
            ? 'Теперь можно проверить подключение.'
            : 'В данных не найден токен сессии.');
      } else {
        el('playerokCookies').value = text.trim();
        renderBanner(el('cookie-test-result'), 'warn', 'Формат не распознан автоматически', 'Поддерживаются Header String, JSON и cURL.');
      }
    }).catch(function () {
      renderBanner(el('cookie-test-result'), 'warn', 'Браузер не дал доступ к буферу', 'Вставьте cookies вручную в поле — авторазбор сработает автоматически.');
      if (target) target.focus();
    });
  });

  el('playerokCookies') && el('playerokCookies').addEventListener('paste', function (event) {
    var data = event.clipboardData ? event.clipboardData.getData('text') : '';
    var trimmed = String(data || '').trim();
    if (!trimmed) return;
    var head = trimmed.slice(0, 4).toLowerCase();
    if (trimmed.charAt(0) === '[' || head === 'curl' || trimmed.slice(0, 7).toLowerCase() === 'cookie:') {
      if (applyCookies(trimmed)) event.preventDefault();
    }
  });

  /* ---------------- live-проверки ---------------- */
  function postJson(path, payload) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (response) {
      return response.json().then(function (data) { return { ok: response.ok, status: response.status, data: data }; });
    });
  }

  el('test-cookies-btn') && el('test-cookies-btn').addEventListener('click', function () {
    var button = el('test-cookies-btn');
    var banner = el('cookie-test-result');
    const label = el('test-cookies-label');
    const idleLabel = label.textContent;
    button.disabled = true;
    label.textContent = 'Проверяем…';
    postJson('/api/test-cookies', {
      csrfToken: CSRF,
      cookies: txt('playerokCookies'),
      proxy: txt('playerokProxy'),
      // Проверяем те провайдеры обхода, что выбраны в форме, а не только сохранённые.
      antibot: collectAntibotInput()
    }).then(function (result) {
      var data = result.data || {};
      if (data.ok && data.account) {
        var pills = ['Аккаунт: ' + data.account.username, 'Задержка: ' + data.latencyMs + ' мс'];
        if (data.account.balanceAvailable !== null && data.account.balanceAvailable !== undefined) pills.push('Баланс: ' + data.account.balanceAvailable + ' ₽');
        if (data.account.rating !== null && data.account.rating !== undefined) pills.push('Рейтинг: ' + data.account.rating);
        if (data.bypass) pills.push('Обход: ' + (BYPASS_LABELS[data.bypass] || data.bypass));
        if (data.antibot && data.antibot.impersonate) pills.push('Отпечаток: ' + data.antibot.impersonate);
        renderBanner(banner, 'ok', 'Подключение подтверждено', '', pills);
        if (cookieStatusPill) cookieStatusPill.textContent = 'Проверено: ' + data.account.username;
      } else {
        const restricted = data.status === 'bot-check';
        // hint сервера объясняет, какой провайдер не сработал и как его включить/выключить;
        // раньше он терялся, и пользователь видел только общее «не удалось подключиться».
        const hint = data.hint ? String(data.hint) : '';
        renderBanner(banner, restricted ? 'warn' : 'err',
          restricted ? 'PlayerOK ограничил проверку' : 'Не удалось подключиться',
          [restricted
            ? 'Для локального пробного запуска этот шаг можно пропустить.'
            : String(data.message || data.error || 'Проверьте данные и повторите запрос.'), hint].filter(Boolean).join(' '));
        cookieStatusPill.textContent = 'Подключение не подтверждено';
      }
    }).catch(function (error) {
      renderBanner(banner, 'err', 'Ошибка запроса проверки', String(error && error.message ? error.message : error));
    }).then(function () {
      button.disabled = false;
      label.textContent = idleLabel;
    });
  });

  el('test-tg-btn') && el('test-tg-btn').addEventListener('click', function () {
    var button = el('test-tg-btn');
    var banner = el('tg-test-result');
    const label = el('test-tg-label');
    const idleLabel = label.textContent;
    button.disabled = true;
    label.textContent = 'Проверяем…';
    postJson('/api/test-telegram', {
      csrfToken: CSRF,
      token: txt('telegramToken'),
      customApiUrl: txt('telegramApiUrl')
    }).then(function (result) {
      var data = result.data || {};
      if (data.ok && data.bot) {
        renderBanner(banner, 'ok', 'Telegram-бот отвечает', data.message, ['ID: ' + data.bot.id, data.bot.firstName, data.latencyMs + ' мс']);
      } else {
        renderBanner(banner, 'err', data.message || 'Telegram API вернул ошибку', data.hint || '');
      }
    }).catch(function (error) {
      renderBanner(banner, 'err', 'Сетевая ошибка', String(error && error.message ? error.message : error));
    }).then(function () {
      button.disabled = false;
      label.textContent = idleLabel;
    });
  });

  /* ---------------- генерация токена ---------------- */
  el('gen-token-btn') && el('gen-token-btn').addEventListener('click', function () {
    var bytes = new Uint8Array(24);
    window.crypto.getRandomValues(bytes);
    var token = Array.prototype.map.call(bytes, function (byte) {
      return ('0' + byte.toString(16)).slice(-2);
    }).join('');
    el('webToken').value = token;
    el('web-token-status').textContent = 'Токен сгенерирован. Он сохранится на последнем шаге.';
    el('webToken').focus();
  });

  /* ---------------- сводка ---------------- */
  function summaryItem(key, value, extra) {
    const row = document.createElement('div');
    row.className = 'summary-row';
    const title = document.createElement('dt');
    title.className = 'summary-k';
    title.textContent = key;
    const body = document.createElement('dd');
    body.className = 'summary-v';
    body.textContent = value;
    if (extra) {
      const note = document.createElement('span');
      note.className = 'summary-sub';
      note.textContent = extra;
      body.append(note);
    }
    row.append(title, body);
    return row;
  }

  const MODE_LABELS = { web: 'Веб-панель', telegram: 'Telegram', both: 'Веб-панель и Telegram' };
  const BYPASS_LABELS = { 'curl-cffi': 'curl_cffi', browser: 'браузер', flaresolverr: 'FlareSolverr' };
  function renderSummary() {
    const mode = radio('controlMode') || 'web';
    const events = ['notifNewUserMessage', 'notifNewSystemMessage', 'notifNewDeal', 'notifNewReview', 'notifNewProblem', 'notifDealStatusChanged', 'notifItemRestored', 'notifItemBumped', 'notifWithdrawalRequested'].filter(chk).length;
    const modules = [];
    if (chk('autoRestoreSold') || chk('autoRestoreExpired')) modules.push('восстановление');
    if (chk('autoCompleteEnabled')) modules.push('подтверждение');
    if (chk('autoBumpEnabled')) modules.push('поднятие');
    if (chk('withdrawalEnabled')) modules.push('вывод');
    if (chk('blacklistAutoRefund')) modules.push('автовозврат');
    const cookieLabel = txt('playerokCookies') ? 'Новые данные сессии' : cookieStatusPill.dataset.saved ? 'Сессия без изменений' : 'Сессия не задана';
    el('summary-grid').replaceChildren(
      summaryItem('Канал управления', MODE_LABELS[mode]),
      summaryItem('Профиль', txt('profile') || 'default'),
      summaryItem('PlayerOK', cookieLabel, 'Таймаут: ' + num('requestsTimeout', 30) + ' с'),
      summaryItem('Telegram', mode === 'web' ? 'Выключен' : txt('telegramToken') ? 'Новый токен' : 'Токен без изменений', mode !== 'web' ? 'Чат: ' + (txt('chatId') || 'не задан') : ''),
      summaryItem('Автоматизация', modules.length ? modules.join(', ') : 'Нет активных модулей'),
      summaryItem('Уведомления', chk('notificationsEnabled') ? events + ' из 9 событий' : 'Выключены'),
      summaryItem('Хранилище', val('storageBackend') === 'sqlite' ? 'SQLite WAL' : 'JSON-файлы', 'Журналы: ' + val('logFormat')),
      summaryItem('Веб-панель', chk('webEnabled') ? (txt('webHost') || '127.0.0.1') + ':' + num('webPort', 8787) : 'Выключена')
    );
  }

  /* ---------------- валидация ---------------- */
  function syncFieldError(field) {
    const error = field.dataset?.error;
    if (!error || !field.validity) return;
    const invalid = !field.validity.valid;
    if (invalid === (field.getAttribute('aria-invalid') === 'true')) return;
    const ids = (field.getAttribute('aria-describedby') || '').split(' ').filter(id => id && id !== error);
    if (invalid) {
      field.setAttribute('aria-invalid', 'true');
      ids.push(error);
    } else field.removeAttribute('aria-invalid');
    if (ids.length) field.setAttribute('aria-describedby', ids.join(' '));
    else field.removeAttribute('aria-describedby');
  }

  form.addEventListener('input', event => {
    if (event.target.getAttribute('aria-invalid') === 'true') syncFieldError(event.target);
  });

  function isConditionallyHidden(field) {
    for (let node = field.parentElement; node && !node.matches('.panel'); node = node.parentElement) {
      if (node.hidden) return true;
    }
    return false;
  }

  function focusInvalid(container) {
    const field = [...container.querySelectorAll(':invalid')].find(node => node.validity && !isConditionallyHidden(node));
    if (!field) return false;
    const panel = field.closest('.panel');
    if (panel) goToStep(Number(panel.dataset.step), false);
    for (let details = field.closest('details'); details; details = details.parentElement.closest('details')) {
      details.open = true;
    }
    syncFieldError(field);
    field.focus();
    return true;
  }

  function advance() {
    if (!focusInvalid(panels[current])) goToStep(adjacentStep(1), true);
  }

  /* ---------------- сохранение ---------------- */
  /* Порядок совпадает с порядком цепочки адаптера; «direct» — всегда последний рубеж. */
  const ANTIBOT_PROVIDERS = ['curl-cffi', 'browser', 'flaresolverr', 'direct'];
  function collectAntibotProviders() {
    return ANTIBOT_PROVIDERS.filter(function (name) {
      if (name === 'curl-cffi') return chk('antibotProviderCurlCffi');
      if (name === 'browser') return chk('antibotProviderBrowser');
      if (name === 'flaresolverr') return chk('antibotProviderFlareSolverr');
      return true;
    });
  }

  function collectAntibotInput() {
    return {
      enabled: chk('antibotEnabled'),
      mode: val('antibotMode'),
      impersonate: txt('antibotImpersonate'),
      python: txt('antibotPython'),
      port: num('antibotPort', 0),
      providers: collectAntibotProviders(),
      maxAttempts: num('antibotMaxAttempts', 0),
      browser: {
        enabled: chk('antibotProviderBrowser'),
        chrome: txt('antibotBrowserChrome')
      },
      flaresolverr: {
        enabled: chk('antibotProviderFlareSolverr'),
        url: txt('antibotFlareSolverrUrl')
      }
    };
  }

  function collectInput() {
    var mode = radio('controlMode') || 'web';
    var trusted = txt('trustedPlugins').split(NL).map(function (line) { return line.trim(); }).filter(Boolean);
    return {
      profile: txt('profile') || 'default',
      preset: radio('preset') || 'quick',
      controlMode: mode,
      telegramEnabled: mode !== 'web',
      telegramToken: txt('telegramToken') || undefined,
      telegramApiUrl: txt('telegramApiUrl'),
      telegramProxy: txt('telegramProxy'),
      telegramBotPassword: txt('botPassword') || undefined,
      telegramChatId: txt('chatId'),
      playerokCookies: txt('playerokCookies') || undefined,
      playerokProxy: txt('playerokProxy'),
      requestsTimeout: num('requestsTimeout', 30),
      antibot: collectAntibotInput(),
      watermarkEnabled: chk('watermarkEnabled'),
      watermarkValue: txt('watermarkValue'),
      readChat: chk('readChat'),
      autoRestoreSold: chk('autoRestoreSold'),
      autoRestoreExpired: chk('autoRestoreExpired'),
      autoRestoreRecreate: chk('autoRestoreRecreate'),
      autoRestorePublishStatus: val('autoRestorePublishStatus'),
      autoRestoreAll: chk('autoRestoreAll'),
      autoRestoreFree: chk('autoRestoreFree'),
      autoRestorePremium: chk('autoRestorePremium'),
      autoCompleteEnabled: chk('autoCompleteEnabled'),
      autoCompleteAll: chk('autoCompleteAll'),
      autoBumpEnabled: chk('autoBumpEnabled'),
      autoBumpMode: val('autoBumpMode'),
      autoBumpInterval: num('autoBumpInterval', 3600),
      autoBumpPosition: num('autoBumpPosition', 10),
      autoBumpCooldown: num('autoBumpCooldown', 600),
      autoBumpCheckInterval: num('autoBumpCheckInterval', 120),
      autoBumpAll: chk('autoBumpAll'),
      autoBumpNight: {
        enabled: chk('autoBumpNightEnabled'),
        interval: num('autoBumpNightInterval', 14400),
        position: num('autoBumpNightPosition', 25),
        time_from: txt('autoBumpNightFrom') || '23:00',
        time_to: txt('autoBumpNightTo') || '08:00'
      },
      autoWithdrawalEnabled: chk('withdrawalEnabled'),
      autoWithdrawalInterval: num('withdrawalInterval', 86400),
      autoWithdrawalCredentialsType: val('withdrawalType'),
      autoWithdrawalCardId: txt('withdrawalCardId'),
      autoWithdrawalSbpBankId: txt('withdrawalSbpBankId'),
      autoWithdrawalSbpPhoneNumber: txt('withdrawalSbpPhone'),
      autoWithdrawalUsdtAddress: txt('withdrawalUsdtAddress'),
      blacklistAutoRefund: chk('blacklistAutoRefund'),
      notificationsEnabled: chk('notificationsEnabled'),
      notificationEvents: {
        new_user_message: chk('notifNewUserMessage'),
        new_system_message: chk('notifNewSystemMessage'),
        new_deal: chk('notifNewDeal'),
        new_review: chk('notifNewReview'),
        new_problem: chk('notifNewProblem'),
        deal_status_changed: chk('notifDealStatusChanged'),
        item_restored: chk('notifItemRestored'),
        item_bumped: chk('notifItemBumped'),
        withdrawal_requested: chk('notifWithdrawalRequested')
      },
      updatesAutoUpdate: chk('autoUpdate'),
      updatesNotify: chk('updateNotify'),
      logFormat: val('logFormat'),
      logsMaxFileSize: num('logsMaxFileSize', 512),
      storageBackend: val('storageBackend'),
      strictPluginIntegrity: chk('strictPluginIntegrity'),
      trustedPlugins: trusted,
      webEnabled: chk('webEnabled'),
      webHost: txt('webHost') || '127.0.0.1',
      webPort: num('webPort', 8787),
      webToken: txt('webToken') || undefined,
      webSecureCookie: chk('webSecureCookie')
    };
  }

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (saving || saved) return;
    if (current !== lastStep) {
      advance();
      return;
    }
    if (focusInvalid(form)) return;

    const button = el('save-btn');
    const label = el('save-label');
    const banner = el('save-status');
    const input = collectInput();
    saving = true;
    button.disabled = true;
    el('prev-btn').disabled = true;
    navButtons.forEach(nav => { nav.disabled = true; });
    label.textContent = 'Сохраняем…';
    banner.replaceChildren();
    try {
      const result = await postJson('/api/save', { csrfToken: CSRF, input });
      const data = result.data || {};
      if (!result.ok || !data.ok) {
        renderBanner(banner, 'err', 'Не удалось сохранить настройки', data.error || ('HTTP ' + result.status));
        return;
      }
      const resultProfile = data.result.profile;
      const next = ['Запуск: pkh start' + (resultProfile !== 'default' ? ' --profile ' + resultProfile : '')];
      if (input.telegramEnabled) next.push('Telegram: /start owner_' + data.result.ownerCode);
      renderBanner(banner, 'ok', 'Настройки сохранены', 'Профиль: ' + resultProfile, next);
      saved = true;
    } catch (error) {
      renderBanner(banner, 'err', 'Ошибка сохранения', String(error && error.message ? error.message : error));
    } finally {
      saving = false;
      label.textContent = saved ? 'Сохранено' : 'Сохранить настройки';
      if (!saved) {
        button.disabled = false;
        el('prev-btn').disabled = false;
        navButtons.forEach(nav => { nav.disabled = false; });
      }
      banner.scrollIntoView({ block: 'nearest' });
    }
  });

  /* ---------------- запуск ---------------- */
  function syncAll() {
    syncMode();
    syncAntibot();
    syncBump();
    syncWithdrawal();
    syncNotifications();
    syncWatermark();
  }

  syncAll();
  panels.forEach((panel, index) => setShown(panel, index === 0));
  syncStepControls();
  el('save-btn').disabled = false;
  setShown(el('step-actions'), true);
  document.documentElement.classList.add('setup-ready');
})();
`;
}
