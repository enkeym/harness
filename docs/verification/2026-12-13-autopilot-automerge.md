# Авто-мёрж публикации Autopilot — 2026-12-13

Цель: добавить в профиль Autopilot явный boolean-флаг `autoMerge` и выполнять
merge MR после подтверждённой публикации в review. По умолчанию флаг выключен:
publisher только создаёт MR, публикует QA и переносит карточку в review.

Контекст: доверенный publisher (`autopilot/publish-writes.mjs`) остаётся
неподключённым к live-циклу (D05), поэтому проверка относится к контракту
модуля публикации, конфигурации и reconciliation. Заблокированный live-цикл
этим изменением не разблокируется.

## Изменения

- `autopilot init` создаёт JSON с `"autoMerge": false`
  (`autopilot/config.example.json`).
- `autopilot/project.mjs` принимает только boolean `autoMerge`, значение по
  умолчанию — `false`.
- `autopilot/publish-writes.mjs`:
  - до первой записи проверяет уровень доступа профильного GitLab-пользователя
    (`Developer` = 30 и выше) из `permissions` проекта; при недостатке прав
    публикация останавливается до push/MR;
  - после MR, QA и переноса карточки в review при `autoMerge=true` выполняет
    `PUT merge_requests/:iid/merge` с закреплённым SHA;
  - известные отказы GitLab (401/403/405/409/422) остаются определёнными,
    сетевой или неподтверждённый результат помечается `ambiguous`;
  - результат публикации содержит `merged` (`disabled`/`existing`/`merged`).
- `autopilot/session-policy.mjs` и `autopilot/runtime.mjs` не принимают
  открытый MR как завершённую публикацию при включённом `autoMerge`.
- README и критерий E06 в `REMARKS.md` описывают opt-in merge и краевые случаи.

## Проверки

| Проверка | Результат |
| --- | --- |
| Red: новые тесты `autoMerge` в `publish-writes`, `profiles`, `cli-docker` до правки | Тесты падали: поля `autoMerge` нет в конфиге, merge не вызывается, `init` не пишет флаг |
| `node --test autopilot/test/publish-writes.test.mjs autopilot/test/profiles.test.mjs autopilot/test/session-lifecycle.test.mjs` | 61 тест прошёл |
| `node --test --test-name-pattern='init creates two private checkout profiles' autopilot/test/cli-docker.test.mjs` | `init` пишет `"autoMerge": false` |
| `node --test --test-concurrency=2 autopilot/test/*.test.mjs` | 211 тестов прошли, 0 ошибок |
| `node --check` для изменённых `.mjs` | Код 0 |
| `git diff --check` | Без замечаний |

Проверенные краевые случаи:

- `autoMerge` отсутствует или `false` — merge не вызывается;
- строка `"true"` вместо boolean отклоняется при загрузке профиля;
- доступ ниже Developer — ошибка до `stage`/push/MR, карточка не меняется;
- неизвестные `permissions` (например, администратор) не дают ложного отказа:
  preflight пропускается, окончательное решение принимает сам merge;
- определённый отказ merge не помечается `ambiguous`, сетевой — помечается;
- merge подтверждается только при `state=merged` и точном published SHA;
- уже слитый MR при reconciliation принимается, открытый при `autoMerge=true` —
  нет.

Независимый read-only обзор подтвердил последовательность «MR → QA → карточка в
review → merge» и классификацию определённого/неопределённого отказа. По его
замечаниям уточнено: preflight проверяет только уровень членства, ограничения
защищённой ветки и approvals решает сам merge; при неизвестных `permissions`
проверка не блокирует; сообщения об отказе merge и о незавершённом merge при
сверке теперь называют восстановление — слить вручную или отключить `autoMerge`.

## PENDING: живая проверка

D05 не подключён, поэтому реальный push/MR/merge не выполнялся. На стенде с
GitLab-проектом и профилем без права merge:

1. `autoMerge=true`, у пользователя Reporter/Guest — публикация должна
   остановиться до MR с сообщением про Developer/merge rights.
2. `autoMerge=true`, у пользователя Developer и зелёный pipeline — MR должен
   слиться после переноса карточки в review.
3. `autoMerge=true`, pipeline/approvals/конфликт блокируют merge — MR остаётся
   открытым, задача блокируется с причиной. После устранения причины слить MR
   вручную или отключить `autoMerge`; сверка должна снять блокировку и не
   повторять push/MR вслепую.
4. `autoMerge=false` — MR остаётся открытым, карточка в review.

Промпт для повторной проверки: «Проверь opt-in autoMerge Autopilot на одном
реальном GitLab-проекте: сначала профиль без merge-прав с `autoMerge=true`
(ожидается ошибка до MR), затем Developer с зелёным pipeline (ожидается merged
MR после review), затем заблокированный merge и `autoMerge=false`. Не выводи
токены и не выполняй force push».
