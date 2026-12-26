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

Для стандартной базы `.tokensave/tokensave.db` нужен стабильный выпуск.
Проверить канал можно командой `tokensave channel`. Если CLI сообщает `beta`,
фоновые хуки пропускают граф, а MCP TokenSave сообщает о несовместимом канале.
Смена канала и создание индекса выполняются вручную.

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
./install.sh --uninstall # убрать интеграции harness, сохранив .env
./install.sh --uninstall --purge # убрать интеграции, .env и его бэкапы
```

Что делает `install.sh`:

- подключает `AGENTS.md`, skills, плагины и MCP-серверы `tokensave`, `ragsave`,
  `playwright`;
- настраивает `~/.config/harness/bashrc` и ссылку `~/.config/harness/repo`;
- хранит переменные только в `~/harness/.env`, шаблон — `~/harness/.env.example`;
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

Команду Docker Tasker запускайте как `tasker`. Настройки проектов хранятся
в `.tasker/` checkout Harness.
См. [запуск и перенос профилей](../tasker/README.md#установка-и-запуск).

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

В `~/harness/.env`:

```bash
cat >> ~/harness/.env <<'EOF'
OPENCODE_DEFAULT_MODEL=opencode-go/deepseek-v4.1-flash
EOF
chmod 600 ~/harness/.env
```

Применить:

```bash
exec bash
```

Проверить:

```bash
grep OPENCODE_DEFAULT_MODEL ~/harness/.env
grep '"model"' ~/.config/opencode/opencode.jsonc
```

Условия:

- провайдер OpenCode Go должен быть авторизован, а модель — видна в каталоге
  моделей OpenCode;
- Harness читает `OPENCODE_DEFAULT_MODEL` из `.env` (или файла,
  указанного в `HARNESS_ENV_FILE`). Одноимённая переменная процесса OpenCode
  не перекрывает файл. Если модель есть в каталоге, Harness использует её для
  профилей субагентов и для компакции с вариантом `low`. Основную модель
  сессии задаёт `model` в конфиге OpenCode;
- изолированный Tasker получает модель через окружение. Профиль Docker может
  переопределить модель из `.env`, а отдельный `.writer.env` — модель
  профиля для воркера;
- варианты `low`, `high`, `max` поддерживаются; если вариант недоступен,
  субагент откатывается на настройки модели по умолчанию. Явно переданные
  модель и вариант имеют приоритет при новом запуске; при продолжении
  используется модель существующей дочерней сессии.

Чтобы сменить модель позже, обновить нужную настройку и выполнить `/reload`.

OpenCode оставляет запас 25 000 токенов до лимита входа модели. При лимите
Harness 175 000 порог автокомпакции — 150 000 токенов. OpenCode учитывает
использование контекста, включая новые сообщения, поэтому число входных токенов
в последнем ответе может быть ниже порога. Для моделей с меньшим окном порог
ниже: например, 75 000 при лимите 100 000. Завершение задачи само по себе
не запускает компакцию. `/handoff` и ручной handoff могут сжимать контекст
раньше порога; автоматические переходы brief продолжают ту же сессию без сжатия.

## 7. Проиндексировать проект

Индексы создаются вручную и отдельно для каждого проекта:

```bash
cd /path/to/project

tokensave init . --no-git-hook --cpu-usage low   # структурный граф
ragsave init .                                   # смысловой индекс, первый раз долго
```

OpenCode обновляет существующие индексы в фоне при загрузке плагина,
первом сообщении основной сессии и после хода. Близкие запуски прогрева
из разных окон объединяются по корню проекта отдельно для каждого индексатора.
Перед поиском прокси сверяет состояние синхронизации с веткой и изменениями
файлов. Пока свежесть не подтверждена, результаты нужно сверять с исходниками.
OpenCode и Tasker проверяют базы отдельно:
без `.tokensave/tokensave.db` пропускают TokenSave, без `.ragsave/rag.db` — RAGSave.
Вручную:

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

Переменные окружения и личные параметры хранить в `~/harness/.env`:

```bash
PLAYWRIGHT_MCP_EXTENSION_TOKEN=...
OPENCODE_DEFAULT_MODEL=opencode-go/deepseek-v4.1-flash
```

Полный список имён — в `~/harness/.env.example`. Сам `.env` не коммитить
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
grep OPENCODE_DEFAULT_MODEL ~/harness/.env
grep '"model"' ~/.config/opencode/opencode.jsonc
opencode --version
```
