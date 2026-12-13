# Модель compaction и handoff — 2026-12-13

Цель: ручной `/handoff` и автосжатие выполняются на
`OPENCODE_DEFAULT_MODEL` с вариантом `low`; если модель по умолчанию не
задана или недоступна, используется модель текущей сессии без ошибки.

Контекст: после `4a2d9d2` скрытый агент `compaction` не имел `model` и
наследовал модель сессии. В `ses_d9029cfccffeJMa45dodNWpJ9e` из-за этого
сжатие прошло на `openai/gpt-6.2-sol#medium`.

- `opencode/subagent-routing.mjs:configureCompactionAgent` разрешает
  `OPENCODE_DEFAULT_MODEL` по каталогу моделей и назначает `compaction`
  вариант `low`. Если модель не разрешена, `model` удаляется: агент
  наследует модель текущей сессии (фолбек).
- `opencode/harness.js` применяет привязку в том же `agent.transform`, что и
  профили субагентов, и повторяет её после `model.updated`.
- `opencode/tui.js` при отсутствии модели по умолчанию открывает окно выбора
  с пояснением, что модель нужна для субагентов и compaction/handoff.
  Выбор «Модель текущей сессии» и отмена окна оставляют фолбек без
  сохранения и без предупреждения об ошибке.
- Строгий запрет менять модель, вариант или снимать привязку без вопроса
  пользователю записан в `docs/links/configuration.md`.
- `ai-hooks/test/test-opencode-model-default.mjs` проверяет привязку low,
  откат без варианта и удаление модели при отсутствии или недоступности
  ссылки. `ai-hooks/test/test-opencode-tui-cost.mjs` проверяет отмену окна и
  явный выбор модели сессии.

## Статические проверки

| Проверка | Результат |
| --- | --- |
| `node --test ai-hooks/test/test-opencode-model-default.mjs ai-hooks/test/test-opencode-tui-cost.mjs ai-hooks/test/test-opencode-compaction.mjs` | 36 прошли, 0 ошибок |
| `node --test --test-name-pattern="installed OpenCode routes subagent effort" ai-hooks/test/test-opencode-installed.mjs` | 28 прошли, 0 ошибок |
| `node --test --test-name-pattern="native compaction and manual handoff" ai-hooks/test/test-opencode-installed.mjs` | 1 прошёл, 0 ошибок |
| `node --check opencode/harness.js`, `opencode/subagent-routing.mjs`, `opencode/tui.js` | синтаксис в порядке |
| `git diff --check` | замечаний нет |
| `opencode debug agents --standalone` с `OPENCODE_DEFAULT_MODEL` | у `compaction` модель `opencode-go/deepseek-v4.1-flash`, вариант `low` |
| `opencode debug agents --standalone` с пустым `HARNESS_ENV_FILE` | у `compaction` модель `null`, то есть наследуется модель сессии |

## PENDING — живая проверка

В новой сессии с моделью, отличной от модели по умолчанию, выполнить
`/handoff` и проверить событие `compaction`: `model` должен быть
`opencode-go/deepseek-v4.1-flash`, `variant` — `low`. Повторить для
автосжатия при достижении порога контекста. Отдельно проверить окно выбора
при отсутствии `OPENCODE_DEFAULT_MODEL`: отмена и выбор модели сессии не
дают ошибки, а `/handoff` проходит на модели сессии.

Промпт для повторной проверки: «Начни сессию на `openai/gpt-6.2-sol#medium`,
выполни `/handoff` и покажи модель события compaction». Контроль:
«Дождись автосжатия и покажи модель события compaction».
