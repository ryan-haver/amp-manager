// AMP can return a JSON exception with HTTP 200. Examine only known text
// fields and retain a fixed code. Responses can echo bootstrap credentials.
export function creationFailure(status: number, payload: unknown, fallback: string): string {
  if (status === 401) return "http-401";
  if (status === 403) return "creation-permission";
  const parts: string[] = [];
  function inspect(value: unknown, depth: number): void {
    if (!value || typeof value !== "object" || depth > 2) return;
    const entry = value as Record<string, unknown>;
    for (const field of ["Message", "message", "Reason", "reason", "resultReason", "ExceptionMessage", "ParamName", "ParameterName"]) {
      const text = entry[field];
      if (typeof text === "string") parts.push(text.slice(0, 2048));
    }
    for (const field of ["Result", "result", "Exception", "exception", "InnerException"]) inspect(entry[field], depth + 1);
  }
  inspect(payload, 0);
  const message = parts.join(" ");
  if (/\bAdminUsername\b/i.test(message)) return "creation-admin-username";
  if (/\bAdminPassword\b/i.test(message)) return "creation-admin-password";
  if (/permission|not permitted|not allowed|access denied|not authori[sz]ed/i.test(message)) return "creation-permission";
  if (/\b(?:instance limit|instance quota|maximum number of instances)\b.{0,32}\b(?:exceeded|reached|exhausted)\b|\b(?:reached|exceeded)\b.{0,32}\b(?:instance limit|instance quota|maximum number of instances)\b/i.test(message)) {
    return "creation-instance-limit";
  }
  if (/\b(?:missing|no) (?:default )?licen[cs]e key\b|\blicen[cs]e key\b.{0,32}\b(?:missing|not (?:configured|set|provided)|required)\b/i.test(message)) {
    return "creation-license-missing";
  }
  if (/\b(?:invalid|expired|revoked) licen[cs]e\b|\blicen[cs]e(?: key)? (?:is |has )?(?:invalid|expired|revoked)\b/i.test(message)) {
    return "creation-license-rejected";
  }
  if (/\b(?:activation failed|failed to activate|activation failure)\b/i.test(message)) return "creation-activation-failed";
  if (/\b(?:ip|ipaddress|ipbinding|bind|binding|address)\b/i.test(message)) return "creation-address";
  if (/port number|\bport\b|portnumber/i.test(message)) return "creation-port";
  if (/\b(?:missing|invalid|required) (?:admin(?:istrator)? )?(?:user\s*name|password)\b|\b(?:user\s*name|password) (?:is |was )?(?:invalid|required|missing|empty)\b/i.test(message)) {
    return "creation-administrator";
  }
  if (/data\s*store|disk|storage|free space/i.test(message)) return "creation-storage";
  if (/already exists|instance\s*name|friendly\s*name/i.test(message)) return "creation-name";
  if (/licen[cs]e|activation|instance limit|instance quota/i.test(message)) return "creation-license-reference";
  if (/\b(?:module|application|provision|settings?|configuration)\b/i.test(message)) return "creation-configuration";
  if (/target|controller/i.test(message)) return "creation-target";
  return fallback;
}
