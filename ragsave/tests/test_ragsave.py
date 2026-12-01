"""Тесты ragsave без обращения к модели.

Эмбеддинги здесь подделаны детерминированной функцией: проверяем логику
чанкинга, фильтрации файлов и гибридного поиска, а не качество модели —
загрузка 2.24GB ONNX в юнит-тестах не нужна.

Запуск: ~/.rag-mcp/venv/bin/python -m tests.test_ragsave
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ragsave import config  # noqa: E402
from ragsave.chunker import chunk_text  # noqa: E402
from ragsave.config import find_project_root, is_probably_text  # noqa: E402
from ragsave.store import Store, FileRecord, _fts_query  # noqa: E402

PASSED = 0
FAILED = 0


def check(name: str, got: object, want: object) -> None:
    global PASSED, FAILED
    if got == want:
        PASSED += 1
        print(f"PASS  {name}")
    else:
        FAILED += 1
        print(f"FAIL  {name}\n      got={got!r}\n      want={want!r}")


def check_true(name: str, condition: bool, hint: str = "") -> None:
    global PASSED, FAILED
    if condition:
        PASSED += 1
        print(f"PASS  {name}")
    else:
        FAILED += 1
        print(f"FAIL  {name}  {hint}")


def fake_vector(seed: int, dim: int) -> list[float]:
    """Детерминированный вектор — заменяет модель в тестах."""
    return [((seed * (i + 1)) % 97) / 97.0 for i in range(dim)]


# ---------- чанкер ----------

def test_chunker() -> None:
    print("\n--- чанкер ---")

    check("пустой ввод → нет чанков", chunk_text(""), [])

    short = chunk_text("одна строка")
    check("короткий текст → один чанк", len(short), 1)
    check("границы строк короткого текста", (short[0].start_line, short[0].end_line), (1, 1))

    markdown = "# Первый\n\nтекст один\n\n# Второй\n\nтекст два\n"
    sections = chunk_text(markdown)
    check_true(
        "markdown режется по заголовкам",
        len(sections) >= 2,
        f"получено {len(sections)} чанков",
    )
    check_true(
        "второй чанк начинается с заголовка",
        any(chunk.text.startswith("# Второй") for chunk in sections),
    )

    big = "\n\n".join(f"абзац номер {i} " + "слово " * 40 for i in range(30))
    chunks = chunk_text(big, max_chars=600)
    check_true("длинный текст разбит на несколько чанков", len(chunks) > 3)
    check_true(
        "чанки не превышают лимит с запасом",
        all(len(chunk.text) < 600 * 2 for chunk in chunks),
        f"максимум {max(len(c.text) for c in chunks)}",
    )
    check_true(
        "строки идут по возрастанию",
        all(
            chunks[i].start_line <= chunks[i + 1].start_line
            for i in range(len(chunks) - 1)
        ),
    )

    monolith = "x" * 5000
    hard = chunk_text(monolith, max_chars=500)
    check_true("монолит без пустых строк тоже режется", len(hard) >= 1)


# ---------- отбор файлов ----------

def test_file_filters() -> None:
    print("\n--- отбор файлов ---")

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)

        text_file = root / "readme.md"
        text_file.write_text("# Заголовок\n\nтекст", encoding="utf-8")
        check("markdown считается текстом", is_probably_text(text_file), True)

        binary = root / "logo.png"
        binary.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100)
        check("png отсекается по расширению", is_probably_text(binary), False)

        lock = root / "package-lock.json"
        lock.write_text("{}", encoding="utf-8")
        check("lock-файл отсекается по имени", is_probably_text(lock), False)

        disguised = root / "data.txt"
        disguised.write_bytes(b"text\x00binary")
        check("null-байт отсекает бинарь", is_probably_text(disguised), False)

        huge = root / "dump.txt"
        huge.write_bytes(b"a" * (config.MAX_FILE_BYTES + 10))
        check("слишком большой файл отсекается", is_probably_text(huge), False)

        # Хранилища секретов. В git-репозитории их отсекает .gitignore, но
        # запасной обход каталогов (не-git проект) дошёл бы до них, и тогда
        # rag_search вернул бы значение токена прямо в контекст агента.
        # Индекс живёт дольше сессии, поэтому фильтр по имени обязателен.
        for name in (".env", ".env.local", ".env.production", "id_rsa",
                     "server.pem", "auth.json", "credentials.json",
                     ".git-credentials", "private.key", ".npmrc",
                     ".credentials.json", ".envrc", ".pgpass", "tls.key",
                     ".aws/credentials", ".docker/config.json", ".kube/config",
                     "gh/hosts.yml", "glab-cli/config.yml",
                     "id_ed25519_github", "id_rsa-work", "master.key",
                     "terraform.tfstate", "terraform.tfstate.backup",
                     "prod.tfvars", "prod.auto.tfvars.json", ".env-prod",
                     "secrets.yaml", "secret.yml"):
            secret = root / name
            secret.parent.mkdir(parents=True, exist_ok=True)
            secret.write_text("TOKEN=value", encoding="utf-8")
            check(f"секрет отсекается: {name}", is_probably_text(secret), False)

        # Примеры и шаблоны секретами не являются: там имена без значений.
        # Общие имена конфигов — тоже, пока каталог не делает их секретом.
        for name in (".env.example", ".env.template", "config.json",
                     "deploy/config", "app/hosts.yml", "id_ed25519_github.pub",
                     "prod.tfvars.example", "deployment.yaml", ".environment.ts"):
            sample = root / name
            sample.parent.mkdir(parents=True, exist_ok=True)
            sample.write_text("TOKEN=", encoding="utf-8")
            check(f"не секрет: {name}", is_probably_text(sample), True)


def test_project_root() -> None:
    print("\n--- корень проекта ---")

    check("$HOME не считается проектом", find_project_root(str(Path.home())), None)

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        subprocess.run(["git", "init", "-q", str(root)], check=True,
                       capture_output=True)
        nested = root / "src" / "deep"
        nested.mkdir(parents=True)
        found = find_project_root(str(nested))
        check("корень git находится из вложенной папки", found, root)


# ---------- хранилище и поиск ----------

def test_store_search() -> None:
    print("\n--- хранилище и гибридный поиск ---")

    dim = 8
    with tempfile.TemporaryDirectory() as tmp:
        db_path = Path(tmp) / "rag.db"
        with Store(db_path, dim=dim) as store:
            store.stamp("test-model", dim, "fake-1")

            documents = [
                ("docs/deploy.md", "Деплой выполняется через GitHub Actions", 1),
                ("config/mail.yaml", "SMTP_HOST и SMTP_PORT для почты", 2),
                ("src/app.ts", "export class AppModule {}", 3),
            ]
            for path, text, seed in documents:
                record = FileRecord(path=path, hash=f"h{seed}", size=len(text), mtime=1.0)
                store.add_file(
                    path=path,
                    record=record,
                    chunks=[(text, 1, 1)],
                    vectors=[fake_vector(seed, dim)],
                    in_tokensave=(path == "src/app.ts"),
                )
            store.commit()

            stats = store.stats()
            check("проиндексировано файлов", stats["files"], 3)
            check("проиндексировано фрагментов", stats["chunks"], 3)
            check("вне tokensave", stats["files_outside_tokensave"], 2)

            # Полнотекстовая часть должна поднять точное слово наверх.
            hits = store.search(
                query_vector=fake_vector(99, dim),
                query_text="SMTP_HOST",
                limit=3,
            )
            check_true("точное слово находится", any(h.path == "config/mail.yaml" for h in hits),
                       f"получено {[h.path for h in hits]}")

            outside = store.search(
                query_vector=fake_vector(3, dim),
                query_text="AppModule",
                limit=5,
                only_outside_tokensave=True,
            )
            check_true(
                "фильтр only_outside_tokensave прячет код",
                all(not h.in_tokensave for h in outside),
            )

            included = store.search(
                query_vector=fake_vector(1, dim),
                query_text="деплой почта класс",
                limit=5,
                path_include=["docs/"],
            )
            check_true(
                "path_include ограничивает выдачу",
                all(h.path.startswith("docs/") for h in included),
                f"получено {[h.path for h in included]}",
            )

            excluded = store.search(
                query_vector=fake_vector(1, dim),
                query_text="деплой почта класс",
                limit=5,
                path_exclude=["config/"],
            )
            check_true(
                "path_exclude убирает пути",
                all("config/" not in h.path for h in excluded),
            )

            # Фильтр внутри поиска: ближайший фрагмент — src/app.ts, но и одного
            # кандидата хватает, чтобы найти подходящий под фильтр.
            narrow = [
                [h.path for h in store.search(
                    query_vector=fake_vector(3, dim), query_text="AppModule",
                    limit=5, candidates=1, **filters)]
                for filters in ({"path_include": ["docs/"]},
                                {"only_outside_tokensave": True,
                                 "path_exclude": ["docs/"]})
            ]
            check("фильтр отбирает до candidates, а не из них",
                  narrow, [["docs/deploy.md"], ["config/mail.yaml"]])

            # Путь подмешан в полнотекстовый индекс: имя файла должно искаться,
            # даже когда внутри такого слова нет. Для конфигов это основной
            # способ попасть в выдачу — прозы в них нет.
            by_name = store.search(
                query_vector=fake_vector(50, dim),
                query_text="mail",
                limit=3,
            )
            check_true(
                "поиск по имени файла находит конфиг",
                any(h.path == "config/mail.yaml" for h in by_name),
                f"получено {[h.path for h in by_name]}",
            )

            deep = store.search(
                query_vector=fake_vector(50, dim),
                query_text="deploy",
                limit=3,
            )
            check_true(
                "путь из подкаталога тоже индексируется",
                any(h.path == "docs/deploy.md" for h in deep),
                f"получено {[h.path for h in deep]}",
            )

            # Переиндексация файла не должна плодить дубликаты.
            record = FileRecord(path="docs/deploy.md", hash="h1-new", size=10, mtime=2.0)
            store.add_file(
                path="docs/deploy.md",
                record=record,
                chunks=[("Новый текст про деплой", 1, 1)],
                vectors=[fake_vector(7, dim)],
                in_tokensave=False,
            )
            store.commit()
            check("после переиндексации файлов столько же", store.stats()["files"], 3)
            check("фрагменты не задвоились", store.stats()["chunks"], 3)

            store.drop_file("docs/deploy.md")
            store.commit()
            check("удаление файла уменьшает счётчик", store.stats()["files"], 2)

            check_true(
                "несовпадение модели обнаруживается",
                store.model_mismatch("другая-модель", "fake-1") is not None,
            )
            check("совпадение модели не мешает",
                  store.model_mismatch("test-model", "fake-1"), None)
            check_true(
                "несовпадение версии fastembed обнаруживается",
                store.model_mismatch("test-model", "fake-2") is not None,
            )
            store.conn.execute("DELETE FROM meta WHERE key='fastembed'")
            check("индекс без отметки версии считается совпавшим",
                  store.model_mismatch("test-model", "fake-2"), None)


class FakeEmbedder:
    """Подмена модели: тот же интерфейс, детерминированные векторы."""

    dim = 8

    def __init__(self) -> None:
        self.model_name = "fake-model"
        self.engine_version = "fake-1"
        self.calls = 0
        self.unloads = 0

    def unload(self) -> None:
        self.unloads += 1

    def embed_stream(self, texts):
        self.calls += 1
        for text in texts:
            yield fake_vector(len(text), self.dim)

    def embed_passages(self, texts: list[str]) -> list[list[float]]:
        return list(self.embed_stream(texts))

    def embed_query(self, text: str) -> list[float]:
        return fake_vector(len(text), self.dim)


def test_indexer() -> None:
    print("\n--- индексатор (инкрементальность) ---")

    from ragsave import indexer as indexer_module
    from ragsave.indexer import index_project

    original_dim = config.EMBED_DIM
    config.EMBED_DIM = FakeEmbedder.dim
    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True,
                           capture_output=True)

            (root / "docs").mkdir()
            (root / "docs" / "guide.md").write_text("# Гайд\n\nтекст", encoding="utf-8")
            (root / "config.yaml").write_text("key: value\nport: 8080", encoding="utf-8")
            (root / "app.ts").write_text("export const x = 1;", encoding="utf-8")

            # Игнорируемое git не должно попадать в индекс.
            (root / ".gitignore").write_text("secret.txt\nbuild/\n", encoding="utf-8")
            (root / "secret.txt").write_text("пароль", encoding="utf-8")
            (root / "build").mkdir()
            (root / "build" / "out.js").write_text("compiled", encoding="utf-8")
            (root / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 50)

            embedder = FakeEmbedder()
            first = index_project(root=root, embedder=embedder)

            check_true("первый проход что-то проиндексировал", first.added >= 4,
                       f"added={first.added}")
            check("первый проход без ошибок", first.errors, 0)

            with Store(root / ".ragsave" / "rag.db", dim=FakeEmbedder.dim) as store:
                paths = {row["path"] for row in
                         store.conn.execute("SELECT path FROM files")}

            check_true("markdown проиндексирован", "docs/guide.md" in paths)
            check_true("yaml проиндексирован", "config.yaml" in paths)
            check_true("gitignore соблюдён (secret.txt)", "secret.txt" not in paths,
                       f"пути: {sorted(paths)}")
            check_true("gitignore соблюдён (build/)", "build/out.js" not in paths)
            check_true("бинарник пропущен", "logo.png" not in paths)

            # Повторный проход: ничего не изменилось → всё unchanged.
            calls_before = embedder.calls
            second = index_project(root=root, embedder=embedder)
            check("повторный проход ничего не добавил", second.added, 0)
            check("повторный проход ничего не обновил", second.updated, 0)
            check_true("повторный проход не звал модель",
                       embedder.calls == calls_before,
                       f"вызовов было {calls_before}, стало {embedder.calls}")

            # Изменение файла → updated.
            (root / "config.yaml").write_text("key: other\nport: 9090", encoding="utf-8")
            third = index_project(root=root, embedder=embedder)
            check("изменённый файл переиндексирован", third.updated, 1)
            check("новых файлов нет", third.added, 0)

            # Удаление файла → removed.
            (root / "docs" / "guide.md").unlink()
            fourth = index_project(root=root, embedder=embedder)
            check("удалённый файл убран из индекса", fourth.removed, 1)

            with Store(root / ".ragsave" / "rag.db", dim=FakeEmbedder.dim) as store:
                left = {row["path"] for row in
                        store.conn.execute("SELECT path FROM files")}
                orphans = store.conn.execute(
                    "SELECT COUNT(*) AS n FROM chunks WHERE path='docs/guide.md'"
                ).fetchone()["n"]
            check_true("удалённого файла нет в индексе", "docs/guide.md" not in left)
            check("осиротевших фрагментов не осталось", orphans, 0)

            # Новый файл → added.
            (root / "new.md").write_text("# Новый документ", encoding="utf-8")
            fifth = index_project(root=root, embedder=embedder)
            check("новый файл добавлен", fifth.added, 1)

            # Тот же контент, новый mtime (как после git checkout) — не пересчёт.
            import os
            os.utime(root / "new.md", (1_000_000_000, 1_000_000_000))
            calls_before_touch = embedder.calls
            touched = index_project(root=root, embedder=embedder)
            check("тронутый файл не считается обновлённым", touched.updated, 0)
            check_true("для тронутого файла модель не звалась",
                       embedder.calls == calls_before_touch)
            with Store(root / ".ragsave" / "rag.db", dim=FakeEmbedder.dim) as store:
                mtime = store.conn.execute(
                    "SELECT mtime FROM files WHERE path='new.md'").fetchone()["mtime"]
            check("новый mtime запомнен", mtime, 1_000_000_000.0)

            # Файл опустел — прежние фрагменты не должны остаться в индексе.
            (root / "new.md").write_text("", encoding="utf-8")
            index_project(root=root, embedder=embedder)
            with Store(root / ".ragsave" / "rag.db", dim=FakeEmbedder.dim) as store:
                leftovers = store.conn.execute(
                    "SELECT COUNT(*) AS n FROM chunks WHERE path='new.md'"
                ).fetchone()["n"]
            check("у опустевшего файла нет фрагментов", leftovers, 0)

            # Файл стал бинарным — уходит из индекса целиком.
            (root / "app.ts").write_bytes(b"\x00\x01\x02")
            binary = index_project(root=root, embedder=embedder)
            check("ставший бинарным файл удалён", binary.removed, 1)

            # Файл, проиндексированный до того, как имя стало секретом: sync
            # убирает его из поиска и стирает текст из кеша.
            (root / ".envrc").write_text("export TOKEN=abc", encoding="utf-8")
            real_is_secret = config.is_secret_name
            config.is_secret_name = lambda path: False
            try:
                index_project(root=root, embedder=embedder)
            finally:
                config.is_secret_name = real_is_secret
            with Store(root / ".ragsave" / "rag.db", dim=FakeEmbedder.dim) as store:
                envrc_hash = store.conn.execute(
                    "SELECT hash FROM files WHERE path='.envrc'").fetchone()["hash"]
            index_project(root=root, embedder=embedder)
            with Store(root / ".ragsave" / "rag.db", dim=FakeEmbedder.dim) as store:
                in_files = store.conn.execute(
                    "SELECT COUNT(*) AS n FROM files WHERE path='.envrc'").fetchone()["n"]
                in_cache = store.conn.execute(
                    "SELECT COUNT(*) AS n FROM chunk_cache WHERE content_hash=?",
                    (envrc_hash,)).fetchone()["n"]
            check("ставший секретом файл убран из индекса", in_files, 0)
            check("его текст стёрт из кеша", in_cache, 0)

            # Смена модели без force должна честно отказать, а не портить индекс.
            other = FakeEmbedder()
            other.model_name = "другая-модель"
            try:
                index_project(root=root, embedder=other)
                check_true("смена модели без force запрещена", False,
                           "ожидалось RuntimeError")
            except RuntimeError:
                check_true("смена модели без force запрещена", True)

            # К этому моменту текст остался в config.yaml и .gitignore.
            forced = index_project(root=root, embedder=other, force=True)
            check("force пересобирает индекс", forced.added, 2)
    finally:
        config.EMBED_DIM = original_dim


def test_branch_cache() -> None:
    print("\n--- кеш по содержимому (переключение веток) ---")

    from ragsave.indexer import index_project

    original_dim = config.EMBED_DIM
    config.EMBED_DIM = FakeEmbedder.dim
    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True,
                           capture_output=True)

            target = root / "config.yaml"
            version_a = "host: alpha\nport: 8080\ntimeout: 30"
            version_b = "host: beta\nport: 9090\ntimeout: 60"
            target.write_text(version_a, encoding="utf-8")
            (root / "stable.md").write_text("# Не меняется\n\nтекст", encoding="utf-8")

            embedder = FakeEmbedder()
            index_project(root=root, embedder=embedder)
            calls_after_first = embedder.calls

            # Уходим на "другую ветку": содержимое меняется, модель работает.
            target.write_text(version_b, encoding="utf-8")
            second = index_project(root=root, embedder=embedder)
            check("новая версия проиндексирована", second.updated, 1)
            check("новая версия не из кеша", second.restored, 0)
            check_true("для новой версии модель звалась",
                       embedder.calls > calls_after_first)

            calls_before_return = embedder.calls

            # Возвращаемся на прежнюю ветку — содержимое уже считалось.
            target.write_text(version_a, encoding="utf-8")
            third = index_project(root=root, embedder=embedder)
            check("возврат учтён как обновление", third.updated, 1)
            check("возврат восстановлен из кеша", third.restored, 1)
            check_true(
                "при возврате модель НЕ вызывалась",
                embedder.calls == calls_before_return,
                f"было {calls_before_return}, стало {embedder.calls}",
            )

            # Содержимое должно быть настоящим, а не пустышкой из кеша.
            with Store(root / ".ragsave" / "rag.db", dim=FakeEmbedder.dim) as store:
                row = store.conn.execute(
                    "SELECT text FROM chunks WHERE path='config.yaml'"
                ).fetchone()
                vectors = store.conn.execute(
                    "SELECT COUNT(*) AS n FROM vec_chunks"
                ).fetchone()["n"]
                chunks_total = store.conn.execute(
                    "SELECT COUNT(*) AS n FROM chunks"
                ).fetchone()["n"]
            check_true("восстановленный текст совпадает с версией A",
                       "alpha" in row["text"], f"получено: {row['text']!r}")
            check("векторов столько же, сколько фрагментов", vectors, chunks_total)

            # Тот же контент под другим именем — кеш по содержимому, не по пути.
            calls_before_rename = embedder.calls
            (root / "copy.yaml").write_text(version_a, encoding="utf-8")
            fourth = index_project(root=root, embedder=embedder)
            check("копия добавлена", fourth.added, 1)
            check("копия взята из кеша", fourth.restored, 1)
            check_true("для копии модель НЕ вызывалась",
                       embedder.calls == calls_before_rename)

            # Смена модели обязана сбросить кеш: векторы несовместимы.
            other = FakeEmbedder()
            other.model_name = "другая-модель"
            fifth = index_project(root=root, embedder=other, force=True)
            check("после смены модели кеш не использован", fifth.restored, 0)
            check_true("после смены модели модель звалась", other.calls > 0)

            with Store(root / ".ragsave" / "rag.db", dim=FakeEmbedder.dim) as store:
                versions, _ = store.cache_stats()
            check_true("кеш пересобран под новую модель", versions > 0)
    finally:
        config.EMBED_DIM = original_dim


def test_engine_version() -> None:
    print("\n--- версия fastembed в штампе индекса ---")

    from ragsave import server
    from ragsave.embedder import Embedder
    from ragsave.indexer import index_project

    check_true("версия fastembed читается без загрузки модели",
               bool(Embedder().engine_version))

    original_dim, original_embedder = config.EMBED_DIM, server._embedder
    config.EMBED_DIM = FakeEmbedder.dim
    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True,
                           capture_output=True)
            (root / "a.md").write_text("# деплой через GitHub Actions", encoding="utf-8")
            index_project(root=root, embedder=FakeEmbedder())

            upgraded = FakeEmbedder()
            upgraded.engine_version = "fake-2"
            server._embedder = upgraded
            found = server._do_search({"query": "деплой", "project": str(root)})
            check_true("поиск после апгрейда fastembed отказывает",
                       found.is_error and "fastembed" in found.content[0].text,
                       found.content[0].text)
            check("запрос не эмбеддился", upgraded.calls, 0)
            try:
                index_project(root=root, embedder=upgraded)
                check_true("синк после апгрейда без force запрещён", False,
                           "ожидалось RuntimeError")
            except RuntimeError:
                check_true("синк после апгрейда без force запрещён", True)

            forced = index_project(root=root, embedder=upgraded, force=True)
            check("старые векторы из кеша не восстановлены", forced.restored, 0)
            with Store(root / ".ragsave" / "rag.db", dim=FakeEmbedder.dim) as store:
                check("штамп обновлён", store.get_meta("fastembed"), "fake-2")
    finally:
        config.EMBED_DIM, server._embedder = original_dim, original_embedder


def test_cache_gc() -> None:
    print("\n--- чистка кеша ---")

    dim = 8
    with tempfile.TemporaryDirectory() as tmp:
        with Store(Path(tmp) / "rag.db", dim=dim) as store:
            store.stamp("test-model", dim, "fake-1")
            for index in range(5):
                store.put_cache(
                    f"hash{index}",
                    [(f"текст {index}", 1, 1)],
                    [fake_vector(index + 1, dim)],
                )
            store.commit()
            versions, chunks = store.cache_stats()
            check("в кеше пять версий", versions, 5)
            check("в кеше пять фрагментов", chunks, 5)

            # Состарим три записи и почистим по возрасту.
            store.conn.execute(
                "UPDATE chunk_cache SET last_used = 0 "
                "WHERE content_hash IN ('hash0','hash1','hash2')"
            )
            removed = store.gc_cache(max_age_days=1)
            store.commit()
            check("старые записи удалены", removed, 3)
            check("свежие остались", store.cache_stats()[0], 2)

            # Лимит по количеству версий.
            store.gc_cache(max_age_days=10_000, max_files=1)
            store.commit()
            check("лимит по объёму соблюдён", store.cache_stats()[0], 1)

    # Мёртвые версии сверх доли от живого индекса: живой файл из одного
    # фрагмента, его версия — самая старая в кеше и всё равно остаётся.
    with tempfile.TemporaryDirectory() as tmp:
        with Store(Path(tmp) / "rag.db", dim=dim) as store:
            store.stamp("test-model", dim, "fake-1")
            record = FileRecord(path="live.md", hash="live", size=5, mtime=1.0)
            store.add_file("live.md", record, [("живой", 1, 1)],
                           [fake_vector(1, dim)], in_tokensave=False)
            store.put_cache("live", [("живой", 1, 1)], [fake_vector(1, dim)])
            for index in range(4):
                store.put_cache(
                    f"dead{index}",
                    [(f"старый {index}", 1, 1)],
                    [fake_vector(index + 2, dim)],
                )
            for content_hash, age in (("live", 400), ("dead0", 300),
                                      ("dead1", 200), ("dead2", 100)):
                store.conn.execute(
                    "UPDATE chunk_cache SET last_used = last_used - ? WHERE content_hash = ?",
                    (age, content_hash),
                )
            store.commit()

            removed = store.gc_cache(max_age_days=10_000, max_dead_ratio=4, min_dead_chunks=0)
            check("мёртвые на пределе не тронуты", removed, 0)

            # Предел 3 при четырёх мёртвых: срез до половины предела, иначе
            # каждая новая версия запускала бы VACUUM.
            removed = store.gc_cache(max_age_days=10_000, max_dead_ratio=3, min_dead_chunks=0)
            kept = {row["content_hash"] for row in store.conn.execute(
                "SELECT content_hash FROM chunk_cache")}
            check("срезаны старые мёртвые версии", removed, 3)
            check("остались живая и самая свежая мёртвая", kept, {"live", "dead3"})


def test_sync_lock() -> None:
    print("\n--- замок на проект ---")

    from ragsave.indexer import (
        SyncInProgress, holder_pid, index_project, read_progress, sync_lock,
    )

    original_dim = config.EMBED_DIM
    config.EMBED_DIM = FakeEmbedder.dim
    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True,
                           capture_output=True)
            (root / "a.md").write_text("# a", encoding="utf-8")
            lock_path = root / ".ragsave" / ".sync.lock"

            # Замок держит «другой процесс» (тот же файл, что и у хука).
            with sync_lock(lock_path):
                try:
                    index_project(root=root, embedder=FakeEmbedder())
                    check_true("занятый проект отклоняется", False, "ожидался SyncInProgress")
                except SyncInProgress as exc:
                    check_true("занятый проект отклоняется",
                               "another sync is already in progress" in str(exc),
                               str(exc))
                    check_true("в сообщении есть PID держателя", "PID" in str(exc))

            again = root / ".ragsave" / ".sync.again"
            check_true("отказ оставил отметку на повтор", again.exists())

            # Замок отпущен — индексация проходит, а после неё замок свободен.
            report = index_project(root=root, embedder=FakeEmbedder())
            check("после освобождения замка индексация идёт", report.added, 1)
            check_true("отметка снята", not again.exists())

            # Ход синка публикуется для `ragsave sync` у занятого замка; в конце
            # в файле остаётся последний кадр.
            progress = root / ".ragsave" / ".sync.progress"
            seen = []
            frames = []

            def record(done, total, detail):
                seen.append(read_progress(progress))
                frames.append((done, total, detail))

            (root / "b.md").write_text("# b", encoding="utf-8")
            index_project(root=root, embedder=FakeEmbedder(), tick=record)
            check("ход синка опубликован с PID", (seen[0] or {}).get("pid"), os.getpid())
            # Эмбеддинг идёт своим баром по фрагментам, а не хвостом бара файлов.
            check("бар эмбеддинга: ожидание модели, затем фрагменты",
                  [f for f in frames if f[1] == 1],
                  [(0, 1, "ждём модель (загрузка — до минуты)"), (1, 1, "эмбеддинг: b.md")])
            last = read_progress(progress) or {}
            check("после синка в файле хода последний кадр",
                  (last.get("done"), last.get("total")), (1, 1))

            check("PID из записи замка", holder_pid("PID 42, начат 2026-10-09 13:15:56"), 42)
            check("запись без PID", holder_pid("неизвестный процесс"), None)
            with sync_lock(lock_path):
                check_true("замок отпущен после индексации", True)

            # Правка после сканирования, пока идёт эмбеддинг, и синк, упёршийся
            # в замок: держатель обязан пройти ещё раз сам.
            class EditsDuringSync(FakeEmbedder):
                def embed_stream(self, texts):
                    if self.calls == 0:
                        (root / "a.md").write_text("# правка во время синка",
                                                   encoding="utf-8")
                        try:
                            index_project(root=root, embedder=FakeEmbedder())
                            check_true("второй синк упирается в замок", False)
                        except SyncInProgress:
                            check_true("второй синк упирается в замок", True)
                    return super().embed_stream(texts)

            (root / "a.md").write_text("# до синка", encoding="utf-8")
            racing = index_project(root=root, embedder=EditsDuringSync())
            check("правка подхвачена повторным проходом", racing.updated, 2)
            with Store(root / ".ragsave" / "rag.db", dim=FakeEmbedder.dim) as store:
                text = store.conn.execute(
                    "SELECT text FROM chunks WHERE path='a.md'").fetchone()["text"]
            check("в индексе правка, а не версия первого прохода",
                  text, "# правка во время синка")
            check_true("после повтора отметки нет", not again.exists())
    finally:
        config.EMBED_DIM = original_dim


def test_busy_sync() -> None:
    print("\n--- ragsave sync при занятом замке ---")

    import io
    import signal
    import threading
    import time
    import types

    from ragsave import cli, indexer
    from ragsave.config import ProjectPaths
    from ragsave.indexer import _publishing_tick, sync_lock

    original = (config.EMBED_DIM, indexer.Embedder, os.kill, subprocess.run,
                cli.read_progress, cli.index_project, signal.getsignal(signal.SIGTERM))
    config.EMBED_DIM = FakeEmbedder.dim
    indexer.Embedder = FakeEmbedder

    def run(root: Path, *flags: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        saved = sys.stdout, sys.stderr
        sys.stdout, sys.stderr = out, err
        try:
            code = cli.main(["sync", *flags, str(root)])
        finally:
            sys.stdout, sys.stderr = saved
        return code, out.getvalue(), err.getvalue()

    def hold(paths: ProjectPaths, work) -> threading.Thread:
        """Другой синк: держит замок в потоке, пока идёт work()."""
        ready = threading.Event()

        def body() -> None:
            with sync_lock(paths.lock):
                ready.set()
                work()

        thread = threading.Thread(target=body)
        thread.start()
        ready.wait(5)
        return thread

    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True,
                           capture_output=True)
            (root / "a.md").write_text("# a", encoding="utf-8")
            paths = ProjectPaths(root=root)

            release = threading.Event()
            thread = hold(paths, lambda: release.wait(10))
            started = time.monotonic()
            code, _, _ = run(root, "--quiet")
            check("--quiet при занятом замке — код 3", code, cli.EXIT_BUSY)
            check_true("--quiet не ждёт", time.monotonic() - started < 0.5)
            release.set()
            thread.join()

            # Без --quiet: рисует ход держателя, ждёт его конца и проходит сам.
            # Последний кадр (3/3) попадает в файл только через flush —
            # троттлинг его пропускает.
            again_seen = []

            def sync_work() -> None:
                publish = _publishing_tick(paths.progress, lambda done, total, detail: None)
                publish(1, 3, "чужой: a.md")
                time.sleep(1.2)
                publish(2, 3, "чужой: b.md")
                publish(3, 3, "чужой: готово")
                publish.flush()
                again_seen.append(paths.again_mark.exists())

            paths.again_mark.unlink(missing_ok=True)
            thread = hold(paths, sync_work)
            code, out, err = run(root)
            thread.join()
            check("ждал чужой синк и прошёл сам", code, 0)
            check_true("свой итог в JSON", '"added": 1' in out, out)
            check_true("виден ход держателя", "чужой: a.md" in err, err)
            check_true("бар дорисован до последнего кадра", "100% (3/3)" in err, err)
            check_true("свой проход после чужого", "свой проход" in err, err)
            check("наблюдатель не ставит .sync.again", again_seen, [False])

            # Хук взял замок между пробой и попыткой: не молчать в замке, а
            # снова смотреть его ход.
            real_index = cli.index_project
            raced = []

            def racing_index(**kwargs):
                if not raced:
                    raced.append(hold(paths, lambda: time.sleep(1)))
                return real_index(**kwargs)

            cli.index_project = racing_index
            (root / "b.md").write_text("# b", encoding="utf-8")
            code, out, err = run(root)
            cli.index_project = real_index
            raced[0].join()
            check("после перехвата замка прошёл сам", code, 0)
            check_true("перехвативший замок виден", "его ход" in err, err)
            check_true("перехват не потерял правку", '"added": 1' in out, out)

            # Ctrl+C наблюдателя останавливает CLI-синк: SIGTERM держателю.
            kills = []

            def fake_kill(pid: int, sig: int) -> None:
                kills.append((pid, sig))
                release.set()

            def interrupt(path: Path):
                raise KeyboardInterrupt

            real_run = original[3]

            def ps_says(command: str):
                def fake_run(argv, *args, **kwargs):
                    if argv[0] != "ps":
                        return real_run(argv, *args, **kwargs)
                    return types.SimpleNamespace(stdout=command)
                return fake_run

            os.kill, cli.read_progress = fake_kill, interrupt
            subprocess.run = ps_says("/venv/bin/python /venv/bin/ragsave sync --quiet /p\n")
            release.clear()
            thread = hold(paths, lambda: release.wait(10))
            code, _, err = run(root)
            thread.join()
            check("Ctrl+C останавливает чужой синк — код 4", code, cli.EXIT_CANCELLED)
            check("SIGTERM ушёл держателю", kills, [(os.getpid(), signal.SIGTERM)])

            kills.clear()
            subprocess.run = ps_says("/venv/bin/python /venv/bin/ragsave serve\n")
            release.clear()
            thread = hold(paths, lambda: release.wait(10))
            code, _, err = run(root)
            release.set()
            thread.join()
            check("rag_index сервера не трогает — код 3", code, cli.EXIT_BUSY)
            check("серверу SIGTERM не шлёт", kills, [])
            check_true("объясняет, почему не остановил", "не CLI-синк" in err, err)
    finally:
        (config.EMBED_DIM, indexer.Embedder, os.kill, subprocess.run,
         cli.read_progress, cli.index_project, sigterm) = original
        signal.signal(signal.SIGTERM, sigterm)


def test_sync_state() -> None:
    print("\n--- состояние автосинка ---")

    from ragsave import server
    from ragsave.config import ProjectPaths
    from ragsave.indexer import index_project, sync_lock, sync_state

    original_dim, original_embedder = config.EMBED_DIM, server._embedder
    config.EMBED_DIM = FakeEmbedder.dim
    server._embedder = FakeEmbedder()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True,
                           capture_output=True)
            (root / "a.md").write_text("# деплой", encoding="utf-8")
            index_project(root=root, embedder=server._embedder)
            paths = ProjectPaths(root=root)

            state = sync_state(paths)
            check("автосинк включён", state["autosync"], "ok")
            check("синк не идёт", state["sync_in_progress"], False)
            check("лога синка нет — last_sync пуст", state["last_sync"], None)

            paths.sync_log.write_text(
                "warning: pooling\n{\n  \"added\": 1,\n  \"errors\": 0\n}\n",
                encoding="utf-8")
            check("отчёт последнего синка",
                  sync_state(paths)["last_sync"]["report"], {"added": 1, "errors": 0})
            paths.sync_log.write_text("Traceback\nRuntimeError: сломалось\n",
                                      encoding="utf-8")
            check("ошибка последнего синка",
                  sync_state(paths)["last_sync"]["error"], "RuntimeError: сломалось")

            with sync_lock(paths.lock):
                holder = sync_state(paths)["sync_in_progress"]
                check_true("идущий синк виден с PID", "PID" in str(holder), str(holder))
                found = server._do_search({"query": "деплой", "project": str(root)})
                check_true("поиск во время синка предупреждает",
                           "идёт синхронизация" in found.content[0].text)
            with sync_lock(paths.lock):
                check_true("проба не держит замок", True)

            found = server._do_search({"query": "деплой", "project": str(root)})
            check_true("ошибка последнего синка не скрывается",
                       "последний фоновый синк завершился ошибкой" in found.content[0].text,
                       found.content[0].text)

            paths.disable_mark.write_text("", encoding="utf-8")
            check("отказ от автосинка виден", sync_state(paths)["autosync"],
                  "disabled (.ragsave-disable)")
            found = server._do_search({"query": "деплой", "project": str(root)})
            check_true("поиск при выключенном автосинке предупреждает",
                       "автосинк выключен" in found.content[0].text)
    finally:
        config.EMBED_DIM, server._embedder = original_dim, original_embedder


def test_index_needs_init() -> None:
    print("\n--- rag_index не строит индекс с нуля ---")

    import asyncio

    import mcp.types as types

    from ragsave import server
    from ragsave.config import ProjectPaths
    from ragsave.indexer import index_project

    original_dim, original_embedder = config.EMBED_DIM, server._embedder
    config.EMBED_DIM = FakeEmbedder.dim
    server._embedder = FakeEmbedder()

    def call(tool: str, root: Path) -> types.CallToolResult:
        params = types.CallToolRequestParams(name=tool, arguments={"project": str(root)})
        return asyncio.run(server.on_call_tool(None, params))

    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True,
                           capture_output=True)
            (root / "a.md").write_text("# деплой", encoding="utf-8")
            paths = ProjectPaths(root=root)

            check_true("поиск без БД не предлагает rag_index",
                       "rag_index" not in call("rag_search", root).content[0].text)
            refused = call("rag_index", root)
            check_true("без БД rag_index отказывает", refused.is_error)
            check_true("отказ указывает на ragsave init",
                       "ragsave init" in refused.content[0].text, refused.content[0].text)
            check_true("БД не создана", not paths.db.exists())
            check("эмбеддинг не запускался", server._embedder.calls, 0)

            index_project(root=root, embedder=server._embedder)
            (root / "b.md").write_text("# миграции", encoding="utf-8")
            updated = call("rag_index", root)
            check_true("готовый индекс rag_index обновляет",
                       not updated.is_error and '"added": 1' in updated.content[0].text,
                       updated.content[0].text)
    finally:
        config.EMBED_DIM, server._embedder = original_dim, original_embedder


def test_idle_unload() -> None:
    print("\n--- выгрузка модели по простою ---")

    import asyncio

    import mcp.types as types

    from ragsave import server
    from ragsave.indexer import index_project

    original = config.EMBED_DIM, config.IDLE_UNLOAD, server._embedder
    config.EMBED_DIM = FakeEmbedder.dim
    server._embedder = FakeEmbedder()

    async def scenario(root: Path, idle: float) -> list[int]:
        """Сколько выгрузок было после каждого шага."""
        config.IDLE_UNLOAD = idle
        server._embedder.unloads = 0
        params = types.CallToolRequestParams(
            name="rag_search", arguments={"query": "деплой", "project": str(root)})
        seen = []
        await server.on_call_tool(None, params)
        seen.append(server._embedder.unloads)
        await asyncio.sleep(0.15)
        await server.on_call_tool(None, params)  # новый вызов сдвигает таймер
        await asyncio.sleep(0.15)
        seen.append(server._embedder.unloads)
        await asyncio.sleep(0.4)
        seen.append(server._embedder.unloads)
        return seen

    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            subprocess.run(["git", "init", "-q", str(root)], check=True,
                           capture_output=True)
            (root / "a.md").write_text("# деплой", encoding="utf-8")
            index_project(root=root, embedder=server._embedder)

            check("модель живёт между близкими вызовами и выгружается после простоя",
                  asyncio.run(scenario(root, 0.25)), [0, 0, 1])
            check("IDLE_UNLOAD=0 — не выгружает", asyncio.run(scenario(root, 0)), [0, 0, 0])
    finally:
        config.EMBED_DIM, config.IDLE_UNLOAD, server._embedder = original


class _Vec(list):
    """Вектор поддельной модели: у numpy-вектора fastembed есть tolist."""

    def tolist(self) -> list[float]:
        return list(self)


class FakeModel:
    """Подмена TextEmbedding для настоящего Embedder."""

    def embed(self, texts, batch_size=None, parallel=None):
        for text in texts:
            yield _Vec(fake_vector(len(text), FakeEmbedder.dim))


def test_daemon() -> None:
    print("\n--- общий демон модели ---")

    import socket
    import threading
    import time

    from ragsave import daemon
    from ragsave.embedder import Embedder

    class Counted(Embedder):
        """Настоящий Embedder, чей _load считает загрузки вместо ONNX."""

        def __init__(self, model_name="intfloat/multilingual-e5-large", **kw):
            super().__init__(model_name, **kw)
            self.loads = 0

        def _load(self):
            self.loads += 1
            return FakeModel()

    class Slow(Counted):
        """Модель, считающая текст за delay секунд: синки дольше таймаута тишины."""

        delay = 0.06

        def _load(self):
            self.loads += 1
            fast, delay = FakeModel(), self.delay

            class _Model:
                def embed(self, texts, batch_size=None, parallel=None):
                    for text in texts:
                        time.sleep(delay)
                        yield from fast.embed([text])

            return _Model()

    original = (config.DAEMON, config.DAEMON_SOCKET, config.DAEMON_START_WAIT,
                config.DAEMON_BATCH, config.DAEMON_INFER_BATCH, config.DAEMON_QUERY_TIMEOUT,
                config.DAEMON_IDLE_TIMEOUT, daemon._spawn, os.environ.get("AI_HOOKS_LOG_DIR"))
    with tempfile.TemporaryDirectory() as tmp:
        sock = Path(tmp) / "embed.sock"
        errors = Path(tmp) / "logs" / "errors.log"
        config.DAEMON, config.DAEMON_SOCKET = True, str(sock)
        config.DAEMON_START_WAIT = 0.3
        # Настоящий демон с настоящей моделью тест не поднимает никогда.
        daemon._spawn = lambda warm=False: None
        os.environ["AI_HOOKS_LOG_DIR"] = str(errors.parent)

        def logged() -> str:
            return errors.read_text(encoding="utf-8") if errors.exists() else ""

        def fake_daemon(drop: bool, count: int) -> list[socket.socket]:
            """Сокет без демона: count соединений рвёт (drop) или держит без ответа.

            Сокет убирается до обрыва — как у демона, выходящего по простою.
            """
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(str(sock))
            listener.listen()
            held: list[socket.socket] = []

            def loop() -> None:
                for _ in range(count):
                    conn, _ = listener.accept()
                    conn.makefile("rb").readline()
                    held.append(conn)
                sock.unlink(missing_ok=True)
                listener.close()
                if drop:
                    for conn in held:
                        conn.close()

            threading.Thread(target=loop, daemon=True).start()
            return held

        def run_daemon(idle: float, kind: type = Counted,
                       warm: bool = False) -> tuple[Counted, threading.Thread]:
            model = kind(use_daemon=False)
            ready = threading.Event()
            serve_forever = daemon._Server.serve_forever

            def serve_ready(server: daemon._Server) -> None:
                ready.set()
                serve_forever(server)

            thread = threading.Thread(target=daemon.serve, daemon=True,
                                      kwargs={"embedder": model, "idle": idle, "warm": warm})
            with patch.object(daemon._Server, "serve_forever", serve_ready):
                thread.start()
                if not ready.wait(timeout=5):
                    raise TimeoutError("Test daemon did not start listening")
            return model, thread

        try:
            local = Counted(use_daemon=False)
            texts = ["деплой", "сервер почты", "ci", "миграции базы", "а"]

            config.DAEMON_BATCH = 2
            takeover = Counted()
            pending = takeover.embed_stream(iter(texts))
            prefix = [next(pending), next(pending)]
            served, thread = run_daemon(idle=1.5)
            check("синк переходит на появившийся демон без потери векторов",
                  prefix + list(pending), local.embed_passages(texts))
            check("после перехода локальная модель синка выгружена",
                  (takeover.loads, takeover._model), (1, None))
            first, second = Counted(), Counted()
            check("вектор запроса через демон совпадает с локальным",
                  first.embed_query("деплой"), local.embed_query("деплой"))
            config.DAEMON_BATCH = 2
            check("поток пачками через демон — те же векторы и порядок",
                  list(second.embed_stream(iter(texts))), local.embed_passages(texts))
            check("два клиента — одна загрузка модели, у клиентов ни одной",
                  (served.loads, first.loads, second.loads), (1, 0, 0))
            check("второй демон упирается в замок и выходит",
                  daemon.serve(embedder=Counted(use_daemon=False), idle=1.5), 0)

            # Куски демона — из фрагментов близкой длины, ответ — в порядке запроса.
            seen: list[list[str]] = []

            class Recorded:
                def embed_passages(self, part):
                    seen.append(list(part))
                    return [[float(len(t))] for t in part]

            config.DAEMON_INFER_BATCH = 2
            got = daemon._Engine(Recorded()).embed("passage", texts)
            config.DAEMON_INFER_BATCH = original[4]
            check("куски демона — по длине, векторы — в порядке запроса",
                  (seen, got),
                  ([["а", "ci"], ["деплой", "сервер почты"], ["миграции базы"]],
                   [[float(len(t))] for t in texts]))

            config.DAEMON = False
            off = Counted()
            off.embed_query("деплой")
            check("RAGSAVE_DAEMON=0 — своя модель", off.loads, 1)
            config.DAEMON = True

            other = Counted("sentence-transformers/all-MiniLM-L6-v2")
            other.embed_query("деплой")
            other.embed_query("сервер")
            check_true("чужая модель — отказ, своя модель, одна строка в логе",
                       other.loads == 1 and logged().count("демон держит") == 1,
                       f"loads={other.loads} log={logged()!r}")
            check("демон полной модели не подгружал чужую", served.loads, 1)

            thread.join(timeout=5)
            check_true("простой — демон вышел и убрал сокет",
                       not thread.is_alive() and not sock.exists())

            spawns = []
            daemon._spawn = lambda warm=False: spawns.append(warm)
            quiet = Counted()
            list(quiet.embed_stream(texts))
            check("синк без демона — не поднимает его, своя модель, лог не растёт",
                  (len(spawns), quiet.loads, logged().count("\n")), (0, 1, 1))
            lonely = Counted()
            try:
                lonely.embed_query("деплой")
                failure = ""
            except daemon.DaemonFailed as exc:
                failure = str(exc)
            check_true("демон не поднялся — понятная ошибка, своей модели нет",
                       len(spawns) == 1 and lonely.loads == 0 and "не поднялся" in failure,
                       f"spawns={len(spawns)} loads={lonely.loads} failure={failure!r}")

            # Сокет упавшего демона: файл есть, слушателя нет.
            stale = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            stale.bind(str(sock))
            stale.close()
            started = []
            daemon._spawn = lambda warm=False: started.append(run_daemon(idle=0.3, warm=warm))
            revived = Counted()
            revived.embed_query("деплой")
            check("устаревший сокет — демон поднимается и отвечает",
                  (len(started), revived.loads, started[0][0].loads if started else None),
                  (1, 0, 1))
            if started:
                started[0][1].join(timeout=5)

            # Демон уходит по простою: запрос из backlog получает обрыв, а замок
            # ещё держит уходящий. Повтор поднимает новый демон, тот дожидается замка.
            import fcntl

            config.DAEMON_START_WAIT = 2.0
            leaving = (sock.with_suffix(".lock")).open("a")
            fcntl.flock(leaving, fcntl.LOCK_EX)
            threading.Timer(0.3, leaving.close).start()
            fake_daemon(drop=True, count=1)
            started.clear()
            raced = Counted()
            check("обрыв на выходе демона — новый демон отвечает, своей модели нет",
                  (raced.embed_query("деплой"), raced.loads, len(started)),
                  (local.embed_query("деплой"), 0, 1))
            if started:
                started[0][1].join(timeout=5)

            # Прогрев: демона нет — поднять с моделью сразу; жив — не трогать.
            config.DAEMON_START_WAIT = 2.0
            started.clear()
            warmed = daemon.warm()
            deadline = time.monotonic() + 3
            while started and started[0][0].loads == 0 and time.monotonic() < deadline:
                time.sleep(0.02)
            check("warm без демона — демон поднят и грузит модель до запроса",
                  (warmed, len(started), started[0][0].loads if started else None),
                  (True, 1, 1))
            again = daemon.warm()
            client = Counted()
            client.embed_query("деплой")
            check("warm при живом демоне — второго не поднимает; запрос без новой загрузки",
                  (again, len(started), started[0][0].loads, client.loads), (True, 1, 1, 0))
            if started:
                started[0][1].join(timeout=5)

            # Правка кода пакета: демон выходит при первой паузе, а не держит старый код.
            stamps = iter([1.0])
            with patch.object(daemon, "_CODE_CHECK_SECONDS", 0), patch.object(
                daemon, "_code_stamp", side_effect=lambda: next(stamps, 2.0)
            ):
                served, thread = run_daemon(idle=0)
                thread.join(timeout=5)
                check_true("код пакета обновился — демон вышел и убрал сокет",
                           not thread.is_alive() and not sock.exists())

            # Ротация daemon.log: крупный уходит в .1, мелкий остаётся.
            log = Path(tmp) / "daemon.log"
            log.write_bytes(b"x" * (config.DAEMON_LOG_LIMIT + 1))
            daemon._rotate_log(log)
            rotated = (log.exists(), log.with_name("daemon.log.1").exists())
            log.write_bytes(b"x")
            daemon._rotate_log(log)
            check("daemon.log больше лимита — в .1, меньше — на месте",
                  (rotated, log.exists()), ((False, True), True))

            # Демон молчит: поиск и синк падают после одного повтора, модель не грузят.
            config.DAEMON_QUERY_TIMEOUT = config.DAEMON_IDLE_TIMEOUT = 0.2
            for name, call in (("поиск", lambda m: m.embed_query("деплой")),
                               ("синк", lambda m: list(m.embed_stream(texts)))):
                held = fake_daemon(drop=False, count=2)
                mute = Counted()
                begun = time.monotonic()
                try:
                    call(mute)
                    failure = ""
                except daemon.DaemonFailed as exc:
                    failure = str(exc)
                spent = time.monotonic() - begun
                for conn in held:
                    conn.close()
                check_true(f"молчащий демон — {name} падает за два таймаута без своей модели",
                           "не ответил дважды" in failure and mute.loads == 0 and spent < 1.5,
                           f"failure={failure!r} loads={mute.loads} spent={spent:.2f}")

            # Очередь синков: каждый дольше таймаута тишины, но пульс после каждого
            # куска, своего или чужого, держит их живыми.
            config.DAEMON_INFER_BATCH, config.DAEMON_BATCH = 1, len(texts)
            served, thread = run_daemon(idle=1.0, kind=Slow)
            queued = [Counted() for _ in range(4)]
            results: list = [None] * len(queued)

            def sync(index: int) -> None:
                try:
                    results[index] = list(queued[index].embed_stream(texts))
                except daemon.DaemonFailed as exc:
                    results[index] = str(exc)

            workers = [threading.Thread(target=sync, args=(i,)) for i in range(len(queued))]
            begun = time.monotonic()
            for worker in workers:
                worker.start()
            for worker in workers:
                worker.join(timeout=10)
            spent = time.monotonic() - begun
            expected = local.embed_passages(texts)
            check_true("четыре синка в очереди дольше таймаута — все досчитаны демоном",
                       all(r == expected for r in results) and spent > 0.2 * 4
                       and sum(q.loads for q in queued) == 0,
                       f"spent={spent:.2f} results={[r if isinstance(r, str) else len(r) for r in results]}")
            thread.join(timeout=5)
        finally:
            (config.DAEMON, config.DAEMON_SOCKET, config.DAEMON_START_WAIT,
             config.DAEMON_BATCH, config.DAEMON_INFER_BATCH, config.DAEMON_QUERY_TIMEOUT,
             config.DAEMON_IDLE_TIMEOUT, daemon._spawn, log_dir) = original
            if log_dir is None:
                os.environ.pop("AI_HOOKS_LOG_DIR", None)
            else:
                os.environ["AI_HOOKS_LOG_DIR"] = log_dir


def test_fts_query() -> None:
    print("\n--- разбор запроса FTS ---")

    check("пустой запрос", _fts_query("   "), "")
    check("обычные слова", _fts_query("деплой сервер"), '"деплой" OR "сервер"')
    check_true(
        "спецсимволы FTS не ломают запрос",
        _fts_query('котик - "звезда" * OR (') .count('"') % 2 == 0,
    )
    check_true("однобуквенные отбрасываются", "а" not in _fts_query("а деплой"))


def test_tool_annotations() -> None:
    print("\n--- пометки инструментов MCP ---")
    from ragsave import server

    hints = {
        tool.name: tool.annotations.read_only_hint if tool.annotations else None
        for tool in server.TOOLS
    }
    check("rag_search только читает", hints.get("rag_search"), True)
    check("rag_status только читает", hints.get("rag_status"), True)
    check("rag_index без пометки", hints.get("rag_index"), None)


def test_progress_bar() -> None:
    import io
    import shutil

    from ragsave import cli

    print("\n--- прогресс-бар ---")

    def draw(columns: int, steps) -> str:
        original = shutil.get_terminal_size, sys.stderr
        shutil.get_terminal_size = lambda fallback=(100, 20): os.terminal_size((columns, 20))
        sys.stderr = out = io.StringIO()
        try:
            bar = cli._make_bar(min_interval=0)
            steps(bar)
        finally:
            shutil.get_terminal_size, sys.stderr = original
        return out.getvalue()

    def frames(bar) -> None:
        bar(1, 3773, "src/components/very/long/path/to/some/file.tsx")
        bar(3773, 3773, "готово")

    for columns in (57, 50, 20):
        text = draw(columns, frames)
        visible = [line for chunk in text.replace("\033[K", "").split("\r")
                   for line in chunk.split("\n")]
        widest = max(len(line) for line in visible)
        check_true(f"кадр влезает в {columns} колонок", widest <= columns - 1,
                   f"ширина {widest}")
    check_true("в широком окне деталь видна", "готово" in draw(120, frames))

    def summary(bar) -> None:
        frames(bar)
        bar.say("без изменений: 3748")
        bar.finish()

    check_true(
        "строка итога стирает кадр, finish не даёт пустой строки",
        draw(57, summary).endswith("\033[K\r\033[K[ragsave] без изменений: 3748\n"),
    )

    def cancelled(bar) -> None:
        frames(bar)
        bar.finish()
        bar.finish()

    check_true("finish оставляет кадр и переводит строку один раз",
               draw(57, cancelled).endswith("█" * 10 + "] 100% (3773/3773)     0с\033[K\n"))

    import threading

    from ragsave.indexer import _heartbeat

    # Пока модель молчит, бар повторяет последний кадр — часы идут.
    repeated = threading.Event()
    beats = []

    def bump(done, total, detail):
        beats.append((done, total, detail))
        if len(beats) >= 3:
            repeated.set()

    with _heartbeat(bump, every=0.01) as beat:
        beat(0, 56, "ждём модель")
        check_true("кадр повторяется без новых вызовов", repeated.wait(5))
    check_true("повторяется последний кадр", set(beats) == {(0, 56, "ждём модель")},
               str(beats[:3]))


def test_device() -> None:
    from types import SimpleNamespace

    from ragsave import embedder
    from ragsave.embedder import Embedder, _use_cuda

    print("\n--- выбор GPU/CPU ---")

    class FakeOrt:
        def __init__(self, providers: list[str], broken: bool = False) -> None:
            self.providers, self.preloaded, self.broken = providers, 0, broken

        def get_available_providers(self) -> list[str]:
            return self.providers

        def preload_dlls(self) -> None:
            self.preloaded += 1
            if self.broken:
                raise OSError("libcudnn.so.9: cannot open shared object file")

    def raises(fn) -> bool:
        try:
            fn()
        except RuntimeError:
            return True
        return False

    gpu, cpu = ["CUDAExecutionProvider", "CPUExecutionProvider"], ["CPUExecutionProvider"]
    original = config.EMBED_DEVICE
    try:
        config.EMBED_DEVICE = "auto"
        ort = FakeOrt(gpu)
        check("auto с CUDA — GPU", _use_cuda(ort), True)
        check("CUDA-библиотеки подгружены до сессии", ort.preloaded, 1)
        ort = FakeOrt(cpu)
        check("auto без CUDA — CPU", _use_cuda(ort), False)
        check("без CUDA библиотеки не грузятся", ort.preloaded, 0)
        check("auto: preload_dlls упал — CPU, не падение", _use_cuda(FakeOrt(gpu, broken=True)), False)

        config.EMBED_DEVICE = "cpu"
        ort = FakeOrt(gpu)
        check("cpu при живой CUDA — CPU", _use_cuda(ort), False)
        check("cpu не трогает CUDA-библиотеки", ort.preloaded, 0)

        config.EMBED_DEVICE = "cuda"
        check_true("cuda без CUDA падает, а не уходит на CPU",
                   raises(lambda: _use_cuda(FakeOrt(cpu))))
        check_true("cuda: preload_dlls упал — падение",
                   raises(lambda: _use_cuda(FakeOrt(gpu, broken=True))))
    finally:
        config.EMBED_DEVICE = original

    # CUDA в сборке есть, но сессия села на CPU (мёртвый драйвер): устройство —
    # по сессии, а не по запрошенному.
    def fake_model(providers: list[str] | None):
        session = None if providers is None else SimpleNamespace(get_providers=lambda: providers)
        return SimpleNamespace(model=SimpleNamespace(model=session))

    saved = (embedder._import_onnxruntime_quietly, embedder._use_cuda)
    import fastembed
    saved_te = fastembed.TextEmbedding
    try:
        embedder._import_onnxruntime_quietly = lambda: None
        embedder._use_cuda = lambda ort: True
        session_providers: list = [cpu]
        fastembed.TextEmbedding = lambda **kwargs: fake_model(session_providers[0])

        config.EMBED_DEVICE = "auto"
        enc = Embedder(use_daemon=False)
        enc.warmup()
        check("auto: сессия на CPU — device cpu", enc.device, "cpu")
        session_providers[0] = gpu
        enc = Embedder(use_daemon=False)
        enc.warmup()
        check("auto: сессия на GPU — device cuda", enc.device, "cuda")
        session_providers[0] = None
        enc = Embedder(use_daemon=False)
        enc.warmup()
        check("сессии не видно — по запрошенному", enc.device, "cuda")

        config.EMBED_DEVICE = "cuda"
        session_providers[0] = cpu
        check_true("cuda: сессия на CPU — падение",
                   raises(lambda: Embedder(use_daemon=False).warmup()))
    finally:
        embedder._import_onnxruntime_quietly, embedder._use_cuda = saved
        fastembed.TextEmbedding = saved_te
        config.EMBED_DEVICE = original


def main() -> int:
    # Живой демон машины тестам не нужен: test_daemon включает свой на временном сокете.
    config.DAEMON = False
    test_chunker()
    test_file_filters()
    test_project_root()
    test_store_search()
    test_indexer()
    test_branch_cache()
    test_engine_version()
    test_cache_gc()
    test_sync_lock()
    test_busy_sync()
    test_sync_state()
    test_index_needs_init()
    test_idle_unload()
    test_daemon()
    test_fts_query()
    test_tool_annotations()
    test_progress_bar()
    test_device()
    print(f"\n=== {PASSED} passed, {FAILED} failed ===")
    return 1 if FAILED else 0


if __name__ == "__main__":
    raise SystemExit(main())
