"""No Windows credential store, Docker socket or live AMP connection is used."""
import contextlib
import io
import json
from pathlib import Path
import runpy
import subprocess
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

mod = runpy.run_path(str(Path(__file__).with_name("amp-docker-runtime.py")))
launch, report = mod["launch"], mod["report"]
LabError, execute, accept = mod["LabError"], mod["EXECUTE"], mod["ACCEPT"]
fake_key = "no-such-activation-000"


def mock_api(**override):
    entry = {"TargetName": mod["TARGET"], "UserName": "runtime", "Type": 1,
             "CredentialBlob": fake_key.encode("utf-16-le")}
    return SimpleNamespace(CRED_TYPE_GENERIC=1, CredRead=Mock(return_value={**entry, **override}))


def evidence(accepted=False):
    common = ["Core/Login", "Core/Logout", "Core/GetModuleInfo", "Core/GetAPISpec"]
    game = ["Core/GetStatus", "FileManagerPlugin/ReadFileChunk", "FileManagerPlugin/WriteFileChunk"]
    if accepted:
        game.extend(["MinecraftModule/AcceptEULA", "Core/UpdateApplication", "Core/Start",
                     "Core/Stop", "Core/Restart", "Core/SendConsoleMessage"])
    return {"name": "mm-amp-lab-12345678abcd", "phase": "complete", "passed": True,
            "removed": True, "layerBytes": 42, "loggedOut": True, "unconfirmed": [],
            "controller": sorted(common + ["Core/ActivateAMPLicence", "ADSModule/CreateInstance",
                                           "ADSModule/ManageInstance", "ADSModule/StopInstance",
                                           "ADSModule/DeleteInstance"]),
            "game": {"scope": "docker-minecraft", "methods": sorted(common + game),
                     "version": "2.8.0.10", "parameters": 209, "loggedOut": True,
                     "worldReloaded": accepted, "fileRestored": True}}


