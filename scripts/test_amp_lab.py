"""Offline tests of the optional AMP launcher. No Windows login is read or changed."""
import argparse
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch


lab = runpy.run_path(str(Path(__file__).with_name("amp-lab.py")))
URL = "https://fixture.invalid/amp"
USER = "fixture-account"
TOKEN = "11111111-2222-3333-4444-555555555555"
PAIR = (USER, TOKEN)
RESULT = {"success": True, "authentication": {"signedIn": True, "logout": "confirmed"},
          "execution": {"controllerSucceeded": 29}, "pair": [{"created": True, "name": "fixture-private"}]}
FAILURE = lab["LabError"]


class FakeLogin:
    def __init__(self, url):
        self.url = url
        self.value = None
        self.writes = 0
        self.allow_save = True

    def prompt(self, account):
        return PAIR, self.allow_save

    def read(self):
        return self.value

    def save(self, pair):
        self.writes += 1
        self.value = pair


class LabLauncher(unittest.TestCase):
    def setUp(self):
        clean = patch.dict(os.environ, {"AMP_API_URL": URL}, clear=True)
        clean.start()
        self.addCleanup(clean.stop)
        self.store = FakeLogin(URL)
        self.calls = []

    def launch(self, action="setup", report=RESULT, **kwargs):
        def run(options, url, pair):
            self.assertEqual(url, URL)
            self.assertEqual(pair, PAIR)
            self.calls.append(options)
            return report
        return lab["launch"](argparse.Namespace(action=action, replace=False, **kwargs), lambda url: self.store, run)

    def test_save_and_reuse(self):
        self.assertTrue(self.launch()["saved"])
        self.assertEqual(self.launch("status"), {"success": True, "source": "windows-credential-manager"})
        self.assertEqual(len(self.calls), 1)
        self.assertTrue(self.launch("controller")["success"])
        self.launch("preview", batch="Sample1", mode="template", prior="First1")
        self.assertNotIn("--execute", self.calls[-1])
        self.launch("execute", batch="Sample1", mode="template", prior="First1", manager_reads=True)
        self.assertIn("--check-prior", self.calls[-1])
        self.assertIn("--manager-reads", self.calls[-1])
        self.assertIn("--managed-login", self.calls[-1])
        self.assertIn("--java-template", self.calls[-1])
        self.assertIn("--execute", self.calls[-1])
        self.launch("preview", batch="Sample1", mode="template", prior=None, resume=True)
        self.assertIn("--resume", self.calls[-1])
        self.assertNotIn("--execute", self.calls[-1])
        for mode, prior in (("loopback", None), ("template", "First1")):
            with self.assertRaisesRegex(FAILURE, "invalid-resume-options"):
                self.launch("execute", batch="Sample1", mode=mode, prior=prior, resume=True)
        self.launch("reconcile", batch="Sample1")
        self.assertNotIn("--execute", self.calls[-1])
        self.assertEqual(self.store.writes, 1)
        self.assertNotIn(TOKEN, str(self.calls))
        with self.assertRaises(FAILURE):
            self.launch()

    def test_observe_is_read_only(self):
        self.store.value = PAIR
        for flag in (False, True):
            result = self.launch("observe", report={**RESULT, "observation": {"managerRunning": True, "suspended": False, "status": TOKEN,
                "direct": "AwaitingUserInput", "startup": {"java": 25, "world": False, "secret": TOKEN}}},
                batch="Sample1", slot="A", manager_status=flag)
            self.assertNotIn(TOKEN, str(result))
            self.assertEqual(result["direct"], "AwaitingUserInput")
            self.assertEqual(result["java"], 25)
            self.assertIs(result["suspended"], False)
            self.assertEqual("--managed-login" in self.calls[-1], flag)
            self.assertNotIn("--execute", self.calls[-1])
            self.assertNotIn("--save-report", self.calls[-1])

    def test_mcp_observation_is_read_only_and_does_not_assume_stopped(self):
        self.store.value = PAIR
        flags = dict(batch="Sample1", slot="A", mcp=True)
        observation = {"mcp": {"catalog": True, "preview": True, "identity": True, "private": TOKEN}}
        result = self.launch("observe", report={**RESULT, "observation": observation}, **flags)
        self.assertTrue(result["mcpCatalog"] and result["mcpPreview"] and result["mcpIdentity"])
        self.assertNotIn("managerRunning", result)
        self.assertNotIn(TOKEN, str(result))
        self.assertEqual(self.calls[-1][-3:], ["--observe", "--require-full-catalog", "--mcp"])
        self.assertFalse({"--managed-login", "--execute", "--save-report"}.intersection(self.calls[-1]))
        with self.assertRaisesRegex(FAILURE, "invalid-observation-options"):
            self.launch("observe", manager_status=True, **flags)

    def test_login_refusal_summary_only_copies_controller_status_and_fixed_label(self):
        first = {"scope": "controller", "operation": "Core/Login", "ok": False, "httpStatus": 429, "reason": TOKEN}
        failure = {"success": False, "failure": "login-rate-limited", "checks": [first]}
        result = lab["summary"](failure)
        self.assertFalse(result["success"] or result["signedIn"] or result["loggedOut"])
        self.assertEqual(result["failure"], "login-rate-limited")
        self.assertEqual(result["loginHttpStatus"], 429)
        self.assertNotIn(TOKEN, str(result))
        for change in ({"scope": "lab-A"}, {"operation": "Core/Logout"}, {"ok": True}, {"httpStatus": TOKEN},
                       {"httpStatus": 700}, {"httpStatus": True}):
            result = lab["summary"]({**failure, "checks": [{**first, **change}]})
            self.assertNotIn("loginHttpStatus", result)
            self.assertNotIn(TOKEN, str(result))

    def test_recheck_loads_only_a_completed_slot(self):
        self.store.value = PAIR
        for execute in (False, True):
            result = self.launch("recheck", report={**RESULT, "recheck": {"started": execute, "persisted": execute,
                                 "stopped": execute, "private": TOKEN}}, batch="Sample1", slot="B", execute=execute)
            self.assertIn("--recheck", self.calls[-1])
            self.assertIn("B", self.calls[-1])
            self.assertEqual("--execute" in self.calls[-1], execute)
            self.assertEqual(result["persisted"], execute)
            self.assertNotIn(TOKEN, str(result))
        for exercise in ("files", "sync", "chunks", "closeupload", "legacyappend", "appendtrial", "appendopen", "uploadfolder", "folderbase64", "uploadstatus", "resumepart", "exclusion", "zipfolder",
                         "archive", "backup", "inventory", "inspect", "restore", "sticky",
                         "gameplan", "gameconfig", "configure", "layout", "metadata", "install", "release", "store", "resources", "scheduleplan", "auditwindow", "emptyhistory", "emptyplayer", "manageraccess", "intervaltrial", "taskplace", "runwait", "runstamp", "emptystamp", "eventempty", "eventreturn", "settingscache", "adslabel", "storefilters", "manifest", "backupspace", "backupcopy", "integrity", "forceexit", "sleepcycle", "scorepulse", "protocol", "worldplan",
                         "snapshot", "stageworld", "playback", "deploy", "deployrunning", "diagnostics", "versions", "pause", "cycle", "adsview", "adspause", "recoverview"):
            self.launch("recheck", batch="Sample1", slot="A", exercise=exercise, execute=False)
            self.assertEqual(self.calls[-1][-2:], ["--exercise", exercise])
            self.assertNotIn("--execute", self.calls[-1])
        self.launch("recheck", batch="Sample1", slot="A", exercise="boot", accept_minecraft_eula=True, execute=True)
        self.assertIn("--accept-minecraft-eula", self.calls[-1])
        self.launch("recheck", batch="Sample1", slot="A", exercise="reload", execute=True)
        self.assertNotIn("--accept-minecraft-eula", self.calls[-1])
        for exercise, consent in [("boot", False), ("reload", True), ("install", True)]:
            with self.assertRaisesRegex(FAILURE, "explicit-minecraft-agreement-required"):
                self.launch("recheck", batch="Sample1", slot="A", exercise=exercise, accept_minecraft_eula=consent, execute=True)
        self.launch("recheck", batch="Sample1", slot="A", exercise="inspect", checkpoint="Look1", execute=False)
        self.assertIn("--checkpoint", self.calls[-1])
        self.launch("recheck", batch="Sample1", slot="A", exercise="scheduleplan", checkpoint="Read1", execute=False)
        self.assertEqual(self.calls[-1][-2:], ["--checkpoint", "Read1"])
        self.launch("recheck", batch="Sample1", slot="A", exercise="emptyhistory", checkpoint="Read1", execute=False)
        self.assertEqual(self.calls[-1][-2:], ["--checkpoint", "Read1"])
        self.launch("recheck", batch="Sample1", slot="A", exercise="backupspace", checkpoint="Look1", execute=False)
        self.assertEqual(self.calls[-1][-2:], ["--checkpoint", "Look1"])
        with self.assertRaisesRegex(FAILURE, "invalid-inspection-label"):
            self.launch("recheck", batch="Sample1", slot="A", exercise="backup", checkpoint="Look1", execute=True)
        with self.assertRaisesRegex(FAILURE, "invalid-storage-exercise"):
            self.launch("recheck", batch="Sample1", slot="A", exercise="unreviewed", execute=True)
        with self.assertRaisesRegex(FAILURE, "invalid-lab-slot"):
            self.launch("recheck", batch="Sample1", slot="other", execute=True)

    def test_transfer_summary_keeps_only_boolean_outcomes(self):
        result = lab["summary"]({"recheck": {
            "upload": {"closed": True, "partial": True, "resumed": True, "verified": False, "path": TOKEN},
            "folderZip": {"kind": TOKEN, "verified": True},
            "uploadObservation": {"sourceReport": TOKEN, "markerMatched": True},
            "exclusion": {"originalIncluded": True, "excluded": 1, "restored": TOKEN},
        }})
        for key in ("uploadClosed", "uploadPartial", "uploadResumed", "folderZipVerified",
                    "uploadObservationMarkerMatched", "exclusionOriginalIncluded"):
            self.assertIs(result[key], True)
        self.assertIs(result["uploadVerified"], False)
        self.assertNotIn("exclusionExcluded", result)
        self.assertNotIn("exclusionRestored", result)
        self.assertNotIn(TOKEN, str(result))

    def test_schedule_and_audit_outcomes_exclude_raw_entries(self):
        outcomes = {
            "schedulePlan": {"tasksMatched": True, "detail": TOKEN},
            "intervalTrial": {"created": True, "restored": False, "marker": TOKEN},
            "taskTrial": {"reordered": True, "empty": True, "taskId": TOKEN},
            "scheduledScore": {"owned": True, "matched": True, "details": TOKEN},
            "runStamp": {"enabled": True, "fresh": True, "time": TOKEN},
            "immediateWait": {"acknowledged": True, "idle": TOKEN, "verified": False},
            "eventTrial": {"added": True, "reloaded": True, "receipt": TOKEN},
            "emptyHistory": {"verified": True, "explicitNull": True, "Username": TOKEN},
            "emptyPlayer": {"verified": True, "explicitNull": True, "UID": TOKEN},
            "managerAccess": {"bound": True, "declared": True, "permitted": True, "Node": TOKEN},
            "auditWindow": {"emptyPages": 2, "entries": [TOKEN]},
        }
        result = lab["summary"]({"recheck": outcomes})
        self.assertNotIn(TOKEN, str(result))
        self.assertNotIn("immediateWaitIdle", result)
        for key in ("intervalTrialCreated", "taskTrialReordered", "taskTrialEmpty", "scheduledScoreMatched", "runStampFresh", "emptyHistoryVerified", "emptyHistoryExplicitNull",
                    "emptyPlayerVerified", "emptyPlayerExplicitNull", "managerAccessBound", "managerAccessDeclared", "managerAccessPermitted",
                    "immediateWaitAcknowledged", "eventTrialAdded", "eventTrialReloaded", "schedulePlanTasksMatched"):
            self.assertIs(result[key], True)
        self.assertIs(result["intervalTrialRestored"], False)
        self.assertIs(result["immediateWaitVerified"], False)
        self.assertEqual(result["auditEmptyPages"], 2)
        for invalid in (True, -1, 3, "2", None):
            outcomes["auditWindow"]["emptyPages"] = invalid
            self.assertNotIn("auditEmptyPages", lab["summary"]({"recheck": outcomes}))

    def test_settings_receipt_reports_only_verified_outcomes(self):
        result = lab["summary"]({"recheck": {
            "backupSpace": {"original": True, "capacity": True, "allowed": False, "limits": TOKEN},
            "temporaryBackup": {"created": True, "deleted": True, "retained": True, "copy": TOKEN},
            "manifest": {"verified": True, "rechecked": True, "trashed": True, "url": TOKEN},
            "integrity": {"matched": True, "backupMatched": True, "idle": True, "content": TOKEN},
            "sleepMode": {"initialOff": True, "enabled": True, "restored": True, "timer": TOKEN},
            "manualSleep": {"owned": True, "confirmed": True, "closed": True, "host": TOKEN},
            "forcedExit": {"owned": True, "confirmed": True, "source": TOKEN},
            "label": {"ready": True, "changed": True, "restored": True, "verified": True, "value": TOKEN},
            "scheduleReviewed": True, "schedulePlan": {"trigger": TOKEN},
            "settingsCache": {"refreshed": True, "retained": False, "schedulesIntact": True, "schedule": TOKEN},
            "storeFilter": {"empty": True, "changed": True, "restored": TOKEN, "key": TOKEN},
        }})
        self.assertIs(result["backupSpaceAllowed"], False)
        for field in ("temporaryBackupCreated", "temporaryBackupDeleted", "temporaryBackupRetained",
                      "backupSpaceOriginal", "backupSpaceCapacity", "manifestVerified", "manifestRechecked", "manifestTrashed",
                      "integrityMatched", "integrityBackupMatched", "integrityIdle",
                      "sleepModeInitialOff", "sleepModeEnabled", "sleepModeRestored",
                      "manualSleepOwned", "manualSleepConfirmed", "manualSleepClosed",
                      "forcedExitOwned", "forcedExitConfirmed",
                      "labelReady", "labelChanged", "labelRestored", "labelVerified",
                      "scheduleReviewed", "settingsCacheRefreshed", "settingsCacheSchedulesIntact",
                      "storeFilterEmpty", "storeFilterChanged"):
            self.assertIs(result[field], True)
        self.assertIs(result["settingsCacheRetained"], False)
        self.assertNotIn("storeFilterRestored", result)
        self.assertNotIn(TOKEN, str(result))

    def test_sync_does_not_accept_a_path_or_replay_label_and_reports_only_booleans(self):
        self.store.value = PAIR
        proof = {"seeded": True, "preview": True, "applied": True, "converged": True,
                 "moved": False, "downloaded": TOKEN, "path": TOKEN}
        report = {**RESULT, "success": False, "recheck": {"sync": proof}}
        result = self.launch("recheck", batch="Sample1", slot="B", exercise="sync", execute=True, report=report)
        self.assertEqual(self.calls[-1][-3:], ["--exercise", "sync", "--execute"])
        self.assertNotIn("--accept-minecraft-eula", self.calls[-1])
        self.assertNotIn(TOKEN, str(result))
        for key in ("syncSeeded", "syncPreview", "syncApplied", "syncConverged"):
            self.assertIs(result[key], True)
        self.assertIs(result["syncMoved"], False)
        self.assertNotIn("syncDownloaded", result)
        with self.assertRaisesRegex(FAILURE, "invalid-inspection-label"):
            self.launch("recheck", batch="Sample1", slot="B", exercise="sync", checkpoint="Redo1", execute=True)
        with self.assertRaisesRegex(FAILURE, "invalid-storage-exercise"):
            self.launch("recheck", batch="Sample1", slot="B", exercise="sync/world", execute=True)

    def test_sequential_deployment_runs(self):
        self.store.value = PAIR
        for exercise in ("deploy", "deployrunning"):
            self.launch("recheck", batch="Sample1", slot="A", exercise=exercise, deployment_run="2", execute=True)
            self.assertEqual(self.calls[-1][-5:], ["--exercise", exercise, "--deployment-run", "2", "--execute"])
        for exercise, value in (("sync", "2"), ("restore", "2"), ("deploy", "1"), ("deploy", "02"),
                                ("deploy", "2/3"), ("deploy", "-1"), ("deployrunning", "100")):
            with self.assertRaisesRegex(FAILURE, "invalid-deployment-run"):
                self.launch("recheck", batch="Sample1", slot="B", exercise=exercise, deployment_run=value, execute=True)
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(lab["summary"]({"recheck": {"deploymentRun": 2, "previousDeployment": TOKEN}})["deploymentRun"], 2)
        for invalid in (1, -1, 100, True, TOKEN):
            self.assertNotIn("deploymentRun", lab["summary"]({"recheck": {"deploymentRun": invalid}}))

    def test_deployment_summary_does_not_include_private_history(self):
        self.store.value = PAIR
        proof = {"baseline": True, "deployed": True, "injected": True, "rollback": False,
                 "cleanup": True, "historyDigest": TOKEN, "historyVerified": False, "copyRestored": False}
        report = {**RESULT, "success": False, "recheck": {"deployment": proof}}
        result = self.launch("recheck", batch="Sample1", slot="A", exercise="deploy", execute=True, report=report)
        self.assertEqual(self.calls[-1][-3:], ["--exercise", "deploy", "--execute"])
        self.assertFalse(result["success"])
        self.assertTrue(result["deploymentBaseline"])
        self.assertTrue(result["deploymentDeployed"])
        self.assertFalse(result["deploymentRollback"])
        self.assertTrue(result["deploymentCleanup"])
        self.assertFalse(result["deploymentHistoryVerified"])
        self.assertFalse(result["deploymentCopyRestored"])
        self.assertNotIn(TOKEN, str(result))
        for malformed in [TOKEN, {"rollback": TOKEN}, {"rollback": 1}]:
            summary = lab["summary"]({"recheck": {"deployment": malformed}})
            self.assertNotIn(TOKEN, str(summary))
            self.assertNotIn("deploymentRollback", summary)

    def test_backup_pin_reuses_the_inspection_and_only_returns_boolean_outcomes(self):
        self.store.value = PAIR
        proof = {"originalUnpinned": True, "pinned": True, "restored": False,
                 "fingerprint": TOKEN, "restoreReport": TOKEN}
        result = self.launch("recheck", batch="Sample1", slot="B", exercise="sticky",
                             checkpoint="Look1", execute=True,
                             report={**RESULT, "success": False, "recheck": {"backupPin": proof}})
        self.assertEqual(self.calls[-1][-5:], ["--exercise", "sticky", "--checkpoint", "Look1", "--execute"])
        self.assertFalse(result["success"])
        self.assertTrue(result["backupPinOriginalUnpinned"])
        self.assertTrue(result["backupPinPinned"])
        self.assertFalse(result["backupPinRestored"])
        self.assertNotIn(TOKEN, str(result))
        for malformed in [TOKEN, {"restored": TOKEN}, {"restored": 1}]:
            summary = lab["summary"]({"recheck": {"backupPin": malformed}})
            self.assertNotIn(TOKEN, str(summary))
            self.assertNotIn("backupPinRestored", summary)
        with self.assertRaisesRegex(FAILURE, "invalid-inspection-label"):
            self.launch("recheck", batch="Sample1", slot="B", exercise="sticky",
                        checkpoint="../Look1", execute=True)

    def test_declined_save_and_unconfirmed_logins(self):
        self.store.allow_save = False
        self.assertFalse(self.launch()["saved"])
        self.store.allow_save = True
        for auth in ({}, {"signedIn": False, "logout": "not-applicable"}, {"signedIn": True, "logout": "failed"}):
            result = self.launch(report={"success": False, "authentication": auth})
            self.assertFalse(result["saved"])
        self.assertIsNone(self.store.value)

    def test_windows_credential_round_trip(self):
        values = {}
        def write(entry, flags):
            self.assertEqual(flags, 0)
            self.assertEqual(entry["Persist"], 2)
            self.assertIsInstance(entry["CredentialBlob"], str)
            values[entry["TargetName"]] = dict(entry, CredentialBlob=entry["CredentialBlob"].encode("utf-16-le"))
        api = SimpleNamespace(CRED_TYPE_GENERIC=1, CRED_PERSIST_LOCAL_MACHINE=2, CredWrite=write,
                              CredRead=lambda target, kind, flags: values[target])
        modules = {"win32cred": api, "pywintypes": SimpleNamespace(error=OSError)}
        with patch("sys.platform", "win32"), patch.dict("sys.modules", modules):
            login = lab["WindowsLogin"](URL)
            login.save(PAIR)
            self.assertEqual(login.read(), PAIR)
            self.assertEqual(list(values), ["AMP Manager Lab/" + URL])
            api.CredRead = lambda *args: dict(TargetName=login.target, UserName=USER, CredentialBlob="0" + TOKEN[1:])
            with self.assertRaisesRegex(FAILURE, "windows-login-verification-failed"):
                login.save(PAIR)
            api.CredRead = lambda *args: dict(TargetName=login.target.upper(), UserName=USER, CredentialBlob=TOKEN)
            with self.assertRaisesRegex(FAILURE, "controller-login-target-mismatch"):
                login.read()

    def test_explicit_generic_hostname_is_read_only_and_never_a_fallback(self):
        url = "https://fixture.invalid"
        os.environ.update(AMP_API_URL=url, AMP_USERNAME=USER)
        seen = []
        def read(target, kind, flags):
            seen.append((target, kind, flags))
            return dict(TargetName=target, UserName=USER, CredentialBlob=TOKEN.encode("utf-16-le"))
        api = SimpleNamespace(CRED_TYPE_GENERIC=1, CredRead=read)
        modules = {"win32cred": api, "pywintypes": SimpleNamespace(error=OSError)}
        args = argparse.Namespace(action="status", windows_host_login=True)
        with patch("sys.platform", "win32"), patch.dict("sys.modules", modules):
            result = lab["launch"](args)
            self.assertEqual(result, {"success": True, "source": "windows-generic-host"})
            self.assertEqual(seen, [("fixture.invalid", 1, 0)])
            self.assertEqual(lab["WindowsLogin"](url).target, "AMP Manager Lab/" + url)
            with self.assertRaisesRegex(FAILURE, "hostname-login-read-only"):
                lab["WindowsLogin"](url, hostname_entry=True).save(PAIR)
            for invalid in [url + "/manager", url + ":8443", url + ":443", "http://127.0.0.1"]:
                os.environ["AMP_API_URL"] = invalid
                with self.assertRaises(FAILURE):
                    lab["launch"](args)
            os.environ.update(AMP_API_URL=url, AMP_SERVICE_LOGIN_TOKEN=TOKEN)
            with self.assertRaisesRegex(FAILURE, "hostname-login-requires-account-only"):
                lab["launch"](args)
            del os.environ["AMP_SERVICE_LOGIN_TOKEN"]
            del os.environ["AMP_USERNAME"]
            with self.assertRaisesRegex(FAILURE, "hostname-login-requires-account-only"):
                lab["launch"](args)
            self.assertEqual(len(seen), 1)
            os.environ["AMP_USERNAME"] = "another"
            with self.assertRaisesRegex(FAILURE, "service-account-mismatch"):
                lab["launch"](args)
            self.assertEqual(seen, [("fixture.invalid", 1, 0)] * 2)

    def test_scoped_profile_actions(self):
        self.store.value = PAIR
        scope = ["--profile", "stage", "--service-login", "--managed-login"]
        result = self.launch("doctor", profile="stage", report={"success": True,
                             "checks": [{"ok": True, "message": TOKEN}]})
        self.assertEqual(result, dict(success=True, passed=1, failed=0, recoveryError=False, logoutUnconfirmed=False))
        self.assertEqual(self.calls[-1], ["scripts/doctor.mjs", *scope, "--acceptance", "--live"])
        action = "acceptance-" + TOKEN
        self.launch("acceptance", profile="stage", execute=True, recover=action)
        self.assertEqual(self.calls[-1], ["scripts/acceptance.mjs", *scope, "--execute", "--recover", action])
        for execute, recover in [(False, None), (True, "other-action")]:
            with self.assertRaises(FAILURE):
                self.launch("acceptance", profile="stage", execute=execute, recover=recover)
        self.assertEqual(len(self.calls), 2)

    def test_failed_save_still_reports_live_results(self):
        with patch.object(self.store, "save", side_effect=FAILURE("windows-login-save-failed")):
            summary = self.launch()
        self.assertEqual(summary["failure"], "windows-login-save-failed")
        self.assertTrue(summary["signedIn"] and summary["loggedOut"])
        self.assertFalse(summary["saved"] or summary["success"])
        self.assertEqual(summary["controllerSucceeded"], 29)

    def test_status_never_prompts_or_contacts_amp(self):
        with patch.object(self.store, "prompt", side_effect=AssertionError):
            with self.assertRaisesRegex(FAILURE, "no-amp-lab-login"):
                self.launch("status")
            self.store.value = PAIR
            os.environ["AMP_USERNAME"] = "wrong-account"
            with self.assertRaisesRegex(FAILURE, "service-account-mismatch"):
                self.launch("status")
            os.environ.update(AMP_USERNAME=USER, AMP_SERVICE_LOGIN_TOKEN="malformed")
            with self.assertRaisesRegex(FAILURE, "expected-amp-service-login"):
                self.launch("status")
            os.environ["AMP_SERVICE_LOGIN_TOKEN"] = TOKEN
            self.assertEqual(self.launch("status"), {"success": True, "source": "environment"})
        self.assertEqual(self.calls, [])
        self.assertEqual(self.store.writes, 0)

    def test_environment_only_and_no_fallback(self):
        os.environ.update(AMP_USERNAME=USER, AMP_SERVICE_LOGIN_TOKEN=TOKEN)
        self.launch("controller")
        self.assertEqual(self.store.writes, 0)
        self.store.value = PAIR
        os.environ["AMP_SERVICE_LOGIN_TOKEN"] = "incorrect"
        with self.assertRaises(FAILURE):
            self.launch("controller")
        self.assertEqual(len(self.calls), 1)

    def test_reject_invalid_urls_and_mismatches(self):
        parse = lab["controller_url"]
        self.assertEqual(parse("https://FIXTURE.invalid/amp/"), URL)
        for url in ("", "https://\n  fixture.invalid", "http://fixture.invalid", "https://u:p@fixture.invalid",
                    URL + "?key=value", URL + "#foo", URL + "/../other", URL + " path"):
            with self.assertRaises(FAILURE):
                parse(url)
        with self.assertRaises(FAILURE):
            lab["service_pair"]("another", USER + ":" + TOKEN)
        self.assertEqual(lab["service_pair"](USER, USER + ":" + TOKEN), PAIR)
        with self.assertRaises(FAILURE):
            self.launch("execute", batch="Sample1", prior="sample1", mode="loopback")

    def test_native_dialog_and_storage_failures_use_fixed_diagnostics(self):
        with patch("sys.platform", "win32"), patch.dict("sys.modules", {"pywintypes": None}):
            with self.assertRaisesRegex(FAILURE, "windows-login-requires-pywin32"):
                lab["WindowsLogin"](URL)

        class NativeError(Exception):
            def __init__(self, code):
                super().__init__(TOKEN)
                self.winerror = code

        def failed(code):
            def fail(*args):
                raise NativeError(code)
            return fail

        api = SimpleNamespace(CRED_TYPE_GENERIC=1, CRED_PERSIST_LOCAL_MACHINE=2,
                              CREDUI_FLAGS_GENERIC_CREDENTIALS=1, CREDUI_FLAGS_ALWAYS_SHOW_UI=2,
                              CREDUI_FLAGS_DO_NOT_PERSIST=4, CREDUI_FLAGS_SHOW_SAVE_CHECK_BOX=8)
        modules = {"win32cred": api, "pywintypes": SimpleNamespace(error=NativeError)}
        with patch("sys.platform", "win32"), patch.dict("sys.modules", modules):
            store = lab["WindowsLogin"](URL)
        api.CredRead = failed(1168)
        self.assertIsNone(store.read())
        api.CredRead = failed(5)
        with self.assertRaisesRegex(FAILURE, "^windows-login-unavailable$"):
            store.read()
        api.CredWrite = failed(5)
        with self.assertRaisesRegex(FAILURE, "^windows-login-save-failed$"):
            store.save(PAIR)
        for code, error in [(1223, "cancelled"), (5, "windows-login-prompt-unavailable")]:
            api.CredUIPromptForCredentials = failed(code)
            with self.assertRaisesRegex(FAILURE, "^" + error + "$"):
                store.prompt(USER)

        def prompt(target, number, account, default, checked, flags, info):
            self.assertEqual((target, number, default, checked, flags), (store.target, 0, None, True, 15))
            self.assertNotIn(TOKEN, str(info))
            return USER, TOKEN, account is not None
        api.CredUIPromptForCredentials = prompt
        self.assertEqual(store.prompt(USER), (PAIR, True))
        self.assertEqual(store.prompt(""), (PAIR, False))
        with self.assertRaisesRegex(FAILURE, "service-account-mismatch"):
            store.prompt("wrong")

    def test_invalid_invocations_refuse_to_start(self):
        self.store.value = PAIR
        for url in ("https://[", "https://fixture.invalid:out-of-range", "https://fixture.invalid:0"):
            with self.assertRaisesRegex(FAILURE, "invalid-controller-url"):
                lab["controller_url"](url)
        for profile in (" ", " --another", "stage\nother"):
            with self.assertRaisesRegex(FAILURE, "invalid-staging-profile"):
                self.launch("doctor", profile=profile)
        for action, args, message in (
            ("reconcile", {"batch": "../dir"}, "invalid-batch"),
            ("observe", {"batch": "Sample1", "slot": "other"}, "invalid-lab-slot"),
            ("other", {"batch": "Sample1"}, "unknown-action"),
        ):
            with self.assertRaisesRegex(FAILURE, message):
                self.launch(action, **args)
        with patch.dict(os.environ, {"NODE_TLS_REJECT_UNAUTHORIZED": "0"}):
            with self.assertRaisesRegex(FAILURE, "verified-tls-required"):
                self.launch("status")
        self.assertEqual(self.calls, [])
        self.launch("preview", batch="Sample1", mode="loopback", prior=None)
        self.assertFalse({"--execute", "--java-template"}.intersection(self.calls[-1]))
        self.launch("acceptance", profile="stage", execute=True, recover=None)
        self.assertNotIn("--recover", self.calls[-1])

    def test_launcher_refuses_to_retry_after_ambiguous_child_results(self):
        run = lab["run_node"]
        args = ["scripts/amp-lab.mjs"]
        with patch("shutil.which", return_value=None), self.assertRaisesRegex(FAILURE, "missing-node"):
            run(args, URL, PAIR)
        for code, body in ((0, None), (0, {"success": 1}), (1, RESULT), (0, {"success": False})):
            child = subprocess.CompletedProcess(args, code, json.dumps(body).encode(), TOKEN.encode())
            with patch("shutil.which", return_value="node"), patch("subprocess.run", return_value=child):
                with self.assertRaisesRegex(FAILURE, "^inspect-private-report-before-retry$"):
                    run(args, URL, PAIR)
        for error in (ValueError(TOKEN), OSError(TOKEN)):
            with patch("shutil.which", return_value="node"), patch("subprocess.run", side_effect=error):
                with self.assertRaisesRegex(FAILURE, "^inspect-private-report-before-retry$"):
                    run(args, URL, PAIR)

    def test_child_environment_follows_the_selected_action(self):
        os.environ.update(AMP_REMOTE_WORKING_BYTES="999", AMP_PROFILES_PATH="private.json")
        for options, expected in (
            (["scripts/amp-lab.mjs", "--exercise", "inspect"], set()),
            (["scripts/amp-lab.mjs", "--exercise", "deployrunning"], {"AMP_REMOTE_WORKING_BYTES"}),
            (["scripts/doctor.mjs", "--profile", "stage"], {"AMP_PROFILES_PATH", "AMP_REMOTE_WORKING_BYTES"}),
        ):
            child = subprocess.CompletedProcess(options, 0, json.dumps(RESULT).encode(),
                                                b"AMP logout could not be confirmed")
            with patch("shutil.which", return_value="node"), patch("subprocess.run", return_value=child) as invoke:
                result = lab["run_node"](options, URL, PAIR)
            inherited = set(invoke.call_args.kwargs["env"]) & {"AMP_REMOTE_WORKING_BYTES", "AMP_PROFILES_PATH"}
            self.assertEqual(inherited, expected)
            self.assertTrue(result["logoutUnconfirmed"])

    def test_optional_observations_preserve_zeroes_and_require_a_single_logout(self):
        summarize = lab["summary"]
        row = {"tasks": 0, "viewDistance": 4, "startup": {"java": 7}, "secret": TOKEN}
        confirmed = {"signedIn": True, "logout": "confirmed", "private": TOKEN}
        for auth in ([], [None], [confirmed], [confirmed, confirmed]):
            result = summarize({"observation": row, "managerAuthentication": auth})
            self.assertEqual(result["tasks"], 0)
            self.assertEqual(result["viewDistance"], 4)
            self.assertIs(result["managerLogout"], auth == [confirmed])
            self.assertNotIn("java", result)
            self.assertNotIn(TOKEN, str(result))
        mcp = summarize({"observation": {"mcp": {"preview": True}, "managerRunning": False}})
        self.assertIs(mcp["managerRunning"], False)
        recheck = {"managerControl": {"changed": True, "initial": TOKEN}, "sync": {"seedTargetsChecked": True}}
        result = summarize({"recheck": recheck, "managerAuthentication": [confirmed, {"signedIn": True}]})
        self.assertEqual((result["managerLogins"], result["managerLogouts"]), (2, 1))
        self.assertIs(result["changed"], True)
        self.assertIs(result["syncSeedTargetsChecked"], True)
        self.assertNotIn(TOKEN, str(result))
        self.assertNotIn("changed", summarize({"recheck": {"managerControl": TOKEN}}))

    def test_command_line_entry_point_returns_single_public_outcome(self):
        os.environ.update(AMP_USERNAME=USER, AMP_SERVICE_LOGIN_TOKEN=TOKEN)
        path = str(Path(__file__).with_name("amp-lab.py"))
        for argv, status, expected in (
            (["status"], 0, {"success": True, "source": "environment"}),
            (["reconcile", "--batch", "!!"], 1, {"success": False, "failure": "invalid-batch"}),
            (["controller"], 1, {"success": False, "failure": "local-launcher-error"}),
        ):
            with (patch("sys.argv", [path, *argv]), patch("sys.stdout", new_callable=io.StringIO) as output,
                  patch("shutil.which", return_value="node"), patch("subprocess.run", side_effect=RuntimeError(TOKEN))):
                with self.assertRaises(SystemExit) as exit_result:
                    runpy.run_path(path, run_name="__main__")
                self.assertEqual(exit_result.exception.code, status)
                self.assertEqual(json.loads(output.getvalue()), expected)
                self.assertNotIn(TOKEN, output.getvalue())

    def test_temporary_process_environment_and_redacted_result(self):
        def child(argv, **kwargs):
            self.assertNotIn(TOKEN, str(argv))
            self.assertNotIn(USER, str(argv))
            self.assertEqual(kwargs["env"]["AMP_SERVICE_LOGIN_TOKEN"], TOKEN)
            self.assertEqual(kwargs["env"]["AMP_USERNAME"], USER)
            self.assertNotIn("NODE_OPTIONS", kwargs["env"])
            self.assertNotIn("AMP_PASSWORD", kwargs["env"])
            self.assertNotIn("UNRELATED", kwargs["env"])
            return subprocess.CompletedProcess(argv, 0, json.dumps(dict(RESULT, raw=TOKEN)).encode())
        os.environ.update(NODE_OPTIONS="ignored", UNRELATED="private", AMP_PASSWORD="private")
        with patch("shutil.which", return_value="node"), patch("subprocess.run", side_effect=child):
            receipt = lab["summary"](lab["run_node"](["scripts/amp-live.mjs"], URL, PAIR))
        self.assertEqual(receipt["controllerSucceeded"], 29)
        self.assertEqual(receipt["created"], 1)
        for value in (USER, TOKEN, "fixture-private"):
            self.assertNotIn(value, str(receipt))
        self.assertNotIn("AMP_SERVICE_LOGIN_TOKEN", os.environ)


if __name__ == "__main__":
    unittest.main()
