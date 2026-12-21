"""Internal stdio transport for the isolated Docker lab. No host listeners."""
import base64
import http.client
import json
import os
import re
import resource
import subprocess
import sys
import time

LIMIT = 32 * 1024 * 1024
API = re.compile(r"/API/(?:ADSModule/Servers/[0-9a-fA-F-]{36}/API/)?[A-Za-z0-9_]+/[A-Za-z0-9_]+")


def quick():
    if os.path.exists(".ampdata/instances/ADS01"):
        return 2
    credential = sys.stdin.buffer.readline(128)
    if not re.fullmatch(rb"[0-9a-f]{64}Va!2\n", credential):
        return 2
    # AMP's password file option can read an anonymous, inherited pipe.
    # Nothing goes into a Docker environment variable, file or command line.
    read_fd, write_fd = os.pipe()
    try:
        os.write(write_fd, credential)
    finally:
        os.close(write_fd)
    try:
        env = dict(os.environ, AMP_ADMIN_PASSWORD_FILE=f"/proc/self/fd/{read_fd}", AMP_QUICK_NONINTERACTIVE="1")
        result = subprocess.run(
            ["ampinstmgr", "quick", "LabOwner", "", "127.0.0.1", "8080"],
            env=env, pass_fds=(read_fd,), stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=420, check=False,
        )
    finally:
        os.close(read_fd)
    if result.returncode:
        return 3
    for _ in range(90):
        try:
            headers = {"Content-Type": "application/json", "Accept": "application/json"}
            code, body = send("/API/Core/GetModuleInfo", headers, "{}")
            if code == 200 and json.loads(body).get("LocalLoginEnabled") is True:
                return 0
        except (OSError, ValueError, http.client.HTTPException):
            pass
        time.sleep(1)
    return 4


def send(path, headers, body):
    if not API.fullmatch(path) or not isinstance(body, str) or len(body.encode()) > LIMIT:
        raise ValueError()
    if set(headers) - {"Accept", "Authorization", "Content-Type"}:
        raise ValueError()
    connection = http.client.HTTPConnection("127.0.0.1", 8080, timeout=65)
    try:
        connection.request("POST", path, body.encode(), headers)
        response = connection.getresponse()
        raw = response.read(LIMIT + 1)
        if len(raw) > LIMIT or 300 <= response.status < 400:
            raise ValueError()
        return response.status, raw
    finally:
        connection.close()


def transport():
    print("ready", flush=True)
    for line in sys.stdin.buffer:
        try:
            status, body = send(*json.loads(line))
            print(json.dumps([status, base64.b64encode(body).decode()]), flush=True)
        except (ValueError, TypeError, OSError, http.client.HTTPException):
            # One reply per request. No retry or provider data in errors.
            print("failed", flush=True)


def main():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    os.umask(0o077)
    if os.getuid() != 1001 or os.getcwd() != "/home/amp" or not os.path.exists("/.dockerenv"):
        return 1
    if sys.argv[1:] == ["quick"]:
        return quick()
    if sys.argv[1:] == ["transport"]:
        return transport()
    return 1


if __name__ == "__main__":
    sys.exit(main())
