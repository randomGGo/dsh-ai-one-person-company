#!/usr/bin/env python3
import base64
import fcntl
import json
import os
import stat
import struct
import subprocess
import sys
import ctypes


def run(command):
    try:
        result = subprocess.run(command, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                env={**os.environ, "LC_ALL": "C"}, timeout=8)
    except subprocess.TimeoutExpired as error:
        raise ValueError("metadata-operation-timeout") from error
    except subprocess.CalledProcessError as error:
        raise ValueError("metadata-operation-failed") from error
    return result.stdout


def metadata(path):
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("metadata-target-not-regular")
    if sys.platform == "linux":
        names = sorted(os.listxattr(path, follow_symlinks=False))
        values = {name: os.getxattr(path, name, follow_symlinks=False) for name in names}
    elif sys.platform == "darwin":
        libc = ctypes.CDLL(None, use_errno=True)
        listxattr = libc.listxattr
        listxattr.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int]
        listxattr.restype = ctypes.c_ssize_t
        getxattr = libc.getxattr
        getxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t,
                             ctypes.c_uint32, ctypes.c_int]
        getxattr.restype = ctypes.c_ssize_t
        raw_path = os.fsencode(path)
        size = listxattr(raw_path, None, 0, 0)
        if size < 0:
            raise OSError(ctypes.get_errno(), "metadata-xattr-list-failed")
        name_buffer = ctypes.create_string_buffer(size)
        if size and listxattr(raw_path, name_buffer, size, 0) != size:
            raise OSError(ctypes.get_errno(), "metadata-xattr-list-failed")
        names = sorted(name.decode("utf-8", "surrogateescape") for name in name_buffer.raw.split(b"\0") if name)
        values = {}
        for name in names:
            encoded_name = os.fsencode(name)
            value_size = getxattr(raw_path, encoded_name, None, 0, 0, 0)
            if value_size < 0:
                raise OSError(ctypes.get_errno(), "metadata-xattr-read-failed")
            value_buffer = ctypes.create_string_buffer(value_size)
            actual = getxattr(raw_path, encoded_name, value_buffer, value_size, 0, 0)
            if actual != value_size:
                raise OSError(ctypes.get_errno(), "metadata-xattr-read-failed")
            values[name] = value_buffer.raw[:value_size]
    else:
        raise ValueError("metadata-platform-unsupported")
    attrs = {name: base64.b64encode(values[name]).decode("ascii") for name in names}
    acl = None
    if sys.platform == "darwin":
        output = run(["/bin/ls", "-le", path])
        lines = output.splitlines()
        acl = lines[1:]
    if sys.platform == "linux":
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        try:
            flags = bytearray(4)
            fcntl.ioctl(fd, 0x80086601, flags, True)
            file_flags = struct.unpack("I", flags)[0]
        finally:
            os.close(fd)
    elif sys.platform == "darwin":
        file_flags = info.st_flags
    else:
        raise ValueError("metadata-platform-unsupported")
    return {"uid": info.st_uid, "gid": info.st_gid, "mode": stat.S_IMODE(info.st_mode),
            "flags": file_flags, "xattrs": attrs, "acl": acl}


def copy_metadata(source, destination):
    if sys.platform == "linux":
        run(["cp", "--preserve=all", "--", source, destination])
    elif sys.platform == "darwin":
        run(["/usr/bin/ditto", "--rsrc", "--extattr", "--acl", source, destination])
    else:
        raise ValueError("metadata-platform-unsupported")
    if metadata(source) != metadata(destination):
        raise ValueError("metadata-copy-mismatch")
    return metadata(destination)


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "lock":
        fd = os.open(sys.argv[2], os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            print("READY", flush=True)
            sys.stdin.buffer.read()
        finally:
            os.close(fd)
        return
    if len(sys.argv) == 3 and sys.argv[1] == "inspect":
        result = metadata(sys.argv[2])
    elif len(sys.argv) == 4 and sys.argv[1] == "copy":
        result = copy_metadata(sys.argv[2], sys.argv[3])
    else:
        raise ValueError("metadata-helper-arguments-invalid")
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        message = str(error)
        if not message.startswith(("metadata-", "metadata-target-", "metadata-platform-", "metadata-copy-")):
            message = "metadata-helper-failed"
        print(message, file=sys.stderr)
        sys.exit(20)
