# Аудит Harness за 13 декабря 2026 года

Ветка: `autopilot`. Исходный HEAD: `554f641e15f74652475a8f540f045ebe7618833e`.
Период: с 00:00 МСК 13 декабря до снимка HEAD (13 исходных коммитов и три исправления предыдущего аудита). В `main` за этот период новых коммитов не обнаружено.

## План и фактическое выполнение

- [x] Сверить историю и CI актуального HEAD.
- [x] Проследить изменения в Autopilot: discovery, claim, Build, ownership, SQLite, execution fence, восстановление Docker writer, publisher, profile storage.
- [x] Проверить изменения общего env: парсер, порядок источников, миграция, установка, uninstall и purge.
- [x] Проверить связанные изменения model routing, compaction/handoff, setup offers, Impact Map, правила ревью и навыки.
- [x] Подготовить точечные исправления и регрессионные сценарии без изменения политики прав и без force-push.
- [x] Сохранить отчёт с ограничениями и командами проверки.
- [x] Успешный CI исходного прохода (`58315b8`): [branch](https://github.com/enkeym/harness/actions/runs/49142071337), [full](https://github.com/enkeym/harness/actions/runs/49142071306).
- [ ] Отдельная live-проверка на Docker-хосте и реальном GitLab после восстановления сервисов; рабочая доска исключена по указанию пользователя.

## История исходных изменений

| SHA | Область |
| --- | --- |
| d20c937 | Изоляция Docker writers, проверка Harness |
| 8d0cb60 | Восстановление незапущенного writer |
| 7760708 | Полный publication intent |
| 839affe | Хранение профилей в checkout |
| 297d753 | Документирование миграции |
| dec60b3 | UI styling skill |
| 76fb0a1 | Единый env и uninstall |
| a9c6db0 | Модель compaction/handoff |
| 2a1c725 | Claim, Build, Publish |
| 42d5e6c | Ручные приоритеты |
| 81ff0cf | Автоматическая миграция env |
| 7dcbf46 | Правила ревью хардкода |
| df8cd3f | Impact Map без индексов |

Предыдущие исправления: `956a128`, `fbaff3e`, `554f641`. Не дублировались.

## Исправления этого аудита

| ID | Дефект и исправление | Регрессионное покрытие |
| --- | --- | --- |
| A01 | Между чтением карточки, деталями и claim мог смениться ownership (включая ABA manual → auto), колонка или приоритет. Проверка версии ownership и атомарный переход через saveAutomatic; повторное чтение актуальной карточки непосредственно перед intent. | poll-controller: смена приоритета, ownership, колонки при чтении деталей; отсутствие PATCH. |
| A02 | Ошибка подтверждающего чтения после push, PUT MR или комментария QA могла потерять признак ambiguous. Ошибки после записи маркируются как неоднозначные с видом операции; последующие записи прекращаются. MR с ещё не обновившимся SHA также не считается однозначным отказом после создания. | publish-writes: потеря подтверждения после push, POST MR, PUT MR, QA. |
| A03 | Незакрытая кавычка в inline-комментарии или экранированная кавычка поглощала следующие строки env. Один сканер для комментариев и определения многострочного значения; незавершённая кавычка отклоняется до миграции. | test-env-migrate: комментарий, escaped quote, незавершённая кавычка и сохранение legacy. |
| A04 | Повторный ключ в одном старом env мигрировал по первому значению, хотя Node и shell используют последнее. Внутри файла сохраняется последнее значение, существующий приоритет между файлами не меняется. | test-env-migrate: повторный ключ. |
| A05 | Два параллельных запроса через один poll-reader перезаписывали pending promise; ранний выход observer мог ждать синхронный дочерний вызов. Перекрывающийся запрос отклоняется; незавершённый запрос останавливается при завершении observer. | poll-reader.test: два запроса и ранний выход, без сетевого доступа. |
| A06 | CI периодически возвращал сетевую ошибку на fake curl; фикстура завершалась, не читая stdin с заголовком. Фикстура теперь вычитывает stdin перед ответом. Это устранение возможной гонки EPIPE, а не исправление реальной сети. | повторный прогон poll-controller в CI. |

Код A01–A06: `2dd198b`. Дополнительный IPC-тест находится в коммите с этим отчётом.

## Свидетельства и границы

- На предыдущем HEAD `554f641` полный набор ai-hooks с установленным OpenCode прошёл: [CI 49141130081](https://github.com/enkeym/harness/actions/runs/49141130081). Следующая стадия Autopilot/Gantus завершилась ошибками poll-controller.
- [CI 49141130127](https://github.com/enkeym/harness/actions/runs/49141130127) также показал ошибку poll-controller. Это предыдущий снимок, не доказательство прохождения новых тестов.
- Анализ выполнен через GitHub API по конкретному HEAD, диффам, связанным исходникам, тестам, журналам CI и имеющимся verification-отчётам. Полное локальное клонирование и запуск Docker здесь не выполнялись; независимое агентское ревью не проводилось. Новые тесты подготовлены, но до CI не считаются зелёными.
- Рабочая доска и реальные изменения в Gantus/GitLab исключены. Тестовые сценарии используют фикстуры. A01 добавляет одно чтение доски в production при фактическом claim; это не изменение периодического опроса.
- Полностью устранить межсервисную гонку чтение → запись без условных операций внешнего API нельзя.
- Изоляция writer, migration profile, compaction и handoff сверены по коду и существующим тестам, но реальные provider turns, Docker daemon и восстановление после потери процесса на рабочем хосте не проверены. Отсутствие других дефектов не доказано.
- D04/D05/E01 из существующего `2026-12-13-autopilot.md` остаются отдельными незакрытыми архитектурными задачами: независимая проверка происхождения evidence, подключение доверенного publisher к штатному runtime, полный цикл до Review. Не ослаблять ограничения ради формального завершения.

## Команды повторной проверки

```bash
node --test autopilot/test/poll-reader.test.mjs autopilot/test/poll-controller.test.mjs autopilot/test/publish-writes.test.mjs
node --test ai-hooks/test/test-env-migrate.mjs
node --test --test-concurrency=2 ai-hooks/test/test-*.mjs
node --test autopilot/test/*.test.mjs skills/gantus/test/*.test.mjs
git diff --check 554f641..HEAD
```

Проверить итог двух workflow для нового HEAD; при ошибке анализировать причину, а не ослаблять assertions. Не выполнять live-операции с доской до восстановления связи.

## Повторный аудит после `0163e27`

Проверен новый opt-in `autoMerge`, затем повторно пройдены границы публикации, worker state, миграция env, Impact Map и запуск Docker. Исправления разделены по дефектам; рабочая доска не использовалась.

| SHA | Исправление и регрессионный сценарий |
| --- | --- |
| `4c12331` | Перед merge повторная сверка IID, SHA, веток, автора, draft, колонки Review, требований, описания и QA. Потеря подтверждения merge — ambiguous. Тесты изменений карточки/MR и потери подтверждения. |
| `1906139` | Дедупликация QA по Gantus user ID, а не GitLab ID. Два теста на несовпадающие идентификаторы. |
| `c3cd71c` | Защита publication от ABA ownership, смены revision, task, proof и intent перед каждой записью. Четыре регрессии. |
| `fb5eeef` | Ошибки старого worker не изменяют состояние нового attempt/cycle или manual ownership; исчерпание retry сохраняет счётчик. Два state-теста. |
| `cf5d4ad` | Атомарная замена env, проверка источника перед backup/unlink, отклонение FIFO и symlink канонического файла. Четыре теста сбоя записи, смены источника и типов файлов. |
| `40b91dd` | `.autopilot` исключён из Impact Map даже при устаревшем индексе; проверены native и indexed результаты. |
| `329fc0e` | Обрезанный поиск и ошибки RAG не маскируются пустым успешным результатом; диагностируются неполные contract searches. Три регрессии. |
| `265d693` | Недопустимый worker.log не останавливает scheduler, освобождается резерв конкретной задачи. Безопасное открытие логов, два теста directory/FIFO. |
| `23a1806` | Временный env-файл при аварии соответствует существующему gitignore `*.bak-*`. |
| `2e44d57` | Конфликт SQLite revision до запуска Docker снимает незапущенный execution fence; тест без обращения к broker. |

### CI по кодовым снимкам

| SHA | Branch tests | Full regression |
| --- | --- | --- |
| `4c12331` | [success](https://github.com/enkeym/harness/actions/runs/49142654699) | [success](https://github.com/enkeym/harness/actions/runs/49142654720) |
| `1906139` | [success](https://github.com/enkeym/harness/actions/runs/49142710738) | [success](https://github.com/enkeym/harness/actions/runs/49142710633) |
| `c3cd71c` | [success](https://github.com/enkeym/harness/actions/runs/49142791056) | [success](https://github.com/enkeym/harness/actions/runs/49142791076) |
| `fb5eeef` | [success](https://github.com/enkeym/harness/actions/runs/49142930867) | [success](https://github.com/enkeym/harness/actions/runs/49142930872) |
| `cf5d4ad` | [success](https://github.com/enkeym/harness/actions/runs/49143113904) | [success](https://github.com/enkeym/harness/actions/runs/49143113902) |
| `40b91dd` | [success](https://github.com/enkeym/harness/actions/runs/49143231916) | [success](https://github.com/enkeym/harness/actions/runs/49143231976) |
| `329fc0e` | [success](https://github.com/enkeym/harness/actions/runs/49143304664) | [success](https://github.com/enkeym/harness/actions/runs/49143304706) |
| `265d693` | [success](https://github.com/enkeym/harness/actions/runs/49143485543) | [success](https://github.com/enkeym/harness/actions/runs/49143485577) |
| `23a1806` | [success](https://github.com/enkeym/harness/actions/runs/49143550178) | [success](https://github.com/enkeym/harness/actions/runs/49143550073) |
| `2e44d57` | [success](https://github.com/enkeym/harness/actions/runs/49143710330) | [in_progress](https://github.com/enkeym/harness/actions/runs/49143710320) |

- [ ] Подтверждение обоих CI для последнего кодового HEAD `2e44d57`.
- [x] Повторная сверка изменений, регрессионные сценарии и раздельные коммиты.
- [ ] D04/D05/E01 остаются открытыми: независимый evidence, штатный trusted publisher, подтверждённый полный live-цикл. Не включать publisher в runtime ради формального зелёного CI.

Границы проверки прежние: GitHub API и CI, без локального полного checkout, реального Docker daemon, внешних записей и live-доски. Зелёный CI подтверждает покрытые сценарии, не математическое отсутствие всех дефектов. Изменения документации после кодового HEAD не изменяют проверенный runtime.
