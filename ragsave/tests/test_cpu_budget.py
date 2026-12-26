import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from ragsave import config, cpu_budget, daemon
from ragsave.embedder import Embedder


class CpuBudgetTests(unittest.TestCase):
    def test_scope_must_match_the_unique_unit_of_this_process(self):
        unit = "ragsave-test.scope"
        def contents(path, **kwargs):
            if path == Path("/proc/self/cgroup"):
                return f"0::/user.slice/{unit}\n"
            self.assertEqual(path, Path("/sys/fs/cgroup/user.slice") / unit / "cpu.max")
            return "100000 100000"
        with patch("uuid.uuid4") as uid, patch("subprocess.run") as run, \
                patch.object(Path, "read_text", autospec=True, side_effect=contents):
            uid.return_value.hex = "test"
            self.assertEqual(cpu_budget._scope().name, unit)
            args = run.call_args.args[0]
            self.assertIn(unit, args)
            self.assertEqual(args[args.index("PIDs") + 1:][:3], ("au", "1", str(os.getpid())))
        with patch("subprocess.run"), patch.object(Path, "read_text", return_value="0::/user.slice/other.scope\n"), \
                patch("threading.Event.wait"), self.assertRaises(OSError):
            cpu_budget._scope()

    def test_external_load_excludes_scope_and_obeys_boundaries(self):
        before = cpu_budget.Sample(1000, 100, 10000)
        for load, expected in [(0, 10), (19, 10), (20, 8), (39, 8), (40, 6),
                               (59, 6), (60, 3), (79, 3), (80, 1), (90, 1)]:
            sample = cpu_budget.Sample(1100, 110 + load, 110000)
            self.assertEqual(sample.target(before, 100), expected)
        for invalid in [before, cpu_budget.Sample(1100, 99, 10000), cpu_budget.Sample(1100, 101, 0)]:
            with self.assertRaises(ValueError):
                invalid.target(before, 100)

    def test_quota_changes_only_when_needed_and_recovers_after_failure(self):
        self.assertEqual(cpu_budget.INTERVAL, 5)
        with tempfile.TemporaryDirectory() as tmp, patch("os.sched_getaffinity", return_value=set(range(14)), create=True):
            root = Path(tmp)
            (root / "cpu.stat").write_text("usage_usec 0\n", encoding="ascii")
            quota = root / "cpu.max"
            quota.write_text("100000 100000", encoding="ascii")
            budget = cpu_budget.Budget(root)
            def change(args, **kwargs):
                percent = int(args[-1].split("=")[1].rstrip("%"))
                quota.write_text(f"{percent * 1000} 100000", encoding="ascii")
            with patch("subprocess.run", side_effect=change) as run:
                for load, desired in [(0, 3), (0, 6), (0, 8), (0, 10), (10, 10), (95, 1)]:
                    old = budget.previous
                    budget.update(cpu_budget.Sample(old.total + 100, old.busy + load, old.own_us))
                    self.assertEqual(cpu_budget._quota(root), desired)
                self.assertEqual(run.call_count, 5)
                run.side_effect = subprocess.TimeoutExpired("systemctl", 2)
                old = budget.previous
                with self.assertRaises(subprocess.TimeoutExpired):
                    budget.update(cpu_budget.Sample(old.total + 100, old.busy, old.own_us))
                run.side_effect = change
                budget.update(cpu_budget.Sample(old.total + 200, old.busy, old.own_us))
                self.assertEqual(cpu_budget._quota(root), 3)

    def test_numeric_threads_without_opt_in(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(config, "RAGSAVE_HOME", Path(tmp)), \
                patch.object(config, "DAEMON_SOCKET", str(Path(tmp) / "test.sock")), \
                patch.object(config, "EMBED_THREADS", 4), patch("subprocess.run") as run:
            self.assertEqual(Embedder()._threads, 4)
            self.assertEqual(daemon.serve(idle=0.05), 0)
            run.assert_not_called()

    def test_auto_requests_a_private_scope_and_survives_missing_systemd(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "auto-cpu").touch()
            with patch.object(config, "RAGSAVE_HOME", root), \
                    patch.object(config, "DAEMON_SOCKET", str(root / "test.sock")), \
                    patch("subprocess.run", side_effect=FileNotFoundError) as run:
                with self.assertLogs("ragsave.cpu_budget", level="WARNING") as logs:
                    self.assertEqual(daemon.serve(idle=0.05), 0)
                self.assertIn("one thread", logs.output[0])
                self.assertIn("StartTransientUnit", run.call_args.args[0] if run.called else [])
                self.assertIn(str(os.getpid()), run.call_args.args[0])
