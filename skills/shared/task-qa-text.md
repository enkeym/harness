# Task and QA text

- Start with the goal. Use `Логика работы:` for rules and actions and
  `Ожидаемый результат:` for the observable outcome. Omit empty sections.
- Write new requirements in the infinitive and completed changes in the
  past tense. Use interface labels, relevant roles and natural sentences
  without arrows or long dash separators.
- Preserve the requirements of an existing card. Put only confirmed related
  work beyond those requirements in one `Дополнительно:` section. Reuse
  that section and omit repeated changes. Describe the full scope of a new
  card or a card without requirements directly. Keep independent fixes separate.
- `Проверить:` uses one scenario per behaviour: state prerequisites if
  needed, give concrete actions, then `Ожидаемый результат:` with what the
  tester sees. Include a relevant failure or boundary case when warranted.
- Keep visible errors and relevant requests or HTTP statuses verifiable in
  DevTools. Put engineering evidence in the delivery report: no files, lines,
  functions, variables, CSS tokens, refactors or test runs in task or QA text.

```text
Проверить:
В комнате с историей целей откройте таймлайн и нажмите «Play».
Ожидаемый результат: цели на карте обновляются по времени на таймлайне.
```
