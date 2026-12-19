// Output can include provider/model text, repository data and tool diagnostics.
export function redact(value, env = process.env) {
  let text = String(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  const secrets = Object.entries(env).filter(([name, val]) =>
    /TOKEN|PASSWORD|SECRET|CREDENTIAL|PRIVATE_KEY|API_KEY|AUTHORIZATION/i.test(name) && typeof val === 'string' && val.length >= 4)
    .map(([, val]) => val).sort((a, b) => b.length - a.length);
  for (const secret of secrets) text = text.replaceAll(secret, '[REDACTED]');
  return text.replace(/\bBearer\s+[^\s"',}]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|password|token|secret|authorization)\s*["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]');
}
