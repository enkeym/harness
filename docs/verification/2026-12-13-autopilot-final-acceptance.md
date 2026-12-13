# Autopilot: финальная приёмка — 2026-12-13

Цель: проверить полноту приёмки и конечность Build на синтетических заданиях без подключения Gantus. Сценарий: точный вывод `12 m` и отсутствие горизонтального переполнения на `375×600`.

## Изменения и наблюдения

- Простая задача использует один выбранный `EV`; материальная работа замораживает отдельные `AC`. Независимое ревью получает исходный snapshot и привязывается к требованиям, циклу, ревизии, финальному SHA и receipts. Закрытие плана не инвалидирует то же ревью. Семантическую полноту проверяет reviewer; exit code и данные MCP сами её не доказывают.
- `test-brief.mjs`: `13 m` и `12 cm` отклоняются, `12 m` проходит; чтение, ручная отметка и результат из обёртки сами не закрывают критерий. Регистр ID, проза и литералы обработаны раздельно. При изменении входа переоткрывается затронутая проверка, сохранённый результат читается без повтора.
- `readiness-evidence.test.mjs`, `readiness-review.test.mjs` и `session-controller.test.mjs`: неполная tracked-приёмка, Docker snapshot без блока приёмки и чужой/устаревший результат отклоняются. Изменение входа проверки после readiness отклоняется даже при чистом Git checkout. `noChange` требует тех же receipts и ограничен feedback с предыдущей публикацией (сверено по `runtime.mjs` и `autopilot.mjs`).
- `session-lifecycle.test.mjs`, `agent-process.test.mjs` и `test-opencode-loop-guard.mjs`: проверены неизменные, циклические и всегда новые отпечатки, новая ревизия, завершённый ход и компакция. Лимит Build — `3 × attempts` на ревизию, ранняя остановка сохраняется.
- Docker-образ с OpenCode 2.5.1 и Chromium собран. До правки штатный вызов `browser_tabs` завершался `Chromium sandboxing failed: No usable sandbox!`. По разрешению пользователя штатный headless proxy запускает Chromium с `--no-sandbox` только в writer. Smoke обновлённого proxy с non-root UID, read-only rootfs, `--network none`, `--cap-drop ALL`, `no-new-privileges` прошёл: OpenCode V2 зарегистрировал `FAILED` при 420 px, `VERIFIED` при 375 px и отклонил ошибку `browser_evaluate`. Также прошли запросы списка вкладок, консоли и сети, закрытие браузера. Тесты регистрации MCP и обычного extension-режима прошли.
- На чистом writer установщик зарегистрировал `tokensave`, `ragsave`, `playwright` и установил инструкции и skills. В диагностическом checkout не было индексов, в базовом образе — бинарника TokenSave, а в отдельном HOME — RAGSave venv. Живые запросы TokenSave/RAGSave на профиле не подтверждены.

## PENDING

- Контроллер проверяет структуру и согласованность артефактов в доступном writer каталоге. При прямой записи согласованной пары файлов процессом writer происхождение результата от `autopilot_ready` не подтверждено; для этого нужна отдельная граница доверия. Штатный вызов инструмента проверяет нативные receipts и независимое ревью.
- Живые Gantus, GitLab, CI и фактическая публикация не проверялись.

## Запрос для повторной проверки

> На контролируемом Linux-хосте собери `autopilot/docker/Dockerfile` с закреплённым OpenCode V2. Запусти только установочную проверку `installed OpenCode records headless Playwright measurements under writer isolation` из `ai-hooks/test/test-opencode-installed.mjs` в контейнере без сети, с read-only rootfs, non-root UID, без capabilities и с `no-new-privileges`. Подтверди `FAILED` для 420 px, `VERIFIED` для 375 px, отказ для ошибки evaluate и закрытие браузера. Если Chromium не стартовал, запиши точный блокер. Не подключай Gantus или GitLab.
