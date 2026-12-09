# 2026-12-09 — Упрощение общих инструкций

База: fd604c48da20cc00466a526e03436a3f146f23c9. Цель: уменьшить активные инструкции, устранить повторные
процедуры и противоречия без новых контроллеров, hooks, лимитов размера или
состояния. Skill-authoring требует заменить/объединить правило до добавления,
сравнивать общий объём и объяснять необходимый рост.

Изменения: core — маршрутизация и общие обязательства; code-rules — стандарты;
tokensave-routing — MCP-контракты; task-brief — решения/приёмка; handoff —
контекст; test-conventions — TDD; stack skills — только специфика. Исправлены
устаревший шаг Python и полный pytest без запроса; неявное создание impact map
заменено записью доказательства до явного создания, существующие карты
обновляются только при разрешённых правках. Сохранены review scope, MR/Gantus,
permissions, cache/runtime и имена инструментов. Тест доставки обновляется
под перенос проверки status в routing; сама проверка status сохранена.

| ID | Критерий | Live |
| --- | --- | --- |
| IS-01 | Авторинг заменяет повторяющееся правило, не раздувает весь набор | PENDING |
| IS-02 | Обычная разработка, TDD, pre-edit Impact, post-Green и commit сохраняют порядок и требования | PENDING |
| IS-03 | Python focused pytest; полный только по core | PENDING |
| IS-04 | MCP exact/native, status/root, schema retry, denied fallback, stale graph и RAG-only соблюдены | PENDING |
| IS-05 | Managed brief, acceptance, native compaction, cache и completion без потери состояния | PENDING |
| IS-06 | React/Nest/Next/Python соблюдают общие и стековые правила, review сохраняет глубину | PENDING |
| IS-07 | Impact map не создаётся в обычном review/implementation; явный seed и authorized update работают | PENDING |
| IS-08 | Доставка core/skills, catalog и installer; нет роста активных токенов при одинаковой задаче | PENDING |

Сценарии: обычная локальная правка; изменение общего контракта с косвенным
consumer; Python bugfix; точный поиск без MCP, graph/RAG и отказ инструмента;
сложная задача с компактацией; явная правка инструкции с дублирующим
требованием; обычный Impact без карты и явный /impact-map; review ветки/MR.
Сравнить наблюдаемые вызовы, качество и токены на одинаковых задачах.

```bash
./install.sh --check
node --test --test-concurrency=1 ai-hooks/test/test-skill-catalog.mjs ai-hooks/test/test-skill-context.mjs ai-hooks/test/test-retrieval-routing.mjs ai-hooks/test/test-evidence-cache.mjs
node --test --test-concurrency=1 ai-hooks/test/test-opencode.mjs
```

## Промпт проверяющей модели

Прочитай docs/verification/README.md и эту запись. Зафиксируй ревизию,
effective config, версии, модель/effort. Выполни профильные проверки и
естественные задания из сценариев без подсказки имён инструментов.
Сопоставь реальную доставку и parent/child tool results с IS-01—IS-08;
проверь Red/Green, независимое ревью, права, scope и отсутствие повторной
загрузки инструкций. Сравни размер активного контекста и фактическую
стоимость, не принимай размер файлов за токены. Обнови статусы по README
с доказательствами, не подтверждай live по статике или самоотчёту.

## Наблюдения

Статический аудит через GitHub; установленный клиент и независимая живая
модель недоступны. Все live-критерии PENDING.

Повторная статическая сверка: проверены владельцы MCP-протокола и completion, pre-edit Impact, post-Green, политика полного прогона, доставка routing и правила авторинга (8 проверок условий прошли). Уточнена граница авторизации новых зависимостей между code-rules и review-standards. Полный runtime не запускался.

Финальная статическая проверка: ссылки на файлы всех 20 изменённых Markdown-файлов и имена изменённых скиллов разрешаются; проверены текстовые условия действующих тестов доставки (глобальный system, SessionStart и перенос MCP status/root в routing). 18 файлов инструкций: 94 774 → 72 496 байт; два общих файла OpenCode: 13 250 → 7 692 байта. Это статическая сверка исходников, не запуск Node/OpenCode suite и не измерение токенов. Изменены два существующих тестовых файла; новых runtime-механизмов нет. Live IS-01—IS-08 остаются PENDING.
