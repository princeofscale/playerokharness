import { VERSION, type BotConfig } from '@pkh/core';
import { renderWebHeader, WEB_THEME_INIT, WEB_UI_CSS } from '@pkh/plugin-web';
import { type ControlMode } from './presets.js';
import { renderSetupClient } from './web-setup-client.js';
import { escapeHtml } from './web-setup-html.js';
import { icon, renderIconSprite } from './web-setup-icons.js';
import { renderSetupPanels } from './web-setup-markup.js';
import { SETUP_STYLES } from './web-setup-styles.js';

export { escapeHtml } from './web-setup-html.js';

export interface WebSetupRenderInput {
  config: BotConfig;
  activeProfile: string;
  profiles: string[];
  csrfToken: string;
  nonce: string;
}

/** The active interfaces determine the control mode. */
export function inferControlMode(cfg: BotConfig): ControlMode {
  if (cfg.web.enabled && cfg.telegram.enabled) return 'both';
  if (!cfg.web.enabled && cfg.telegram.enabled) return 'telegram';
  return 'web';
}

const STEPS = ['Режим работы', 'PlayerOK', 'Telegram', 'Автоматизация', 'Уведомления', 'Система', 'Проверка'] as const;

function renderStepper(controlMode: ControlMode): string {
  return '<nav aria-label="Шаги настройки"><ol class="stepper">' + STEPS.map((title, index) => {
    const optional = index === 2;
    return `<li>
      <button type="button" class="step-nav" data-go-step="${index}" aria-controls="setup-step-${index}"${index === 0 ? ' aria-current="step"' : ''}${optional ? ' id="nav-telegram"' : ''}>
        <span class="step-index" aria-hidden="true">${String(index + 1).padStart(2, '0')}</span>
        <span class="step-name">${title}${optional ? '<small class="step-optional"' + (controlMode === 'web' ? '' : ' hidden') + '>Не используется</small>' : ''}</span>
      </button>
    </li>`;
  }).join('') + '</ol></nav>';
}

/** Self-contained local page: controls need JS, but the form remains readable without it. */
export function renderWebSetupStudio(input: WebSetupRenderInput): string {
  const { config, activeProfile, profiles, csrfToken, nonce } = input;
  const controlMode = inferControlMode(config);
  const nonceAttr = escapeHtml(nonce);
  const panels = renderSetupPanels({ config, activeProfile, profiles, controlMode });

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Мастер настройки — PlayerOK Harness</title>
<script nonce="${nonceAttr}">${WEB_THEME_INIT}
  document.documentElement.classList.add('setup-js');
</script>
<style>${WEB_UI_CSS}${SETUP_STYLES}</style>
</head>
<body>
${renderIconSprite()}
${renderWebHeader('setup')}
<div class="setup-shell">
  <aside class="setup-sidebar">
    <div class="setup-progress">
      <p class="progress-title"><span id="progress-step">Шаг 1 из ${STEPS.length}</span><span id="progress-name">${STEPS[0]}</span></p>
      <progress id="setup-progress" value="1" max="${STEPS.length}" aria-label="Текущий шаг настройки"></progress>
    </div>
    ${renderStepper(controlMode)}
    <p class="setup-version">PlayerOK Harness <span>v${escapeHtml(VERSION)}</span></p>
  </aside>
  <main class="setup-main" id="main-content" tabindex="-1">
    <noscript><p class="callout">JavaScript отключён. Вы можете прочитать параметры, но проверка подключения и сохранение недоступны.</p></noscript>
    <form id="setup-form" method="post" novalidate>
      ${panels}
      <div class="setup-actions" id="step-actions" hidden>
        <button type="button" class="btn btn--ghost" id="prev-btn" hidden>${icon('arrow-left')}Назад</button>
        <button type="button" class="btn btn--primary" id="next-btn"><span id="next-label">Далее: PlayerOK</span>${icon('arrow-right')}</button>
        <button type="submit" class="btn btn--primary" id="save-btn" disabled hidden><span id="save-label">Сохранить настройки</span></button>
      </div>
    </form>
  </main>
</div>
<script nonce="${nonceAttr}">
${renderSetupClient(csrfToken, STEPS)}
</script>
</body>
</html>`;
}
