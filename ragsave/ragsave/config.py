"""Пути, константы и определение корня проекта.

Единая точка истины для остальных модулей: где лежит индекс, какая модель
эмбеддингов, что считать текстовым файлом.
"""

from __future__ import annotations

import os
import re
import subprocess
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO, Iterator

# Каталог индекса внутри проекта — парный к .tokensave/
INDEX_DIR = ".ragsave"
DB_NAME = "rag.db"
LOCK_NAME = ".sync.lock"
AGAIN_NAME = ".sync.again"
# Ход идущего синка — его рисует `ragsave sync`, пока ждёт занятый замок
PROGRESS_NAME = ".sync.progress"
# Лог фонового синка и отказ от него пишет и читает ai-hooks/bin/ragsave-sync.sh:
# имена правятся вместе.
SYNC_LOG_NAME = "sync.log"
DISABLE_MARK = ".ragsave-disable"

# Индекс tokensave — по нему помечаем, что уже покрыто структурным слоем
TOKENSAVE_DB = os.path.join(".tokensave", "tokensave.db")

# Модель эмбеддингов. multilingual-e5-large: 1024 dim, 2.24GB — лучшее
# качество среди multilingual в fastembed, уверенно держит русский.
# Переключается через RAGSAVE_MODEL на что-то легче, если понадобится
# (paraphrase-multilingual-MiniLM-L12-v2 — 384 dim, 0.22GB, заметно быстрее).
# Размерность вектора у моделей разная, поэтому смена модели требует
# перестроить индекс: ragsave reindex.
_MODELS: dict[str, int] = {
    "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2": 384,
    "sentence-transformers/paraphrase-multilingual-mpnet-base-v2": 768,
    "sentence-transformers/all-MiniLM-L6-v2": 384,
    "intfloat/multilingual-e5-large": 1024,
    "BAAI/bge-small-en-v1.5": 384,
}
DEFAULT_MODEL = "intfloat/multilingual-e5-large"
EMBED_MODEL = os.environ.get("RAGSAVE_MODEL", DEFAULT_MODEL)
EMBED_DIM = _MODELS.get(EMBED_MODEL, 384)
# Каталог ragsave (venv, модели, сокет демона) — тот же, что у bin/ragsave.
RAGSAVE_HOME = Path(os.environ.get("RAGSAVE_HOME") or Path.home() / ".rag-mcp")
MODEL_CACHE = os.environ.get("RAGSAVE_MODEL_CACHE", str(RAGSAVE_HOME / "models"))


def _env_int(name: str, default: int | None) -> int | None:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


# Сколько фрагментов уходит в модель за один вызов ONNX. Крупнее — эффективнее
# матричные операции, но реже обновляется прогресс и выше пик памяти.
EMBED_BATCH = max(1, _env_int("RAGSAVE_BATCH", 32) or 32)

# Число процессов-воркеров модели (data-parallel в fastembed). Каждый воркер
# держит свою копию модели в памяти (~3 GB для e5-large), поэтому по умолчанию
# один процесс: ONNX и так параллелит одну инференцию по ядрам. 0 — по числу
# ядер, N — столько воркеров; имеет смысл только при большом запасе RAM.
EMBED_PARALLEL = _env_int("RAGSAVE_PARALLEL", None)

# Потоки ONNX внутри одной инференции; пусто — выбор onnxruntime.
EMBED_THREADS = _env_int("RAGSAVE_THREADS", None)

# Где считает модель. auto — на GPU, если onnxruntime-gpu видит CUDA, иначе
# CPU; cpu — только CPU (VRAM занята другим); cuda — GPU обязателен, без него
# загрузка модели падает, а не уходит молча на CPU.
EMBED_DEVICE = os.environ.get("RAGSAVE_DEVICE", "auto").strip().lower() or "auto"

# Через сколько секунд простоя MCP-сервер выгружает модель; 0 — держать
# всегда. Сервер свой у каждой сессии, и без выгрузки три сессии после
# одного поиска держат ~4,5 ГБ; цена — холодный поиск (1,5–3 с) после паузы.
IDLE_UNLOAD = max(0, _env_int("RAGSAVE_IDLE_UNLOAD", 600) or 0)

