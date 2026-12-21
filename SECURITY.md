# Security Policy

## Supported Versions

Security fixes are maintained for the latest release on the `main` branch.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report vulnerabilities privately through [GitHub Security Advisories](https://github.com/ryan-haver/amp-manager/security/advisories/new) on this repository.

Please include:
- A description of the vulnerability and affected package, tool, or script.
- Steps to reproduce or a minimal proof of concept (using synthetic fixtures, never live credentials or private controller URLs).
- Any suggested mitigation or patch.

## Security Boundaries

- Never commit real `.env` files, `server_profiles.json`, `AMP_Instances.json`, credential vaults (`*.cred.json`), or `action-history.json`.
- `CredentialVault` and persistent configuration rollback snapshots require an external `AMP_CREDENTIALS_SECRET` stored outside `AMP_STATE_DIR`.
- Native AMP writes via `amp_api_call` require explicit grants (`AMP_NATIVE_OPERATIONS`) and explicit confirmation, and do not create automatic rollback snapshots.
