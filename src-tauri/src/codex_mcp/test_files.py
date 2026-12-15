"""使用临时目录验证 SSH 工具实际发送的脚本，不需要连接远端。"""

import json
import os
from pathlib import Path
import runpy
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

SCRIPT = Path(__file__).with_name("files.py").read_text(encoding="utf-8")


@unittest.skipUnless(os.name == "posix", "需要支持 dir_fd 的 POSIX 环境")
class RemoteFiles(unittest.TestCase):
    # 每个用例单独创建授权目录和不在授权范围内的同级文件。
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        self.root = base / "granted"
        self.root.mkdir()
        self.private = base / "private"
        self.private.write_bytes(b"private")
        self.script = runpy.run_path(str(Path(__file__).with_name("files.py")))

    # 同实际通道一样由 stdin 传入 JSON，每次只在独立解释器内执行一次。
    def request(self, tool, path="", text="", denied=False, root=None):
        data = json.dumps([tool, str(root or self.root), path, text], ensure_ascii=False)
        result = subprocess.run(
            [sys.executable, "-I", "-S", "-B", "-X", "utf8", "-c", SCRIPT],
            input=data.encode("utf-8"),
            capture_output=True,
            timeout=20,
        )
        self.assertEqual(result.stderr, b"")
        if denied:
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"")
            return None
        self.assertEqual(result.returncode, 0)
        return json.loads(result.stdout)

    # 仅打开临时目录作为机器根。模拟根和 /srv 与其挂载的子目录属于不同设备。
    def simulated(self, tool, path="", text="", root="/"):
        real_open, real_close, real_fstat = os.open, os.close, os.fstat
        parents = [self.root.stat(), (self.root / "srv").stat()]
        opened = set()

        def open_at(name, *args, dir_fd=None):
            if dir_fd is None:
                self.assertEqual(name, "/")
                name = self.root
            else:
                self.assertIn(dir_fd, opened)
                self.assertNotIn("/", name)
                self.assertNotIn(name, ("", ".", ".."))
            fd = real_open(name, *args, dir_fd=dir_fd)
            opened.add(fd)
            return fd

        def close(fd):
            opened.remove(fd)
            real_close(fd)

        def device_info(fd):
            info = real_fstat(fd)
            if any(os.path.samestat(info, parent) for parent in parents):
                values = list(info)
                values[stat.ST_DEV] += 1
                return os.stat_result(values)
            return info

        with patch("os.open", open_at), patch("os.close", close), patch("os.fstat", device_info):
            try:
                return self.script["run"](tool, root, path, text)
            finally:
                for fd in opened:
                    real_close(fd)

    def test_machine_paths_and_mounts(self):
        (self.root / "srv/data").mkdir(parents=True)
        (self.root / "home").mkdir()
        self.assertTrue(self.simulated("validate"))
        for path in ["", ".", "/"]:
            self.assertEqual(sorted(self.simulated("ssh_list", path)), [("home", None), ("srv", None)])
        self.assertTrue(self.simulated("ssh_create", "/srv/data/note", "ok"))
        self.assertEqual(self.simulated("ssh_read", "srv/data/note"), "ok")
        self.assertTrue(self.simulated("ssh_update", "srv/data/note", "new"))
        self.assertEqual(self.simulated("ssh_read", "/srv/data/note"), "new")
        self.assertEqual(self.simulated("ssh_list", "/srv/data"), [("note", 3)])
        self.assertEqual(self.simulated("ssh_list", root="/srv"), [])
        for path in ["data/note", "/srv/data/note"]:
            with self.assertRaises(ValueError):
                self.simulated("ssh_read", path, root="/srv")
        self.assertTrue(self.simulated("ssh_delete", "/srv/data/note"))
        self.assertFalse((self.root / "srv/data/note").exists())

    def test_machine_rejects_special_entries_and_traversal(self):
        (self.root / "srv").mkdir()
        for name in ("dev", "proc", "sys"):
            (self.root / name).mkdir()
            (self.root / name / "note").write_bytes(b"safe")
            with self.assertRaises(ValueError):
                self.simulated("ssh_list", name)
            with self.assertRaises(ValueError):
                self.simulated("ssh_create", f"/{name}/other", "no")
        os.link(self.private, self.root / "hard")
        os.symlink(self.private, self.root / "link")
        os.symlink(self.root.parent, self.root / "up")
        os.mkfifo(self.root / "pipe")
        self.assertEqual(self.simulated("ssh_list", "/"), [("srv", None)])
        for path in [
            "/", "//srv", "/./note", "/srv/../private", "../private", "/dev/note",
            "proc/note", "/sys/note", "/hard", "link", "/up/private", "/pipe",
        ]:
            for tool in ("ssh_read", "ssh_update", "ssh_delete"):
                with self.subTest(path=path, tool=tool), self.assertRaises((OSError, ValueError)):
                    self.simulated(tool, path, "no")
        self.assertEqual(self.private.read_bytes(), b"private")

    # 检查创建和更新互不越权，以及长文本边界和原地缩短。
    def test_exact_create_and_update(self):
        self.assertTrue(self.request("validate"))
        (self.root / "docs").mkdir()
        name = "docs/说明 ' $file.txt"
        text = "字\r\n\t" + "x" * (256 * 1024 - 6)
        self.request("ssh_update", name, "new", denied=True)
        self.assertTrue(self.request("ssh_create", name, text))
        self.request("ssh_create", name, "overwrite", denied=True)
        self.assertEqual(self.request("ssh_read", name), text)
        self.request("ssh_update", name, text + "x", denied=True)
        self.assertTrue(self.request("ssh_update", name, "short"))
        self.assertEqual((self.root / name).read_bytes(), b"short")
        self.assertTrue(self.request("ssh_delete", name))
        self.assertFalse((self.root / name).exists())
        self.request("ssh_delete", "docs", denied=True)

    # 读锁可共享。独占写锁阻止同目录内的其他请求，其他目录仍可访问。
    def test_directory_locks_coordinate_independent_channels(self):
        import fcntl

        folder = self.root / "docs"
        folder.mkdir()
        (folder / "note").write_bytes(b"ok")
        fd = os.open(folder, os.O_DIRECTORY | os.O_RDONLY)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        self.assertEqual(self.request("ssh_read", "docs/note"), "ok")
        self.assertEqual(self.request("ssh_list", "docs"), [["note", 2]])
        self.request("ssh_create", "docs/new", "new", denied=True)
        self.request("ssh_update", "docs/note", "changed", denied=True)
        self.request("ssh_delete", "docs/note", denied=True)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.request("ssh_read", "docs/note", denied=True)
        self.request("ssh_list", "docs", denied=True)
        self.assertTrue(self.request("ssh_create", "other", "other"))
        fcntl.flock(fd, fcntl.LOCK_UN)
        self.assertEqual(self.request("ssh_read", "docs/note"), "ok")
        self.assertTrue(self.request("ssh_update", "docs/note", "changed"))

    # 外部进程可在 scandir 和 stat 之间移走文件，仅略过已消失的条目。
    def test_listing_skips_vanished_entries(self):
        listing = self.script["listing"]
        gone, kept = Mock(), Mock()
        gone.name, kept.name = "gone", "kept"
        gone.stat.side_effect = FileNotFoundError
        kept.stat.return_value = self.private.stat()
        device = kept.stat.return_value.st_dev
        with patch("os.scandir") as scandir:
            scandir.return_value.__enter__.return_value = [gone, kept]
            self.assertEqual(listing(0, device), [("kept", 7)])
            gone.stat.side_effect = PermissionError
            with self.assertRaises(PermissionError):
                listing(0, device)

    # 目录内外的链接、特殊文件和非文本内容都不能用于读写或删除。
    def test_unsafe_entries_cannot_be_followed_or_replaced(self):
        os.link(self.private, self.root / "hard")
        os.symlink(self.private, self.root / "link")
        os.symlink(self.root.parent, self.root / "up")
        os.mkfifo(self.root / "pipe")
        self.assertEqual(self.request("ssh_list"), [])
        self.request("validate", root=self.root / "up", denied=True)
        self.request("ssh_list", "up", denied=True)
        self.request("ssh_create", "up/new", "blocked", denied=True)
        (self.root / "binary").write_bytes(b"\x00")
        (self.root / "large").write_bytes(b"x" * (256 * 1024 + 1))
        for path in ["../private", "up/private", "link", "hard", "pipe", "binary", "large"]:
            with self.subTest(path=path):
                self.request("ssh_read", path, denied=True)
                self.request("ssh_update", path, "blocked", denied=True)
                self.request("ssh_delete", path, denied=True)
        self.assertEqual(self.private.read_bytes(), b"private")
        self.assertFalse((self.root.parent / "new").exists())


if __name__ == "__main__":
    unittest.main()