# Общий демон модели (ragsave daemon): одна копия модели на машину вместо
# копии в каждой сессии. RAGSAVE_DAEMON=0 — каждый процесс грузит модель сам.
# Рядом с сокетом лежат замок от двойного старта и лог демона.
DAEMON = os.environ.get("RAGSAVE_DAEMON", "1").strip() != "0"
DAEMON_SOCKET = os.environ.get(
    "RAGSAVE_DAEMON_SOCKET", str(RAGSAVE_HOME / "embed.sock")
)
# Сколько ждать сокет поднятого демона; не дождались — поиск падает с DaemonFailed.
DAEMON_START_WAIT = 3.0
# Ответ демона на запрос поиска целиком: загрузка модели (до 45 с) и один кусок
# синка, за которым поиск ждёт (4 длинных фрагмента ≈ 6 с).
DAEMON_QUERY_TIMEOUT = 60.0
# Синку — тишина демона, а не весь запрос: демон шлёт пульс после каждого куска,
# своего или чужого, и синк в очереди за другими не упирается в таймаут.
DAEMON_IDLE_TIMEOUT = 60.0
# Текстов в одном запросе синка к демону: 32 фрагмента e5-large на 0,69/с — 46 с.
DAEMON_BATCH = EMBED_BATCH
# Кусок инференции в демоне. Демон живёт дольше синка, и арену ONNX Runtime,
# выросшую под крупный кусок, держит до выхода (malloc_trim её не возвращает).
# Замер на e5-large, 64 коротких фрагмента: по 8 — демон 2,2 ГБ и 29 с, по 32 —
# 3,8 ГБ и 62 с. Поиск ждёт синк не дольше одного куска: 4 длинных фрагмента ≈ 6 с
# против 11,6 с у 8; при сортировке по длине (daemon._Engine.embed) пачка по 4
# считается на 1–3 % дольше, чем по 8.
DAEMON_INFER_BATCH = 4
# daemon.log крупнее — при подъёме демона уходит в daemon.log.1.
DAEMON_LOG_LIMIT = 1024 * 1024


def errors_log() -> Path:
    """Общий лог отказов tokensave/ragsave и фоновых задач хуков."""
    return Path(
        os.environ.get("AI_HOOKS_LOG_DIR", Path.home() / ".ai-hooks" / "logs")
    ) / "errors.log"


# Сколько секунд ждать, если БД занята другим соединением (WAL: писатель один).
DB_BUSY_TIMEOUT = 60.0

# Чанкинг: мягкий лимит символов на чанк (~400 токенов) и перекрытие строками.
CHUNK_CHARS = 1600
CHUNK_OVERLAP_LINES = 3
DEFAULT_SEARCH_LIMIT = 8
SEARCH_MAX_HITS = 20
SEARCH_MAX_CHARS = 24_000

# Файлы крупнее — пропускаем: лок-файлы, дампы, минифицированный js.
# Для семантического поиска они бесполезны, а индекс раздувают сильно.
MAX_FILE_BYTES = 1_000_000
TEXT_PROBE_BYTES = 8192

# Каталоги, которые не обходим в не-git проектах (в git .gitignore решает сам).
SKIP_DIRS = {
    ".git", ".svn", ".hg", "node_modules", "__pycache__", ".venv", "venv",
    "env", ".env.d", "dist", "build", "out", "target", ".next", ".nuxt",
    ".cache", ".turbo", ".parcel-cache", "coverage", ".pytest_cache",
    ".mypy_cache", ".ruff_cache", ".gradle", ".idea", ".vscode",
    INDEX_DIR, ".tokensave",
}

# Бинарные/шумные расширения — отсекаем до чтения содержимого.
SKIP_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff", ".avif",
    ".svg", ".pdf", ".zip", ".gz", ".tar", ".bz2", ".xz", ".7z", ".rar",
    ".mp3", ".mp4", ".avi", ".mov", ".wav", ".webm", ".flac", ".ogg",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".so", ".dll", ".dylib", ".exe", ".bin", ".o", ".a", ".class", ".jar",
    ".pyc", ".pyo", ".wasm", ".node", ".db", ".sqlite", ".sqlite3",
    ".lock", ".map", ".min.js", ".min.css", ".pack", ".idx",
}

# Имена файлов, которые не несут смысла для поиска.
SKIP_NAMES = {
    "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb",
    "poetry.lock", "Pipfile.lock", "composer.lock", "Cargo.lock",
    "go.sum", "gemfile.lock", ".DS_Store",
}

# Хранилища секретов. В git-репозитории они обычно в .gitignore и до сюда не
# доходят, но запасной обход каталогов (не-git проект) их бы проиндексировал —
# и rag_search вернул бы значение токена прямо в контекст агента. Индекс живёт
# дольше сессии, поэтому фильтруем по имени, а не полагаемся на .gitignore.
# Примеры и шаблоны не секреты: в них имена переменных без значений.
SECRET_NAME_RE = re.compile(
    r"""(?xi)
    ^(
        \.env([.-](?!example$|sample$|template$|dist$|tpl$)[\w-]+)*   # .env, .env.local, .env-prod
      | \.envrc
      | \.?(npmrc|pypirc|netrc|pgpass)
      | id_(rsa|dsa|ecdsa|ed25519)([_-][\w-]+)?                  # и id_ed25519_github, без .pub
      | \.?(credentials|auth|secrets?|service-account[\w-]*)\.json
      | \.?(credentials|secrets?)\.ya?ml
      | \.git-credentials
      | [\w.-]*\.(tfstate(\.backup)?|tfvars(\.json)?)             # Terraform state и переменные
      | [\w.-]*(private|secret)[\w.-]*\.key
      | (server|tls|ssl|client|master)\.key                      # master.key — Rails
    )$
    """
)

SECRET_EXTS = {".pem", ".p12", ".pfx", ".keystore", ".jks"}

