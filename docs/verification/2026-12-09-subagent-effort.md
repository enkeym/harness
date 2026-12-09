# 2026-12-09 — Effort и модель субагентов

База: 02d19a7a1aa7bebf5cf0d2ca7bc3adb1b5ce1db9. Убрана обязательность high в независимом review. Runtime выбирает модель из OPENCODE_DEFAULT_MODEL или модели родительской сессии, variant из профиля. Явно заданная недоступная модель вызывает ошибку. Переиспользование только прямого дочернего профиля сохраняет модель; смена effort требует нового child. Статистика содержит запрошенный профиль и наблюдаемый variant (несовпадение не доказывает причину fallback). На новом ходе ребёнка очищается список ранее загруженных skills для подсказки компактации; исходные сообщения не удаляются.

| ID | Критерий | Live |
| --- | --- | --- |
| SE-01 | Все шесть профилей на default model; override не меняет модель | PENDING |
| SE-02 | Без default наследуется parent model, но не effort | PENDING |
| SE-03 | Недоступный default ошибка; max→high→low только в каталоге | PENDING |
| SE-04 | Повторный child сохраняет модель/effort; смена профиля и чужой child отклоняются | PENDING |
| SE-05 | Review выбирает effort по риску; permissions и независимость сохранены | PENDING |
| SE-06 | Наблюдения различают requested и actual; повторный child не раздувает resume hints | PENDING |

Проверки: node --test ai-hooks/test/test-opencode-model-default.mjs ai-hooks/test/test-opencode-loop-guard.mjs ai-hooks/test/test-opencode-observations.mjs; node --test ai-hooks/test/test-opencode.mjs; ./install.sh --check. Установленный OpenCode недоступен.

Промпт проверки: прочитай журнал и проверь SE-01–SE-06 на фактическом каталоге GPT и обычной модели. Сравни fresh launches при заданном и отсутствующем default, parent variant high/low, повторный child после смены parent model, недоступный default, отсутствие max и независимые проверки разных рисков. Сверь session/assistant/wire variant, permissions, две компактации и статистику. Не подсказывай модели нужный effort в естественных сценариях. Обнови доказательства и статусы по README.

Статическая/изолированная проверка: 38 assertions в V8 на функциях кандидата с подставным каталогом и session API. Проверены все шесть профилей в обоих режимах, override, сохранение child, ограничения reuse, явная ошибка, fallback и наблюдаемый variant. Добавлены тесты Node и расширен существующий wire fixture для default set/unset; установленные Node suites и фактический провайдер не запускались. Понижение effort показывает уведомление на основании каталога, а наблюдения не приписывают причину неизвестному несовпадению.
