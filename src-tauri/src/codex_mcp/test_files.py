"""使用临时目录验证 SSH 工具实际发送的脚本，不需要连接远端。"""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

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