# Учётные данные CLI: имя файла общее (`config`, `config.json`), секретом его
# делает каталог. Пары (каталог, имя).
SECRET_IN_DIR = {
    (".aws", "credentials"),
    (".docker", "config.json"),
    (".kube", "config"),
    ("gh", "hosts.yml"), ("gh", "hosts.yaml"),
    ("glab-cli", "config.yml"), ("glab-cli", "config.yaml"),
}


def is_secret_name(path: Path) -> bool:
    """Похоже ли имя файла на хранилище секретов."""
    return (
        bool(SECRET_NAME_RE.match(path.name))
        or path.suffix.lower() in SECRET_EXTS
        or (path.parent.name, path.name) in SECRET_IN_DIR
    )


@dataclass(frozen=True)
class ProjectPaths:
    """Пути индекса для конкретного проекта."""

    root: Path

    @property
    def index_dir(self) -> Path:
        return self.root / INDEX_DIR

    @property
    def db(self) -> Path:
        return self.index_dir / DB_NAME

    @property
    def lock(self) -> Path:
        return self.index_dir / LOCK_NAME

    @property
    def again_mark(self) -> Path:
        return self.index_dir / AGAIN_NAME

    @property
    def progress(self) -> Path:
        return self.index_dir / PROGRESS_NAME

    @property
    def sync_log(self) -> Path:
        return self.index_dir / SYNC_LOG_NAME

    @property
    def disable_mark(self) -> Path:
        return self.root / DISABLE_MARK

    @property
    def tokensave_db(self) -> Path:
        return self.root / TOKENSAVE_DB

    def ensure_dir(self) -> None:
        self.index_dir.mkdir(parents=True, exist_ok=True)


def find_project_root(start: str | os.PathLike[str] | None = None) -> Path | None:
    """Ближайший существующий индекс в репозитории, иначе корень проекта.

    Возвращает None для $HOME и вне проекта — индексировать домашний каталог
    целиком мы не хотим никогда.
    """
    begin = Path(start or os.getcwd()).resolve()
    if begin.is_file():
        begin = begin.parent

    home = Path.home().resolve()

    try:
        out = subprocess.run(
            ["git", "-C", str(begin), "rev-parse", "--show-toplevel"],
            capture_output=True, text=True, timeout=5, check=False,
        )
        if out.returncode == 0:
            root = Path(out.stdout.strip()).resolve()
            if root == home:
                return None
            current = begin
            while current.is_relative_to(root):
                if (current / INDEX_DIR / DB_NAME).is_file():
                    return current
                if current == root:
                    break
                current = current.parent
            return root
    except (OSError, subprocess.SubprocessError):
        pass

    markers = (".tokensave", INDEX_DIR, "package.json", "pyproject.toml",
               "Cargo.toml", "go.mod", "pom.xml", ".git")
    current = begin
    while current != current.parent:
        if current == home:
            return None
        if any((current / m).exists() for m in markers):
            return current
        current = current.parent
    return None


def is_project_file(root: Path, relative: str) -> bool:
    """Текстовый файл внутри проекта без перехода через symlink."""
    name = Path(relative)
    if name.is_absolute() or ".." in name.parts or any(part in SKIP_DIRS for part in name.parts):
        return False
    base = root.resolve()
    candidate = base / name
    try:
        resolved = candidate.resolve(strict=True)
        return (resolved == candidate and resolved.is_relative_to(base)
                and resolved.is_file() and is_text_by_name(resolved))
    except (OSError, ValueError, RuntimeError):
        return False


def has_symlink(root: Path, relative: str) -> bool:
    current = root
    for part in Path(relative).parts:
        current /= part
        if current.is_symlink():
            return True
    return False


@contextmanager
def open_project_file(root: Path, relative: str) -> Iterator[BinaryIO]:
    """Открыть файл без перехода по symlink, включая родительские каталоги."""
    name = Path(relative)
    if name.is_absolute() or not name.parts or ".." in name.parts:
        raise ValueError("путь должен находиться внутри проекта")
    directory = os.open(root.resolve(), os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in name.parts[:-1]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        fd = os.open(name.parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as handle:
            yield handle
    finally:
        os.close(directory)


def is_text_by_name(path: Path) -> bool:
    """Дешёвая проверка без обращения к диску: расширение и имя файла."""
    if path.name in SKIP_NAMES or path.name.lower() in SKIP_NAMES:
        return False
    if is_secret_name(path):
        return False
    suffixes = "".join(path.suffixes[-2:]).lower()
    return not (path.suffix.lower() in SKIP_EXTS or suffixes in SKIP_EXTS)


def is_text_by_content(path: Path, size: int | None = None) -> bool:
    """Проверка по содержимому: размер и null-байт в первых 8 КБ."""
    try:
        if (size if size is not None else path.stat().st_size) > MAX_FILE_BYTES:
            return False
        with path.open("rb") as fh:
            return b"\0" not in fh.read(TEXT_PROBE_BYTES)
    except OSError:
        return False


def is_probably_text(path: Path) -> bool:
    """Текстовый ли файл: по расширению/имени, затем по null-байту в начале."""
    return is_text_by_name(path) and is_text_by_content(path)
