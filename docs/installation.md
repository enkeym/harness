# Установка harness с нуля

Пошаговая установка для нового пользователя: OpenCode, TokenSave, RAGSave,
skills, hooks и MCP. Модель по умолчанию — **DeepSeek V4.1 Flash из OpenCode Go**.

## Что понадобится

- Linux, macOS или **WSL2 (Ubuntu)**. Нативный Windows не поддерживается.
- Node.js 22.13+, 23.4+ или 24+.
- Python 3 с `venv`, `pip` и поддержкой `sqlite3.enable_load_extension`.
- OpenCode и TokenSave.
- 4–5 ГБ диска: Python-окружение RAG и ONNX-модель (~2.2 ГБ, скачается при
  первом индексе).
- Доступ к провайдеру **OpenCode Go**.

## 1. WSL, если Windows

В PowerShell от администратора:

```powershell
wsl --install -d Ubuntu
```

После перезагрузки все дальнейшие команды выполнять **внутри Ubuntu**, а не в
PowerShell.

## 2. Базовые пакеты и Node.js

```bash
sudo apt update
sudo apt install -y git python3 python3-venv python3-pip curl
```

Node.js удобнее поставить через nvm:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
exec bash
nvm install 24
node -v
```

Проверить поддержку SQLite для RAG:

```bash
python3 -c 'import sqlite3; print(hasattr(sqlite3.Connection, "enable_load_extension"))'
```

Команда должна вывести `True`. Если выводит `False`, нужен другой Python с
расширениями SQLite.

## 3. OpenCode

```bash
curl -fsSL https://opencode.ai/install | bash
# либо: npm i -g opencode-ai
opencode --version
```

Авторизовать провайдера OpenCode Go:

```bash
opencode auth login
```

Выбрать OpenCode Go и завершить вход. Без авторизации модели провайдера не
появятся в списке, и модель по умолчанию не применится.

## 4. TokenSave

```bash
cargo install tokensave
# варианты: brew install aovestdipaperino/tap/tokensave
# или готовый бинарник с GitHub Releases в PATH
tokensave --version
```

## 5. Клонировать harness и установить

```bash
git clone https://github.com/enkeym/harness.git ~/harness
cd ~/harness

./install.sh             # инструкции, skills, hooks, MCP, shell-окружение
./install.sh --venv      # Python-окружение RAG в ~/.rag-mcp
./install.sh --check     # проверить установку
./install.sh --uninstall # убрать интеграции harness, сохранив .env.local
./install.sh --uninstall --purge # убрать интеграции, .env.local и его бэкапы
```

Что делает `install.sh`:

- подключает `AGENTS.md`, skills, плагины и MCP-серверы `tokensave`, `ragsave`,
  `playwright`;
- настраивает `~/.config/harness/bashrc` и ссылку `~/.config/harness/repo`;
- хранит переменные только в `~/harness/.env.local`, шаблон — `~/harness/.env.example`;
- переносит значения из старых `~/.config/harness/env` и env-файлов
  `~/.config/opencode`, удаляя их после резервной копии;
- существующие заменяемые файлы сохраняет в `.bak-*`;
- не меняет авторизацию, sandbox и approval policy OpenCode.

`./install.sh --venv`:

- собирает изолированный Python в `~/.rag-mcp/venv`;
- ставит `fastembed`, `sqlite-vec`, `mcp` и ONNX Runtime;
- выбирает GPU-сборку при рабочем `nvidia-smi`, иначе CPU-сборку;
- модель скачивается при первом `ragsave init`, не при установке.

После установки:

```bash
exec bash          # или перезайти в терминал
opencode           # при первом запуске подтвердить доверие hooks, если спросит
```

Команду Docker Autopilot запускайте как `agent`; старый вызов `autopilot`
остаётся совместимым. Настройки проектов хранятся в `.autopilot/` checkout Harness.
См. [запуск и перенос профилей](../autopilot/README.md#установка-и-запуск).

## 6. Модель по умолчанию: DeepSeek V4.1 Flash (OpenCode Go)

Полное имя модели: `opencode-go/deepseek-v4.1-flash`
(DeepSeek V4.1 Flash 1017, провайдер OpenCode Go).

Модель задаётся в двух местах.

### Основная модель сессии

В `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "model": "opencode-go/deepseek-v4.1-flash"
}
```

Если в файле уже есть другие настройки, добавить строку `"model"` в верхний
уровень объекта, не удаляя остальное. После установки harness этот параметр
сохраняется: `install.sh` объединяет конфиг с пользовательскими настройками.

### Модель субагентов harness

В `~/harness/.env.local`:

```bash
cat >> ~/harness/.env.local <<'EOF'
OPENCODE_DEFAULT_MODEL=opencode-go/deepseek-v4.1-flash
EOF
chmod 600 ~/harness/.env.local
```

Применить:

```bash
exec bash
```

Проверить:

```bash
grep OPENCODE_DEFAULT_MODEL ~/harness/.env.local
grep '"model"' ~/.config/opencode/opencode.jsonc
```

Условия:

- провайдер OpenCode Go должен быть авторизован, а модель — видна в каталоге
  моделей OpenCode;
- `OPENCODE_DEFAULT_MODEL` применяется к профилям субагентов, только если
  модель есть в каталоге; основную модель сессии задаёт `model` в конфиге
  OpenCode;
- варианты `low`, `high`, `max` поддерживаются; если вариант недоступен,
  субагент откатывается на настройки модели по умолчанию.

Чтобы сменить модель позже, обновить оба значения и перезапустить OpenCode.

## 7. Проиндексировать проект

Индексы создаются вручную и отдельно для каждого проекта:

```bash
cd /path/to/project

