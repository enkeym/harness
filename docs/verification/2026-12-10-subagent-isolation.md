# 2026-12-10 — Изоляция субагентов и устранение повторных проверок

База: c2a184fa290f70ad44ee3128c28dcc642a3d04d5. Цель: устранить подтверждённые проблемы параллельной работы, авторизации и повторных проверок, не потеряв независимое покрытие.

- LoopGuard: нет глобального fallback sessionID; неизвестные события не меняют состояние соседней сессии. Ошибочные skill не считаются загруженными; DSML notice сбрасывается между ходами. Short review reminder только координатору. Индексированный диапазон не сравнивается с текущим worktree.
- Parent permissions: идемпотентное применение правил, явные ask/deny сохраняют приоритет.
- Brief: coordinator owns transition; worker launch запрещён в managed planning; edits потомков проверяют фазу предков. Нативные ограничения сохраняются; это не полный sandbox для произвольных shell/execute программ.
- Instructions: один coordinator short pass, worker отдаёт focused evidence; reuse только при совпадении assignment/profile/pinned inputs; empty/failed result — gap, один адресный follow-up. Независимость, coverage, severity и TDD не удалены.

| ID | Критерий | Live |
| --- | --- | --- |
| SI-01 | Параллельные события с отсутствующим ID не смешивают состояние | PENDING |
| SI-02 | Parent ask/deny не переопределяются; reload не раздувает permissions | PENDING |
| SI-03 | Planning blocks worker launch/edit, Explore продолжает работу | PENDING |
| SI-04 | Worker focused check, coordinator one short pass, independent coverage retained | PENDING |
| SI-05 | Пустой child не засчитывается как coverage; повторный child только matching inputs | PENDING |
| SI-06 | Pinned graph не сравнивается с чужим worktree; cache revision identity требует дополнительной проверки | PENDING |
| SI-07 | Effective GPT catalog max, actual wire variant, повтор schema errors и cache freshness | PENDING |

Команды: node --test ai-hooks/test/test-opencode-model-default.mjs ai-hooks/test/test-opencode-loop-guard.mjs ai-hooks/test/test-brief.mjs; node --test ai-hooks/test/test-evidence-cache.mjs ai-hooks/test/test-opencode.mjs; ./install.sh --check.

Промпт: проверь SI-01–SI-07 по реальному effective config и сессиям. Два параллельных Explore, General в planning/implementation, failed/empty reviewer, повтор child на том же SHA и после смены SHA, два compaction, explicit deny/ask, reload, MR/index/worktree. Проверь независимое покрытие без повторного полного review, фактические модели/effort и tool results. Не считай правила техническим доказательством. Запиши остаточные пробелы по README.

Дополнение: родительский worktree cache автоматически не копируется Explore; восстановленные диапазоны явно обозначены как worktree-only. Пустой child выдаёт одно уведомление без автозапуска; доставка результата координатору остаётся нативной. Полная snapshot identity и обновление cache по изменённому SHA не реализованы: требуется явная поддержка pinned revision в наблюдаемых сообщениях. Max оставлен по фактическому каталогу: не добавляем неподтверждённый provider variant. Изолированно проверены 7 условий permissions/планирования; это не штатный Node suite.

Повторная изолированная проверка: ещё 5 assertions (изоляция неизвестных событий, отсутствие повторного short review у child, сохранение напоминания root и одно уведомление empty child). Всего 12 assertions на подставных API. Уточнено сохранение порядка несвязанных permission rules; при одинаковом missing key распознаются разные формулировки schema error. Маркер worktree-only выводится один раз на restore, не на каждый диапазон. Полный runtime не запускался. Не подтверждена идентичность всех системных инструкций в фактических provider requests; не обещается полное отсутствие повторов.
