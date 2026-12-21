# Isolated AMP controller validation

Two independent, clean Docker Desktop installations of ADS **2.8.0.10** passed
the same **126 of 206 methods** on December 15, 2026 UTC. Both matched all
347 declared parameters, signed out and removed their container and bridge.
The [method table](AMP_API_COVERAGE.md) shows each result in the Docker ADS column.
The [record](../packages/amp-client/spec/2.8.0.10-docker-execution.json) groups
methods by completed check. A method counts once even if many checks use it.

This is a disposable application test. CubeCoders [documents Docker support for
managed instances](https://discourse.cubecoders.com/t/configuring-amp-to-use-docker-podman-for-instances/1957/1)
and advises against placing ADS and its instance manager inside containers.
The lab ran them on Ubuntu in one container without nested Docker. Its results
apply to this configuration. They do not establish vendor support for hosting
ADS this way or a production deployment recommendation.

## Run from the project root

Use a built checkout with Node 24, Docker Desktop running Linux containers on a
Windows x64 host, and access to the Ubuntu and CubeCoders download services.
The current launcher pins the Ubuntu image digest, CubeCoders repository key
and AMP package version. A changed package, catalog or server build requires
review. The launcher never installs software into Windows.

```powershell
node scripts/amp-docker-lab.mjs
node scripts/amp-docker-lab.mjs --execute
```

The first command only prints the plan. The second creates a new controller,
performs the checks and removes its resources. It needs no home-lab profile,
service login or runtime license. The container has one CPU, 2 GiB of memory,
a 512 process limit, a private bridge, no published ports and no host mounts.
The API, HTTP marker and SMTP test mailbox listen on loopback inside it. The
client uses a Docker stdio pipe. The generated password passes to AMP on an
anonymous pipe and expires with the lab. The mailbox discards content and has
no relay. The public package and template downloads require outbound access.

A successful suite exits zero when all planned checks and cleanup finish.
To fail on **any** remaining method, run either strict command below. Both
returned exit code 1 at this checkpoint.

```powershell
node scripts/amp-docker-lab.mjs --execute --require-all
node scripts/amp-coverage.mjs --require-live-docker --json
```

Only the first command creates a lab. The second reads the tracked proof.
The checker validates the published checksum and matching catalog, derives
the distinct successes from the grouped method lists and rejects conflicting
observations. This checks consistency of the reviewed record. Independent
reproduction requires the live command. To update the published proof, compare
the complete proof objects from two fresh launches, require matching groups,
successful cleanup and logout, then review the changed assertions and update
the checksum and generated coverage table together.

## Optional Minecraft test on Windows

The licensed runner is separate. It accepts one dedicated Windows Generic
Credential called `AMP Manager Docker Lab/runtime`, with username `runtime`
and a regular AMP runtime key that the owner has authorized for an isolated
test with one free instance slot. Use the Windows Credential Manager dialog
to save it. Keep it out of the checkout, shell history and reports.
A developer add-on alone cannot activate a Minecraft manager.

Use Python 3 with pywin32 and Node 24 on the same desktop. The first command
is an offline plan. Choose **one** of the two execution modes per run.

```powershell
python -P -B scripts/amp-docker-runtime.py
python -P -B scripts/amp-docker-runtime.py --execute
python -P -B scripts/amp-docker-runtime.py --execute --accept-minecraft-eula
```

The base execution mode queries the edition and activates a new local
controller. It creates one new Minecraft manager, verifies its build, catalog,
identity and stopped game, replaces and restores a synthetic file, then signs
out, stops and deletes that manager. Its exact deletion task must succeed and
the controller inventory must return to the starting state. A response lost
during creation or a changed identity ends the test without another create.
The outer driver disposes of its own container and private bridge.

The last command adds installation of the Java runtime and official game,
acceptance of the [Minecraft EULA](https://www.minecraft.net/en-us/eula),
an empty enforced allowlist, and an initial boot. Use it only with permission
to accept that agreement. The test writes and reads a scoreboard value,
flushes the world, verifies the stopped save, then checks that the value
survives both a cold launch and an in-game restart. The game shuts down before
manager deletion. On eligible editions the controller also tests one webhook
delivery against its own loopback counter.

The runner passes the key to Node through a private pipe. AMP may retain its
own settings inside the disposable container. Treat a failed cleanup as
sensitive. Check the generated name before removing any resource. Neither
the Python launcher nor the test changes a shared controller or reads its
saved service login. Controller and game results have separate method lists.
A passing test of the runner with synthetic data adds no live successes to
the table. The isolated preflight installed OpenJDK 25 and verified the loopback
binding by writing, reading and restoring the setting. Game creation and
launch on this Docker controller still require a live licensed run.

To verify the Docker lab and runtime scripts offline without touching Docker or
Windows Credential Manager, run:

```sh
npm run test:lab-coverage
python -P -B -m coverage run --branch --include=scripts/amp-docker-runtime.py scripts/test_amp_docker_runtime.py -q
python -P -B -m coverage report --show-missing --fail-under=100
```

## What passed

- All 13 inventory, 12 scheduling, 5 task and 11 role methods passed.
  Membership was checked from both the account and the role. Only generated
  records were edited. The run verified the starting user and role inventories
  after removing them.
- The display name of the new controller instance changed and returned to
  the original name. Both edits targeted the same instance ID. The test
  waited for background tasks and verified the name, address and unchanged
  manager settings after each edit.
- The file checks confirmed 20 of 21 methods. They read back exact bytes after
  uploads, resume, copy, rename, archive extraction and a local HTTP download.
  They verified ZIP contents and emptied only the scratch trash on a fresh lab.
- The template check created, edited, cloned and deleted its own templates.
  An empty datastore passed creation, editing, repair and removal. The original
  datastore remained active. Its measured size changed from the unknown
  value `-1` to a positive number of megabytes in the list and detail views.
  Only the controller was registered there. Empty datastores retained the
  unknown value, even with a 2 MiB test file. The configuration refresh rebuilt
  the local checkout and returned matching application and summary IDs.
- The test mailbox received exactly one message. AMP uses the profile address
  from sign-in, so the test renewed the session before delivery and restored
  the original profile and SMTP settings.
- A native ADS restart interrupted availability. A fresh login confirmed the
  original controller identity, a lower uptime, one active session and the same
  contract. The final inventory contained just the local ADS controller.
- A store query in the pilot returned HTTP 200 with a serialized exception.
  The client now rejects that envelope without propagating its contents.
  The suite verified an empty result for a persisted category filter and
  restored the previous selections. Empty pages count as reads only.

## What remains

**80 methods remain unverified** in this environment. The append endpoint
acknowledged a write but left the marker unchanged. The
[remaining checks](AMP_API_COVERAGE.md#remaining-docker-checks) group every
gap by prerequisite. The JSON report includes the method names under
`liveDocker.remainingByRequirement`. On a separate pilot, clearing store
data left the saved filter in place. AMP refused a separate target edit
through `ADSModule/UpdateTargetInfo`. Neither operation counts as a success.

Two experiments also showed why instance configuration needs a separate
managed instance. `ADSModule/SetInstanceConfig` interrupted the connection
when aimed at ADS itself. In a different container, ADS went offline during
`ADSModule/HandoutInstanceConfigs` and remained unavailable for the 40-second
observation window. Neither pilot confirmed a settings change or logout.
Both containers and their networks were removed. Neither experiment runs
in the repeatable suite.

The pilot's Minecraft creation request returned a license-related refusal
and the subsequent inventory contained no new instance. It was never retried
as a workaround. The [edition guide](https://discourse.cubecoders.com/t/editions-comparison-sheet/2247)
describes a developer key as a secondary entitlement for unsigned plugins.
A licensed game test needs a runtime entitlement with a free slot.
[Incoming webhooks](https://discourse.cubecoders.com/t/webhook-and-stream-deck-integrations/34321)
also have an edition requirement. The recorded unlicensed check created and
removed an empty event only.

Other gaps include multi-target operations, identity provider and authenticator
workflows, real store packages and upgrade paths. A working local controller
does not demonstrate a joined game client or a modded save rollback. The
[shared controller and manager reports](AMP_LIVE_VALIDATION.md) remain separate.
The runner never falls back to them when a check fails.

If a run reports `cleanupFailed`, use its generated name to inspect only that
container and its matching network in Docker Desktop. The driver stops on a
mismatched owner label, an unexpected mount or a network with another member.
It never prunes the engine, removes a shared volume or force-removes a resource.
