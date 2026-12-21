// Classify Core/Login ActionResult refusals into a closed set of fixed labels.
// Never store, return, or copy provider wording, user names, or addresses.
function loginLockLabel(message: string): string | undefined {
  if (!/\b(?:locked|lockout)\b/i.test(message)) return undefined;
  if (/\b(?:not|never|will be) (?:currently |temporarily )?locked\b|\blockout policy\b/i.test(message)) return undefined;
  if (/\bor\b[^.?!\n]{0,60}\b(?:locked|lockout)\b|\blocked(?: out)?,? or\b|\b(?:may|might|could) (?:be|have been) (?:temporarily )?locked\b/i.test(message)) {
    return "login-lock-ambiguous";
  }
  const binding = /\btoken (?:(?:is|was|has been) )?locked to\b( (?:(?:a )?different|another) IP\b)?/i.exec(message);
  if (binding) return binding[1] ? "login-token-address-mismatch" : "login-token-locked";
  const direct = /\b(account|user|IP(?: address)?|address|service (?:login|token))\s+(?:(?:is|was|has been|remains)\s+)?(?:(?:currently|now|still|temporarily)\s+){0,2}locked\b/i.exec(message);
  if (!direct) return "login-lock-unspecified";
  if (/^service/i.test(direct[1])) return "login-service-locked";
  if (/^(?:IP|address)/i.test(direct[1])) return "login-address-locked";
  if (/\b(?:too many|failed|unsuccessful) (?:failed )?(?:login |sign-in )?attempts\b/i.test(message)) return "login-account-attempt-limit";
  if (/\btemporarily\b/i.test(direct[0])) return "login-account-temporarily-locked";
  return "login-locked";
}

export function classifyLoginFailure(status: number | undefined, reason: unknown): string {
  const message = typeof reason === "string" ? reason.slice(0, 2048) : "";
  if (/two.?factor|second factor|mobile authenticator|one.time (code|password)|\b(?:TOTP|2FA|MFA)\b/i.test(message)) return "additional-factor-required";
  if (/must (?:be )?chang|expired password|password (?:change|reset|has expired)/i.test(message)) return "account-update-required";
  if (status === 429) return "login-rate-limited";
  const lock = loginLockLabel(message);
  if (lock) return lock;
  if (/\bblocked\b/i.test(message)) return "login-blocked";
  if (/\brate[ -]?limit(?:ing|ed)?\b/i.test(message)) return "login-rate-limited";
  if (/\btoo many\b/i.test(message)) return "login-limited";
  if (/disabled|suspended/i.test(message)) return "account-unavailable";
  if (/permission|not permitted|not allowed|access denied/i.test(message)) return "login-not-permitted";
  if (/invalid (?:login|credentials|username|password)|incorrect (?:username|password)|username or password/i.test(message)) return "login-credentials-not-accepted";
  return "login-declined";
}
