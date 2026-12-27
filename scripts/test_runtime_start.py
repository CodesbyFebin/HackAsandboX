"""Reject runtime CLI boundary overrides before touching dependencies or DB."""
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class StartupArguments(unittest.TestCase):
    def run_script(self, *args):
        return subprocess.run(["bash", str(ROOT / "scripts/start-runtime.sh"), *args],
                              capture_output=True, text=True, timeout=10)

    def test_help_is_read_only(self):
        result = self.run_script("--help")
        self.assertEqual(result.returncode, 0)
        self.assertIn("loopback only", result.stdout)

    def test_rejects_bind_and_mode_overrides(self):
        for args in [("--ip", "0.0.0.0"), ("--remote",), ("--config", "unsafe.json"),
                     ("--port", "8789", "--remote"), ("--inspector-port", "9000")]:
            with self.subTest(args=args):
                result = self.run_script(*args)
                self.assertEqual(result.returncode, 2)
                self.assertIn("Usage:", result.stderr)

    def test_rejects_invalid_ports(self):
        for args in [("--port",), ("--port", "0"), ("--port", "65536"),
                     ("--port", "-1"), ("--port", "00"), ("--port", "xyz"),
                     ("--port", "100000000000000000000000000")]:
            with self.subTest(args=args):
                result = self.run_script(*args)
                self.assertEqual(result.returncode, 2)
                self.assertIn("Usage:", result.stderr)


if __name__ == "__main__":
    unittest.main()