class DockerRuntimeTests(unittest.TestCase):
    def test_plan_and_invalid_options_need_neither_credentials_nor_engine(self):
        api, run = mock_api(), Mock()
        self.assertEqual(launch([], api, run)["mode"], "plan")
        for flags in ([accept], [execute, "--host"], [execute, execute], [execute, accept, accept]):
            with self.assertRaises(LabError):
                launch(flags, api, run)
        api.CredRead.assert_not_called()
        run.assert_not_called()

    def test_unavailable_dependencies_do_not_access_the_vault(self):
        api = mock_api()
        with patch("sys.platform", "linux"), self.assertRaisesRegex(LabError, "requires-windows"):
            launch([execute], api)
        with patch("sys.platform", "win32"), patch.dict("sys.modules", {"win32cred": None}), \
                self.assertRaisesRegex(LabError, "requires-pywin32"):
            launch([execute])
        with patch("sys.platform", "win32"), patch("shutil.which", return_value=None), \
                self.assertRaisesRegex(LabError, "node-required"):
            launch([execute], api)
        api.CredRead.assert_not_called()

    def test_cli_returns_only_fixed_errors_and_nonzero_status_on_failure(self):
        main = mod["main"]
        for outcome, expected in (({"mode": "plan"}, 0), ({"passed": True}, 0), ({"passed": False}, 1),
                                  (LabError("runtime-entry-unavailable"), 2), (OSError("private-data"), 2)):
            program = Mock(return_value=outcome) if isinstance(outcome, dict) else Mock(side_effect=outcome)
            buf = io.StringIO()
            with patch.dict(main.__globals__, {"launch": program}), contextlib.redirect_stdout(buf):
                self.assertEqual(main(), expected)
            self.assertNotIn("private-data", buf.getvalue())
            result = json.loads(buf.getvalue())
            if expected:
                self.assertFalse(result["passed"])

    def test_report_rejects_unknown_resources_and_projects_only_fixed_failure_labels(self):
        for change in ({"name": "another-container"}, {"phase": "arbitrary"}):
            with self.assertRaisesRegex(LabError, "invalid-lab-report"):
                report(json.dumps({**evidence(), **change}), 0, False)
        data = evidence()
        data["failure"] = {"group": "runtime", "kind": "runtime-edition", "method": "Core/ActivateAMPLicence",
                           "private": "never-include"}
        result = report(json.dumps(data), 1, False)
        self.assertEqual(result["failure"], "runtime-edition")
        self.assertEqual(result["failedGroup"], "runtime")
        self.assertEqual(result["lastControllerMethod"], "Core/ActivateAMPLicence")
        self.assertNotIn("never-include", str(result))
        minimal = {"name": "mm-amp-lab-12345678abcd", "phase": "install", "removed": True,
                   "loggedOut": False, "layerBytes": -1, "failure": {"group": "unknown", "kind": "unknown"}}
        minimal_result = report(json.dumps(minimal), 1, False)
        self.assertFalse(minimal_result["passed"])
        self.assertNotIn("layerBytes", minimal_result)
        self.assertNotIn("controller", minimal_result)
        self.assertNotIn("failedGroup", minimal_result)
        self.assertNotIn("lastControllerMethod", minimal_result)
        self.assertNotIn("game", minimal_result)
        buf = io.StringIO()
        with patch("sys.argv", ["amp-docker-runtime.py"]), contextlib.redirect_stdout(buf):
            with self.assertRaises(SystemExit) as exited:
                runpy.run_path(str(Path(__file__).with_name("amp-docker-runtime.py")), run_name="__main__")
        self.assertEqual(exited.exception.code, 0)
        self.assertEqual(json.loads(buf.getvalue())["mode"], "plan")

    def test_reject_missing_mismatched_or_malformed_entry(self):
        missing = mock_api()
        missing.CredRead.side_effect = OSError("untrusted-windows-error")
        for api in (missing, mock_api(TargetName="other"), mock_api(Type=2), mock_api(UserName="admin"),
                    mock_api(CredentialBlob="bad"), mock_api(CredentialBlob=b"\x01"),
                    mock_api(CredentialBlob=fake_key + "\n"), mock_api(CredentialBlob="x" * 129)):
            with self.assertRaises(LabError) as ctx:
                mod["runtime_input"](api)
            self.assertNotIn("untrusted", str(ctx.exception))
            api.CredRead.assert_called_once_with(mod["TARGET"], 1, 0)

    @patch("sys.platform", "win32")
    @patch("shutil.which", return_value="node.exe")
    @patch.object(subprocess, "CREATE_NO_WINDOW", 0x08000000, create=True)
    @patch.dict("os.environ", {"AMP_API_URL": "other", "NODE_OPTIONS": "--inspect", "AMP_PASSWORD": "old"})
    def test_run_uses_only_private_input_and_fixed_command(self, _node):
        for accepted in (False, True):
            api = mock_api()
            data = {**evidence(accepted), "raw": "do-not-return"}
            cmd = [execute, accept] if accepted else [execute]
            run = Mock(return_value=SimpleNamespace(stdout=json.dumps(data).encode(), returncode=0))
            result = launch(cmd, api, run)
            api.CredRead.assert_called_once_with(mod["TARGET"], 1, 0)
            run.assert_called_once()
            args, options = run.call_args
            self.assertEqual(args[0][2:], ["--runtime-stdin", *cmd[1:]])
            self.assertEqual(Path(args[0][1]).name, "amp-docker-runtime.mjs")
            self.assertEqual(options["input"], fake_key.encode("ascii"))
            self.assertEqual(options["stderr"], subprocess.DEVNULL)
            self.assertEqual(options["creationflags"], 0x08000000)
            self.assertFalse({"AMP_PASSWORD", "AMP_API_URL", "NODE_OPTIONS"}.intersection(options["env"]))
            self.assertNotIn(fake_key, str([args, options["env"], result]))
            self.assertNotIn("do-not-return", str(result))
            self.assertTrue(result["passed"])
            run.return_value.stdout = json.dumps({**data, "echo": fake_key}).encode()
            with self.assertRaisesRegex(LabError, "runtime-process-failed"):
                launch(cmd, api, run)

    def test_no_partial_success_or_untrusted_messages(self):
        for fault in ({"removed": False}, {"loggedOut": False}, {"phase": "install"},
                      {"unconfirmed": ["private-data"]}, {"controller": []},
                      {"failure": {"kind": "private-data", "group": "runtime", "method": "Core/ActivateAMPLicence"}}):
            result = report(json.dumps({**evidence(), **fault}), 0, False)
            self.assertFalse(result["passed"])
            self.assertNotIn("private-data", str(result))
        self.assertFalse(report(json.dumps(evidence()), 1, False)["passed"])

    def test_reject_unverified_game_and_mixed_scopes(self):
        for field, value in (("loggedOut", False), ("fileRestored", False), ("worldReloaded", True),
                             ("parameters", 208), ("scope", "docker-controller"),
                             ("methods", ["ADSModule/DeleteInstance"]), ("methods", ["Core/Start", "Core/Start"])):
            data = evidence()
            data["game"][field] = value
            with self.assertRaises(LabError):
                report(json.dumps(data), 0, False)
        data = evidence(True)
        data["game"]["methods"].remove("MinecraftModule/AcceptEULA")
        self.assertFalse(report(json.dumps(data), 0, True)["passed"])


if __name__ == "__main__":
    unittest.main()