tokensave init . --no-git-hook --cpu-usage low   # структурный граф
ragsave init .                                   # смысловой индекс, первый раз долго
```

Дальше существующие индексы обновляются в фоне на старте и остановке сессии
OpenCode. Вручную:

```bash
tokensave sync .
ragsave sync .
ragsave status
```

Каталоги `.tokensave/` и `.ragsave/` обычно не коммитят в Git.

## 8. Использование

```bash
cd /path/to/project
opencode
```

В агенте доступны:

- `tokensave_*` — структура кода: определения, вызовы, влияние правок;
- `rag_*` — смысловой поиск: `rag_search`, `rag_status`, `rag_index`;
- `playwright` — браузерные проверки, если настроен токен расширения.

Из терминала:

```bash
ragsave search "как настроен деплой"
ragsave search "переменные окружения почты" --outside
tokensave status
```

## 9. Личные настройки и секреты

Переменные окружения и личные параметры хранить в `~/harness/.env.local`:

```bash
PLAYWRIGHT_MCP_EXTENSION_TOKEN=...
OPENCODE_DEFAULT_MODEL=opencode-go/deepseek-v4.1-flash
```

Полный список имён — в `~/harness/.env.example`. Сам `.env.local` не коммитить
и держать с правами `600`. Персональные dotfiles и настройки клиентов держать
в отдельном репозитории `~/personal`. Основная модель задаётся не здесь, а
параметром `model` в `~/.config/opencode/opencode.jsonc`.

## Windows: можно ли поставить RAG нативно?

**Нет, только через WSL.** Причины:

- `install.sh` завершается на MINGW/MSYS/CYGWIN с сообщением «Используйте WSL»;
- RAGSave использует Unix-механизмы: `fcntl.flock`, Unix-сокет демона,
  bash-обёртки и пути `~/.local/bin`;
- TokenSave сам по себе имеет Windows-сборку (Scoop/cargo), но интеграция
  harness с ним рассчитана на Linux, WSL или macOS.

Итог: нативный Windows — только TokenSave отдельно. Для harness, TokenSave и
RAGSave вместе нужен WSL2 с Ubuntu.

## Быстрая проверка после установки

```bash
./install.sh --check
tokensave --version
ragsave status
grep OPENCODE_DEFAULT_MODEL ~/harness/.env.local
grep '"model"' ~/.config/opencode/opencode.jsonc
opencode --version
```
