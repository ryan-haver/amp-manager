"""Optional Windows launcher for one licensed Docker game fixture."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


TARGET = "AMP Manager Docker Lab/runtime"
ROOT = Path(__file__).resolve().parent.parent
ACCEPT = "--accept-minecraft-eula"
EXECUTE = "--execute"


class LabError(Exception):
    pass


def runtime_input(api):
    # Exact, dedicated entry only. Do not search the Windows vault, use a
    # controller service login, prompt, or persist any credential.
    try:
        item = api.CredRead(TARGET, api.CRED_TYPE_GENERIC, 0)
    except Exception:
        raise LabError("runtime-entry-unavailable") from None
    if (item.get("TargetName") != TARGET or item.get("UserName") != "runtime"
            or item.get("Type") != api.CRED_TYPE_GENERIC):
        raise LabError("runtime-entry-mismatch")
    blob = item.get("CredentialBlob")
    try:
        key = blob.decode("utf-16-le") if isinstance(blob, bytes) else blob
        if not isinstance(key, str) or not re.fullmatch("[a-zA-Z0-9-]{16,128}", key):
            raise LabError("invalid-runtime-input")
        return key.encode("ascii")
    except UnicodeError:
        raise LabError("invalid-runtime-input") from None


def methods(profile, names):
    ref = ROOT / "packages" / "amp-client" / "spec" / (profile + ".json")
    schema = json.loads(ref.read_text(encoding="utf-8"))
    allowed = {f"{group}/{name}" for group, contract in schema.items() for name in contract}
    if not isinstance(names, list) or names != sorted(set(names)) or not allowed.issuperset(names):
        raise LabError("invalid-method-evidence")
    return {"declared": len(allowed), "succeeded": len(names), "methods": names}


def report(output, status, accepted):
    # No subprocess error text, server content, activation results or input
    # values reach the operator. Reconstruct the report from typed fields.
    raw = json.loads(output)
    name = raw.get("name", "")
    phase = raw.get("phase")
    if (not re.fullmatch(r"mm-amp-lab-[0-9a-f]{12}", name)
            or phase not in ("desktop", "network", "create", "start", "install", "quick",
                             "transport", "receivers", "checks", "complete")):
        raise LabError("invalid-lab-report")
    result = {"name": name, "phase": phase, "removed": raw.get("removed") is True,
              "loggedOut": raw.get("loggedOut") is True, "passed": False}
    size = raw.get("layerBytes")
    if type(size) is int and 0 <= size < 2**53:
        result["layerBytes"] = size
    if "controller" in raw:
        result["controller"] = methods("2.8.0.8-controller", raw["controller"])
    failure = raw.get("failure") or {}
    if failure:
        group = failure.get("group")
        if group in ("session", "ready", "ownerReads", "runtime", "minecraft", "event", "restored"):
            result["failedGroup"] = group
        method = failure.get("method")
        if method:
            result["lastControllerMethod"] = methods("2.8.0.8-controller", [method])["methods"][0]
        reason = failure.get("kind")
        if reason in ("request-failed", "timeout", "catalog", "declaration", "runtime-edition",
                      "activation-unconfirmed", "defaults-unconfirmed", "binding", "capacity",
                      "creation-response", "creation-pending", "creation-unconfirmed", "unexpected-inventory",
                      "manager-identity", "unexpected-fleet", "manager-state", "game-active", "game-busy",
                      "game-session", "manager-logout", "task-outcome", "webhook-unavailable"):
            result["failure"] = reason
    game = raw.get("game")
    if game:
        proof = methods("2.8.0.10-minecraft", game["methods"])
        if (game.get("loggedOut") is not True or game.get("scope") != "docker-minecraft"
                or game.get("fileRestored") is not True or game.get("worldReloaded") is not accepted
                or game.get("parameters") != 209 or game.get("version") != "2.8.0.10"):
            raise LabError("invalid-game-evidence")
        result["game"] = dict(proof, fileRestored=True, loggedOut=True, worldReloaded=accepted)
    if raw.get("unconfirmed"):
        result["unconfirmed"] = len(raw["unconfirmed"])
    elif (status == 0 and phase == "complete" and raw.get("passed") is True and not failure
          and result["removed"] and result["loggedOut"] and game and "controller" in result):
        common = {"Core/Login", "Core/Logout", "Core/GetModuleInfo", "Core/GetAPISpec"}
        controller = {"Core/ActivateAMPLicence", "ADSModule/CreateInstance", "ADSModule/ManageInstance",
                      "ADSModule/StopInstance", "ADSModule/DeleteInstance"}
        required = {"Core/GetStatus", "FileManagerPlugin/ReadFileChunk", "FileManagerPlugin/WriteFileChunk"}
        if accepted:
            required.update({"MinecraftModule/AcceptEULA", "Core/UpdateApplication", "Core/Start", "Core/Stop",
                             "Core/Restart", "Core/SendConsoleMessage"})
        result["passed"] = ((common | controller).issubset(result["controller"]["methods"])
                            and (common | required).issubset(result["game"]["methods"]))
    return result


def launch(flags, api=None, run=subprocess.run):
    if not flags:
        return {"mode": "plan", "target": "new Docker Desktop Linux container",
                "runtime": TARGET, "managers": 1, "gameRequires": ACCEPT, "ports": [], "hostMounts": []}
    if flags not in ([EXECUTE], [EXECUTE, ACCEPT]):
        raise LabError("usage: python -P -B scripts/amp-docker-runtime.py [--execute [--accept-minecraft-eula]]")
    if sys.platform != "win32":
        raise LabError("requires-windows-docker-desktop")
    if api is None:
        try:
            import win32cred as api
        except ImportError:
            raise LabError("requires-pywin32") from None
    node = shutil.which("node.exe")
    if not node:
        raise LabError("node-required")
    cmd = [node, str(ROOT / "scripts" / "amp-docker-runtime.mjs"), "--runtime-stdin", *flags[1:]]
    allowed = {"SYSTEMROOT", "COMSPEC", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA",
               "PROGRAMDATA", "PROGRAMFILES", "USERPROFILE", "PATH", "PATHEXT", "WINDIR"}
    env = {name: value for name, value in os.environ.items() if name.upper() in allowed}
    key = runtime_input(api)
    child = run(cmd, cwd=ROOT, env=env, input=key, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                check=False, creationflags=subprocess.CREATE_NO_WINDOW)
    if child.returncode not in (0, 1) or not child.stdout or len(child.stdout) > 65536 or key in child.stdout:
        raise LabError("runtime-process-failed")
    return report(child.stdout, child.returncode, ACCEPT in flags)


def main():
    try:
        result = launch(sys.argv[1:])
    except LabError as error:
        print(json.dumps({"passed": False, "failure": str(error)}))
        return 2
    except Exception:
        print(json.dumps({"passed": False, "failure": "runtime-launch-failed"}))
        return 2
    print(json.dumps(result, indent=2))
    return 0 if result.get("mode") == "plan" or result.get("passed") else 1


if __name__ == "__main__":
    sys.exit(main())
