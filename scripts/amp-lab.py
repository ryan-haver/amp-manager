"""Launch the project's AMP checks using an environment or a Windows service login.

Run setup interactively once on Windows. The Windows service-login entry is
bound to the exact HTTPS base URL. No login material belongs in command arguments.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
EXERCISES = ("files", "sync", "chunks", "closeupload", "legacyappend", "appendtrial", "appendopen", "uploadfolder", "folderbase64", "uploadstatus", "resumepart", "exclusion", "zipfolder",
             "archive", "backup", "inventory", "inspect", "restore", "sticky",
             "gameplan", "gameconfig", "configure", "layout", "metadata", "install", "release",
             "boot", "reload", "resources", "store", "storefilters", "scheduleplan", "auditwindow", "emptyhistory", "emptyplayer", "manageraccess", "intervaltrial", "taskplace", "runwait", "runstamp", "emptystamp", "eventempty", "eventreturn", "protocol", "worldplan", "snapshot", "stageworld", "playback", "deploy", "deployrunning", "diagnostics", "versions", "settingscache", "manifest", "backupspace", "backupcopy", "integrity", "forceexit", "sleepcycle", "scorepulse", "pause", "cycle", "adslabel", "adsview", "adspause", "recoverview")
TOKEN = re.compile(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}")
ACCOUNT = re.compile(r"[^:\s\x00-\x1f\x7f]{1,128}")
BATCH = re.compile(r"[a-zA-Z0-9]{4,10}")


class LabError(Exception):
    """Fixed, non-sensitive diagnostic for the operator."""


def controller_url(raw: str) -> str:
    try:
        parsed = urlsplit(raw)
        if (not parsed.hostname or parsed.username is not None or parsed.password is not None
                or re.search(r"[\\?#\s\x00-\x1f\x7f]", raw) or not raw.isascii()
                or parsed.scheme != "https" and not (
                    parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "localhost", "::1"})):
            raise LabError("invalid-controller-url")
        if parsed.port == 0 or any(part in (".", "..") for part in parsed.path.split("/")):
            raise LabError("invalid-controller-url")
        return f"{parsed.scheme}://{parsed.netloc.lower()}{parsed.path.rstrip('/')}"
    except ValueError:
        raise LabError("invalid-controller-url") from None


def service_pair(username: str, token: str) -> tuple[str, str]:
    if ":" in token:
        embedded, token = token.split(":", 1)
        if username and username != embedded:
            raise LabError("service-account-mismatch")
        username = embedded
    if not ACCOUNT.fullmatch(username) or not TOKEN.fullmatch(token):
        raise LabError("expected-amp-service-login")
    return username, token


class WindowsLogin:
    """Select one Windows generic entry for the configured controller."""

    def __init__(self, url: str, *, hostname_entry: bool = False):
        if not url.startswith("https://") or sys.platform != "win32":
            raise LabError("windows-login-requires-https-on-windows")
        try:
            import pywintypes
            import win32cred
        except ImportError:
            raise LabError("windows-login-requires-pywin32") from None
        self.api = win32cred
        self.error = pywintypes.error
        self.url = url
        self.target = "AMP Manager Lab/" + url
        self.hostname_entry = hostname_entry
        if hostname_entry:
            host = urlsplit(url).hostname
            # A bare DNS name cannot distinguish ports or installations under
            # different paths. Only a root HTTPS controller is eligible.
            if not host or url != "https://" + host or not re.fullmatch(r"[a-z0-9.-]+", host):
                raise LabError("hostname-login-requires-root-https")
            self.target = host

    def read(self) -> tuple[str, str] | None:
        api = self.api
        try:
            item = api.CredRead(self.target, api.CRED_TYPE_GENERIC, 0)
        except self.error as error:
            if error.winerror == 1168:  # ERROR_NOT_FOUND
                return None
            raise LabError("windows-login-unavailable") from None
        if item.get("TargetName") != self.target:
            raise LabError("controller-login-target-mismatch")
        blob = item["CredentialBlob"]
        return service_pair(item["UserName"], blob.decode("utf-16-le") if isinstance(blob, bytes) else blob)

    def prompt(self, account: str) -> tuple[tuple[str, str], bool]:
        api = self.api
        flags = (api.CREDUI_FLAGS_GENERIC_CREDENTIALS | api.CREDUI_FLAGS_ALWAYS_SHOW_UI
                 | api.CREDUI_FLAGS_DO_NOT_PERSIST | api.CREDUI_FLAGS_SHOW_SAVE_CHECK_BOX)
        try:
            name, token, save = api.CredUIPromptForCredentials(
                self.target, 0, account or None, None, True, flags,
                {"CaptionText": "AMP Manager Lab",
                 "MessageText": f"AMP service login for {self.url}\n"
                                "Enter the AMP account and use its service token in the password field. "
                                "Save stores it in Windows Credential Manager after AMP confirms sign-in."})
        except self.error as error:
            if error.winerror == 1223:
                raise LabError("cancelled") from None
            raise LabError("windows-login-prompt-unavailable") from None
        if account and name != account:
            raise LabError("service-account-mismatch")
        return service_pair(name, token), bool(save)

    def save(self, pair: tuple[str, str]) -> None:
        if self.hostname_entry:
            raise LabError("hostname-login-read-only")
        api = self.api
        username, token = pair
        # pywin32's CredWrite takes Unicode and encodes the blob itself.
        # CredRead can return the corresponding bytes.
        try:
            api.CredWrite({"Type": api.CRED_TYPE_GENERIC, "TargetName": self.target, "UserName": username,
                           "CredentialBlob": token, "Persist": api.CRED_PERSIST_LOCAL_MACHINE,
                           "Comment": "AMP Manager disposable lab checks on this PC"}, 0)
            if self.read() != pair:
                raise LabError("windows-login-verification-failed")
        except (self.error, TypeError, ValueError):
            raise LabError("windows-login-save-failed") from None


def command(args: argparse.Namespace) -> list[str]:
    if args.action in {"setup", "controller"}:
        return ["scripts/amp-live.mjs", "--authenticated", "--service-login", "--default-reads",
                "--deployment-reads", "--require-full-catalog", "--save-report"]
    if args.action in {"doctor", "acceptance"}:
        if (not args.profile.strip() or args.profile.lstrip().startswith("-")
                or re.search(r"[\x00-\x1f\x7f]", args.profile)):
            raise LabError("invalid-staging-profile")
        scoped = ["--profile", args.profile, "--service-login", "--managed-login"]
        if args.action == "doctor":
            return ["scripts/doctor.mjs", *scoped, "--acceptance", "--live"]
        if not args.execute:
            raise LabError("acceptance-requires-explicit-execute")
        options = ["scripts/acceptance.mjs", *scoped, "--execute"]
        if args.recover is not None:
            if not args.recover.startswith("acceptance-") or not TOKEN.fullmatch(args.recover[11:]):
                raise LabError("invalid-acceptance-action")
            options.extend(["--recover", args.recover])
        return options
    if not BATCH.fullmatch(args.batch):
        raise LabError("invalid-batch")
    if args.action == "reconcile":
        return ["scripts/amp-lab.mjs", "--service-login", "--batch", args.batch, "--reconcile"]
    if args.action == "observe":
        if args.slot not in {"A", "B"}:
            raise LabError("invalid-lab-slot")
        scoped = ["scripts/amp-lab.mjs", "--service-login", "--batch", args.batch, "--recheck", args.slot,
                  "--observe", "--require-full-catalog"]
        if getattr(args, "mcp", False):
            if getattr(args, "manager_status", False):
                raise LabError("invalid-observation-options")
            return [*scoped, "--mcp"]
        return scoped + (["--managed-login"] if getattr(args, "manager_status", False) else [])
    if args.action == "recheck":
        if args.slot not in {"A", "B"}:
            raise LabError("invalid-lab-slot")
        options = ["scripts/amp-lab.mjs", "--service-login", "--batch", args.batch, "--recheck", args.slot,
                   "--managed-login", "--require-full-catalog", "--signatures", "--save-report"]
        if getattr(args, "exercise", None):
            if args.exercise not in EXERCISES:
                raise LabError("invalid-storage-exercise")
            options.extend(["--exercise", args.exercise])
        accept = bool(getattr(args, "accept_minecraft_eula", False))
        if accept != (getattr(args, "exercise", None) == "boot"):
            raise LabError("explicit-minecraft-agreement-required")
        if accept:
            options.append("--accept-minecraft-eula")
        if getattr(args, "checkpoint", None):
            if args.exercise not in {"inspect", "restore", "sticky", "scheduleplan", "emptyhistory", "backupspace", "backupcopy", "integrity"} or not BATCH.fullmatch(args.checkpoint):
                raise LabError("invalid-inspection-label")
            options.extend(["--checkpoint", args.checkpoint])
        run = getattr(args, "deployment_run", None)
        if run is not None:
            if (getattr(args, "exercise", None) not in {"deploy", "deployrunning"}
                    or not isinstance(run, str) or not re.fullmatch(r"[2-9]|[1-9][0-9]", run)):
                raise LabError("invalid-deployment-run")
            options.extend(["--deployment-run", run])
        if args.execute:
            options.append("--execute")
        return options
    if args.action not in {"preview", "execute"}:
        raise LabError("unknown-action")
    options = ["scripts/amp-lab.mjs", "--service-login", "--batch", args.batch,
               "--managed-login", "--require-full-catalog", "--signatures", "--save-report"]
    if getattr(args, "resume", False):
        if args.mode != "template" or args.prior:
            raise LabError("invalid-resume-options")
        options.append("--resume")
    if args.prior:
        if not BATCH.fullmatch(args.prior) or args.prior.lower() == args.batch.lower():
            raise LabError("invalid-prior-batch")
        options.extend(["--check-prior", args.prior])
    if args.mode == "template":
        options.append("--java-template")
    if getattr(args, "manager_reads", False):
        options.append("--manager-reads")
    if args.action == "execute":
        options.append("--execute")
    return options


def run_node(options: list[str], url: str, pair: tuple[str, str]) -> dict:
    node = shutil.which("node")
    if not node:
        raise LabError("missing-node")
    inherited = ("PATH", "SystemRoot", "WINDIR", "USERPROFILE", "HOME", "APPDATA",
                 "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "AMP_STATE_DIR", "AMP_TRUSTED_ROOTS",
                 "AMP_SESSION_TRANSPORT")
    if "--exercise" in options and options[options.index("--exercise") + 1] in ("deploy", "deployrunning"):
        inherited += ("AMP_REMOTE_WORKING_BYTES",)
    if options[0] in {"scripts/doctor.mjs", "scripts/acceptance.mjs"}:
        inherited += ("AMP_PROFILES_PATH", "AMP_REMOTE_WORKING_BYTES")
    env = {name: os.environ[name] for name in inherited if name in os.environ}
    env.update(AMP_API_URL=url, AMP_USERNAME=pair[0], AMP_SERVICE_LOGIN_TOKEN=pair[1],
               NODE_TLS_REJECT_UNAUTHORIZED="1")
    try:
        result = subprocess.run([node, *options], cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        report = json.loads(result.stdout)
        if (not isinstance(report, dict) or type(report.get("success")) is not bool
                or result.returncode != (0 if report["success"] else 1)):
            raise LabError("inspect-private-report-before-retry")
        if b"logout could not be confirmed" in (result.stderr or b""):
            report["logoutUnconfirmed"] = True
        return report
    except (OSError, ValueError):
        raise LabError("inspect-private-report-before-retry") from None


def summary(report: dict) -> dict:
    """Copy counts and fixed outcomes only. Skip account and instance identifiers."""
    login = report.get("authentication", {})
    execution = report.get("execution", {})
    data = {"success": report.get("success") is True,
            "signedIn": login.get("signedIn") is True, "loggedOut": login.get("logout") == "confirmed"}
    for field in ("failure", "reportError"):
        value = report.get(field)
        if isinstance(value, str) and re.fullmatch(r"[a-z][a-z0-9-]{1,79}", value) and not TOKEN.search(value):
            data[field] = value
    if not data["signedIn"]:
        checks = report.get("checks")
        first = checks[0] if isinstance(checks, list) and checks else None
        if (isinstance(first, dict) and first.get("operation") == "Core/Login" and first.get("scope") == "controller"
                and first.get("ok") is False and type(first.get("httpStatus")) is int and 100 <= first["httpStatus"] <= 599):
            data["loginHttpStatus"] = first["httpStatus"]
    for field in ("controllerSucceeded", "failed", "skipped"):
        if type(execution.get(field)) is int:
            data[field] = execution[field]
    if "observation" in report:
        row = report["observation"]
        if isinstance(row.get("mcp"), dict):
            for name in ("catalog", "preview", "identity"):
                data["mcp" + name.title()] = row["mcp"].get(name) is True
            if type(row.get("managerRunning")) is bool:
                data["managerRunning"] = row["managerRunning"]
            return data
        data["managerRunning"] = row.get("managerRunning") is True
        states = ("Stopped", "PreStart", "Configuring", "Starting", "Ready", "Restarting", "Stopping", "Sleeping",
                  "PreparingForSleep", "Waiting", "Installing", "Updating", "AwaitingUserInput", "Failed",
                  "Suspended", "Maintainence", "Indeterminate", "Undefined", "Offline")
        data["matched"] = row.get("matched") is True
        if type(row.get("suspended")) is bool:
            data["suspended"] = row["suspended"]
        if type(row.get("viewDistance")) is int and row["viewDistance"] in (4, 5):
            data["viewDistance"] = row["viewDistance"]
        startup = row.get("startup", {})
        for field in ("hasAgreementFile", "agreement", "world", "properties", "whitelist", "enforcement",
                      "agreementPending", "javaIssue", "addressIssue", "hasReason"):
            if type(startup.get(field)) is bool:
                data[field] = startup[field]
        if type(startup.get("java")) is int and 8 <= startup["java"] <= 99:
            data["java"] = startup["java"]
        if type(row.get("tasks")) is int:
            data["tasks"] = row["tasks"]
            sessions = report.get("managerAuthentication")
            data["managerLogout"] = (isinstance(sessions, list) and len(sessions) == 1
                                     and isinstance(sessions[0], dict) and sessions[0].get("logout") == "confirmed")
        for name in ("game", "status", "detail", "direct"):
            if row.get(name) in states:
                data[name] = row[name]
        return data
    if "managerAuthentication" in report:
        sessions = report["managerAuthentication"]
        data["managerLogins"] = sum(entry.get("signedIn") is True for entry in sessions)
        data["managerLogouts"] = sum(entry.get("logout") == "confirmed" for entry in sessions)
    if "recheck" in report:
        audit = report["recheck"].get("auditWindow")
        if isinstance(audit, dict):
            pages = audit.get("emptyPages")
            if type(pages) is int and 0 <= pages <= 2:
                data["auditEmptyPages"] = pages
        run = report["recheck"].get("deploymentRun")
        if type(run) is int and 2 <= run <= 99:
            data["deploymentRun"] = run
        for section, fields in {
            "upload": ("closed", "appended", "folder", "partial", "resumed", "verified"),
            "uploadObservation": ("markerMatched",),
            "exclusion": ("originalIncluded", "excluded", "restored"),
            "folderZip": ("verified",),
            "storeFilter": ("empty", "changed", "restored"),
            "temporaryBackup": ("created", "deleted", "retained"),
            "backupSpace": ("original", "capacity", "allowed"),
            "manifest": ("verified", "rechecked", "trashed"),
            "schedulePlan": ("tasksMatched",),
            "emptyHistory": ("explicitNull", "verified"),
            "emptyPlayer": ("explicitNull", "verified"),
            "managerAccess": ("bound", "declared", "permitted"),
            "settingsCache": ("refreshed", "retained", "schedulesIntact"),
            "intervalTrial": ("created", "edited", "toggled", "disabled", "deleted", "restored"),
            "eventTrial": ("added", "stable", "deleted", "restored", "reloaded"),
            "scheduledScore": ("owned", "drained", "matched", "confirmed", "deleted"),
            "immediateWait": ("acknowledged", "idle", "verified"),
            "runStamp": ("enabled", "noTasks", "emptyBefore", "accepted", "fresh", "stable", "verified"),
            "taskTrial": ("edited", "reordered", "retainedOrder", "empty"),
            "label": ("ready", "changed", "restored", "verified"),
            "forcedExit": ("owned", "confirmed"),
            "manualSleep": ("owned", "confirmed", "closed"),
            "sleepMode": ("initialOff", "enabled", "restored"),
            "integrity": ("matched", "backupMatched", "idle"),
            "sync": ("seedTargetsChecked", "seeded", "preview", "applied", "converged", "moved", "downloaded"),
            "deployment": ("entry", "baseline", "deployed", "rollback", "resumed", "cleanup", "historyVerified", "copyRestored"),
            "backupPin": ("originalUnpinned", "pinned", "restored"),
        }.items():
            outcomes = report["recheck"].get(section, {})
            if isinstance(outcomes, dict):
                for field in fields:
                    if type(outcomes.get(field)) is bool:
                        data[section + field[0].upper() + field[1:]] = outcomes[field]
        control = report["recheck"].get("managerControl", {})
        if isinstance(control, dict):
            for field in ("initial", "changed", "restored", "reverified"):
                if type(control.get(field)) is bool:
                    data[field] = control[field]
        for field in ("started", "persisted", "stopped", "copied", "appended", "multipart", "trashed", "legacyRead",
                      "archived", "extracted", "backup", "localRecord", "originalsIntact", "smallFixture", "verifiedRoot", "backupRestored",
                      "whitelisted", "configured", "configurationPersisted", "installed", "configurationRetained",
                      "packageVerified", "gameReady", "gameStopped", "eulaFile", "agreementAccepted", "flushed",
                      "worldVerified", "scoreRead", "scoreReloaded", "restarted", "scoreAfterRestart",
                      "endpointVerified", "extractedSave", "downloadVerified", "uploadVerified", "originalWorldIntact",
                      "restoredWorldActive", "restoredScoreVerified", "playedCopyHeld", "versionRetained", "scheduleReviewed"):
            if field in report["recheck"]:
                data[field] = report["recheck"][field] is True
        return data
    for field in ("created", "restored", "stopped", "checksum"):
        data[field] = sum(item.get(field) is True for item in report.get("pair", []))
    return data


def profile_summary(report: dict) -> dict:
    checks = report.get("checks", [])
    return {"success": report.get("success") is True,
            "passed": sum(check.get("ok") is True for check in checks),
            "failed": sum(check.get("ok") is False for check in checks),
            "logoutUnconfirmed": report.get("logoutUnconfirmed") is True,
            "recoveryError": bool(report.get("recoveryError"))}


def launch(args: argparse.Namespace, vault=WindowsLogin, runner=run_node) -> dict:
    url = controller_url(os.environ.get("AMP_API_URL", ""))
    if os.environ.get("NODE_TLS_REJECT_UNAUTHORIZED") == "0":
        raise LabError("verified-tls-required")
    # A fresh process can check whether setup finished without opening another
    # dialog, contacting AMP, or reserving a report for a real batch.
    options = None if args.action == "status" else command(args)
    account = os.environ.get("AMP_USERNAME", "")
    token = os.environ.get("AMP_SERVICE_LOGIN_TOKEN", "")
    save = False
    hostname_entry = getattr(args, "windows_host_login", False)
    if hostname_entry and (args.action == "setup" or token or not ACCOUNT.fullmatch(account)):
        raise LabError("hostname-login-requires-account-only")
    if args.action == "setup":
        store = vault(url)
        if not args.replace and store.read() is not None:
            raise LabError("login-already-configured")
        pair, save = store.prompt(account)
    elif token:
        pair = service_pair(account, token)
    else:
        store = vault(url, hostname_entry=True) if hostname_entry else vault(url)
        pair = store.read()
        if not pair:
            raise LabError("no-amp-lab-login")
        if account and account != pair[0]:
            raise LabError("service-account-mismatch")
    if args.action == "status":
        source = "windows-generic-host" if hostname_entry else "windows-credential-manager"
        return {"success": True, "source": "environment" if token else source}
    report = runner(options, url, pair)
    if args.action in {"doctor", "acceptance"}:
        return profile_summary(report)
    result = summary(report)
    if args.action == "setup":
        result["saved"] = False
        if save and result["signedIn"] and result["loggedOut"]:
            try:
                store.save(pair)
            except LabError as exc:
                result.update(success=False, failure=str(exc))
                return result
            result["saved"] = True
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    setup = commands.add_parser("setup", help="Configure a service login using the Windows credential dialog.")
    setup.add_argument("--replace", action="store_true", help="Rotate this controller's saved lab login after verification.")
    commands.add_parser("status", help="Check local login availability without signing in or displaying account details.")
    commands.add_parser("controller", help="Check AMP declarations and deployment reads.")
    commands.add_parser("reconcile", help="Inspect a prior journal without creating an instance.").add_argument("--batch", required=True)
    observe = commands.add_parser("observe", help="Read the controller's game status for a verified disposable manager.")
    observe.add_argument("--batch", required=True)
    observe.add_argument("--slot", choices=("A", "B"), required=True)
    detail = observe.add_mutually_exclusive_group()
    detail.add_argument("--manager-status", action="store_true", help="Also read the running manager's game state and task count.")
    detail.add_argument("--mcp", action="store_true", help="Verify one manager by ID through the MCP dispatcher with no extra grants.")
    recheck = commands.add_parser("recheck", help="Check a completed pair and optionally verify persistence after a manager restart.")
    recheck.add_argument("--batch", required=True)
    recheck.add_argument("--slot", choices=("A", "B"), required=True)
    recheck.add_argument("--exercise", choices=EXERCISES,
                         help="Select a scoped storage, manager, game or world check for the disposable pair.")
    recheck.add_argument("--checkpoint", help="Label for a read-only schedule or restore inspection, or its later restore.")
    recheck.add_argument("--deployment-run", help="Next deployment number (2 to 99) after verified earlier drills.")
    recheck.add_argument("--accept-minecraft-eula", action="store_true",
                         help="Authorize the Minecraft EULA at https://www.minecraft.net/eula only on the first game boot.")
    recheck.add_argument("--execute", action="store_true")
    doctor = commands.add_parser("doctor", help="Check a disposable staging profile and read manager status.")
    doctor.add_argument("--profile", required=True)
    acceptance = commands.add_parser("acceptance", help="Run or recover the staging drill. This changes the game and files.")
    acceptance.add_argument("--profile", required=True)
    acceptance.add_argument("--execute", action="store_true", required=True)
    acceptance.add_argument("--recover", help="Restore a pending acceptance action instead of starting a new drill.")
    for action in ("preview", "execute"):
        sub = commands.add_parser(action)
        sub.add_argument("--batch", required=True)
        sub.add_argument("--prior")
        sub.add_argument("--mode", choices=("template", "loopback"), default="template")
        sub.add_argument("--manager-reads", action="store_true", help="Check additional metadata and the restored fixture checksum.")
        sub.add_argument("--resume", action="store_true", help="Continue a verified first-manager startup interruption once.")
    for action, sub in commands.choices.items():
        if action != "setup":
            sub.add_argument("--windows-host-login", action="store_true",
                             help="Use the explicitly selected Windows generic hostname entry for a root HTTPS controller.")
    try:
        result = launch(parser.parse_args())
    except LabError as exc:
        result = {"success": False, "failure": str(exc)}
    except Exception:
        result = {"success": False, "failure": "local-launcher-error"}
    print(json.dumps(result))
    return 0 if result["success"] else 1


if __name__ == "__main__":
    sys.exit(main())
