from __future__ import annotations

import logging
import os
import subprocess
import threading
import uuid
from dataclasses import dataclass
from pathlib import Path

INTERVAL = 5
STEPS = (1, 3, 6, 8, 10)
TIMEOUT = 2
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Sample:
    total: int
    busy: int
    own_us: int

    @classmethod
    def read(cls, group: Path) -> Sample:
        with Path("/proc/stat").open(encoding="ascii") as stream:
            fields = stream.readline().split()
        if len(fields) < 9 or fields[0] != "cpu":
            raise ValueError("invalid /proc/stat")
        ticks = list(map(int, fields[1:9]))
        stats = dict(line.split() for line in (group / "cpu.stat").read_text(encoding="ascii").splitlines())
        return cls(sum(ticks), sum(ticks) - ticks[3] - ticks[4], int(stats["usage_usec"]))

    def target(self, before: Sample, hz: int) -> int:
        total = self.total - before.total
        busy = self.busy - before.busy
        own = self.own_us - before.own_us
        if total <= 0 or busy < 0 or busy > total or own < 0:
            raise ValueError("invalid CPU counters")
        other = max(0, busy * 1_000_000 - own * hz)
        band = min(4, other * 5 // (total * 1_000_000))
        return STEPS[-1 - band]


def _run(*args: str) -> None:
    subprocess.run(args, check=True, timeout=TIMEOUT, stdout=subprocess.DEVNULL,
                   stderr=subprocess.PIPE, stdin=subprocess.DEVNULL)


def _scope() -> Path:
    unit = f"ragsave-{uuid.uuid4().hex}.scope"
    _run("busctl", "--user", "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1",
         "org.freedesktop.systemd1.Manager", "StartTransientUnit", "ssa(sv)a(sa(sv))",
         unit, "fail", "2", "PIDs", "au", "1", str(os.getpid()), "CPUQuotaPerSecUSec", "t", "1000000", "0")
    for _ in range(25):
        for line in Path("/proc/self/cgroup").read_text(encoding="utf-8").splitlines():
            if line.startswith("0::/") and line.endswith("/" + unit):
                group = Path("/sys/fs/cgroup") / line[4:]
                if _quota(group) == 1:
                    return group
        threading.Event().wait(0.02)
    raise OSError("private CPU scope unavailable")


def _quota(group: Path) -> int:
    quota, period = map(int, (group / "cpu.max").read_text(encoding="ascii").split())
    if period <= 0 or quota % period:
        raise ValueError("unexpected cpu.max")
    return quota // period


class Budget:
    def __init__(self, group: Path):
        self.group = group
        self.limit = min(STEPS[-1], len(os.sched_getaffinity(0)))
        self.hz = os.sysconf("SC_CLK_TCK")
        self.previous = Sample.read(group)
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._watch, daemon=True)

    def update(self, sample: Sample) -> None:
        before, self.previous = self.previous, sample
        target = min(self.limit, sample.target(before, self.hz))
        current = _quota(self.group)
        if current < target:
            target = min(target, next(step for step in STEPS if step > current))
        if target != current:
            _run("systemctl", "--user", "set-property", "--runtime", self.group.name,
                 f"CPUQuota={target * 100}%")
            if _quota(self.group) != target:
                raise OSError("CPU quota did not change")

    def _watch(self) -> None:
        while not self.stop.wait(INTERVAL):
            try:
                self.update(Sample.read(self.group))
            except (OSError, ValueError, KeyError, subprocess.SubprocessError):
                log.warning("RAGSave: CPU budget update failed", exc_info=True)
            except Exception:
                log.exception("RAGSave: unexpected CPU monitor failure")
                return

    def close(self) -> None:
        self.stop.set()
        self.thread.join(timeout=TIMEOUT + 1)


def start() -> Budget | None:
    try:
        budget = Budget(_scope())
        budget.thread.start()
        return budget
    except (OSError, ValueError, KeyError, AttributeError, RuntimeError, subprocess.SubprocessError):
        log.warning("RAGSave: CPU scope unavailable, using one thread", exc_info=True)
        return None
