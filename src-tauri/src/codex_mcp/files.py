"""由 SSH 独立通道运行。脚本固定，工具、目录、相对路径及正文只从 stdin 读取。"""

import fcntl
import json
import os
import stat
import sys

LIMIT = 256 * 1024
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_NONBLOCK | os.O_NOFOLLOW
BLOCKED = ("proc", "sys", "dev")


# 仅接受普通路径分量，列表里也不展示无法安全回传的名称。
def valid(name):
    return (
        name not in ("", ".", "..")
        and not any(c in name for c in "/\\:")
        and not any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in name)
        and not any(0xD800 <= ord(c) <= 0xDFFF for c in name)
        and len(name.encode("utf-8")) <= 255
    )


# 逐层打开目录且禁止跟随链接。指定目录授权还要固定授权目录的设备号。
def descend(fd, parts, device=None):
    for part in parts:
        if not valid(part):
            raise ValueError
        child = os.open(part, DIR, dir_fd=fd)
        if device is not None and os.fstat(child).st_dev != device:
            raise ValueError
        os.close(fd)
        fd = child
    return fd


# 普通文件必须只有一个名字，避免越过授权边界读写其他位置的硬链接。
def regular(info, device):
    return (
        stat.S_ISREG(info.st_mode)
        and info.st_nlink == 1
        and (device is None or info.st_dev == device)
    )


# 第 201 项只用来判断截断，避免把整个目录装入内存。
def listing(fd, device, machine_root=False):
    items = []
    with os.scandir(fd) as entries:
        for entry in entries:
            if not valid(entry.name) or (machine_root and entry.name in BLOCKED):
                continue
            try:
                info = entry.stat(follow_symlinks=False)
            except FileNotFoundError:
                # 目录扫描期间外部程序可能已移走该文件。
                continue
            if stat.S_ISDIR(info.st_mode) and (device is None or info.st_dev == device):
                items.append((entry.name, None))
            elif regular(info, device):
                items.append((entry.name, info.st_size))
            if len(items) > 200:
                break
    return items


# 校验新旧正文，拒绝二进制文件及超出上限的内容。
def text(data):
    if len(data) > LIMIT:
        raise ValueError
    value = data.decode("utf-8")
    if any((ord(c) < 32 and c not in "\n\r\t") or 127 <= ord(c) <= 159 for c in value):
        raise ValueError
    return value


# 仅使用已打开的文件句柄写入，原地更新不带 O_CREAT 或 O_TRUNC。
def write(fd, data):
    os.lseek(fd, 0, os.SEEK_SET)
    view = memoryview(data)
    while view:
        count = os.write(fd, view)
        if not count:
            raise OSError
        view = view[count:]
    os.ftruncate(fd, len(data))


# 使用排他创建；写入失败时只清理本次创建的同一文件。
def create(parent, name, data, device):
    fd = os.open(name, FILE | os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=parent)
    info = os.fstat(fd)
    if not regular(info, device):
        raise ValueError
    try:
        write(fd, data)
    except OSError:
        current = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if os.path.samestat(info, current):
            os.unlink(name, dir_fd=parent)
        raise
    return True


# 打开前后复核身份和类型；更新、删除只接受已存在的普通文本文件。
def existing(parent, name, tool, data, device):
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not regular(info, device) or info.st_size > LIMIT:
        raise ValueError
    mode = os.O_RDWR if tool == "ssh_update" else os.O_RDONLY
    fd = os.open(name, FILE | mode, dir_fd=parent)
    opened = os.fstat(fd)
    if not regular(opened, device) or not os.path.samestat(info, opened):
        raise ValueError
    with os.fdopen(fd, "rb", closefd=False) as stream:
        original = stream.read(LIMIT + 1)
    value = text(original)
    current = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if (
        not regular(current, device)
        or not os.path.samestat(info, current)
        or current.st_ctime_ns != info.st_ctime_ns
        or len(original) != current.st_size
    ):
        raise ValueError
    if tool == "ssh_read":
        return value
    if tool == "ssh_delete":
        os.unlink(name, dir_fd=parent)
    elif tool == "ssh_update":
        try:
            write(fd, data)
        except OSError:
            write(fd, original)
            raise
    else:
        raise ValueError
    return True


# 每个通道只接收一次请求，进程退出时内核会关闭所有剩余句柄。
def run(tool, root, path, content):
    if not root.startswith("/") or root.split("/")[1] in BLOCKED:
        raise ValueError
    if os.scandir not in os.supports_fd or os.stat not in os.supports_follow_symlinks:
        raise ValueError
    machine = root == "/"
    parent = descend(os.open("/", DIR), [] if machine else root[1:].split("/"))
    if tool == "validate":
        return True
    # 整机授权可以访问独立挂载的普通目录。仅移除一个前导斜杠，拒绝空分量。
    device = None if machine else os.fstat(parent).st_dev
    if tool == "ssh_list" and (path in ("", ".") or (machine and path == "/")):
        parts = []
    else:
        parts = (path[1:] if machine and path.startswith("/") else path).split("/")
    if machine and parts and parts[0] in BLOCKED:
        raise ValueError
    if tool != "ssh_list" and (not parts or not valid(parts[-1])):
        raise ValueError
    parent = descend(parent, parts if tool == "ssh_list" else parts[:-1], device)
    # 不同 SSH 通道共享目录锁，读写冲突时立即失败。进程退出后自动释放。
    lock = fcntl.LOCK_SH if tool in ("ssh_list", "ssh_read") else fcntl.LOCK_EX
    fcntl.flock(parent, lock | fcntl.LOCK_NB)
    if tool == "ssh_list":
        return listing(parent, device, machine and not parts)
    data = content.encode("utf-8")
    text(data)
    if tool == "ssh_create":
        return create(parent, parts[-1], data, device)
    return existing(parent, parts[-1], tool, data, device)


if __name__ == "__main__":
    try:
        result = run(*json.load(sys.stdin))
        sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
    except Exception:
        sys.exit(1)
