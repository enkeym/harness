# Переименование Autopilot в `agent` и справочник команд

## Цель

Переименовать каталог `autopilot/` в `agent/`, чтобы имя совпадало с
установленной командой `agent`, и оставить в каталоге полную инструкцию по
командам. Публикация — коммит и push в `main`.

## Контекст

- Профиль `web_groza` реальный: Gantus `http://10.13.35.2:3100`, доска 827,
  GitLab `https://git.stormapi.su/jungerschaft/web_groza.git`.
- Runtime-каталоги `~/.config/harness/autopilot/` и
  `~/.local/state/harness/autopilot/` не переименовывались, чтобы существующие
  профили, HOME контейнеров и state продолжили работать.
- Секреты не выводились и не коммитились.

## Изменения

- `git mv autopilot agent`; обновлены импорты, тестовые фикстуры, workflows,
  `bin/autopilot`, Dockerfile, compose, entrypoint и пути внутри образа
  (`/opt/harness/agent/...`).
- `agent/COMMANDS.md` — полный справочник команд `agent`; ссылка добавлена в
  `agent/README.md` и корневой `README.md`.
- Профиль `web_groza`: добавлен `GITLAB_USER_ID=43`, включён `enabled=true`.
- Попутно исправлены askpass/host-binding и сеть writer-контейнеров из
  предыдущего этапа (входят в этот же коммит).

## Статическая проверка

- `node --check` для всех `agent/**/*.mjs`, `bash -n` для обёрток,
  `git diff --check` — успешно.
- `node --test agent/test/{cli-docker,publish-writes,ownership,workspaces,git-auth,docker-network,profiles,host-writer,writer-launcher,agent-process}.test.mjs`
  — 169/169 PASS.
- `node --test agent/test/{session-controller,session-lifecycle,poll-controller}.test.mjs`
  — PASS после обновления тестового git-враппера под
  `-c credential.helper=`.
- `docker build -f agent/docker/Dockerfile -t harness-autopilot:local .` —
  успешно; временный профиль с собственными credentials: `agent doctor` →
  `{"ok":true,"board":"827",...,"gitlabUser":43}`, сеть профиля MTU 1240.
- Реальный `agent doctor web_groza` → `ok:true`.

## Живые критерии (PENDING)

- Реальный запуск задач: в колонке 142 «К выполнению» 0 карточек, назначенных
  пользователю (2 без assignee, 5 на других); все 7 — P1 и удерживаются
  `AUTOPILOT_MANUAL_PRIORITIES=P0,P1`.
- Нет `~/.config/harness/autopilot/web_groza.writer.env` — Build/writer не
  запустится до добавления провайдерских credentials.
- Стендовые AC-02/AC-03 (независимый источник D04, раздельные роли
  Build/publisher) остаются заблокированы отсутствием стенда.

## Повторяемая проверка

    agent doctor web_groza
    agent status web_groza --json
    node --test agent/test/cli-docker.test.mjs agent/test/poll-controller.test.mjs
    docker build -f agent/docker/Dockerfile --build-arg BASE_IMAGE=harness-parity-base:local -t harness-autopilot:local .
