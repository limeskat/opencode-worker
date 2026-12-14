const SECRET_NAME = /(?:_API_KEY|_TOKEN|_SECRET)$/i;

export interface Redactor {
  redact(text: string): string;
  secrets: string[];
}

export function createRedactor(env: NodeJS.ProcessEnv = process.env): Redactor {
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (name === "OPENCODE_API_KEY" || (value.length >= 8 && SECRET_NAME.test(name))) {
      secrets.add(value);
    }
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);

  return {
    secrets: ordered,
    redact(text: string): string {
      if (!text || ordered.length === 0) return text;
      let result = text;
      for (const secret of ordered) {
        if (result.includes(secret)) {
          result = result.split(secret).join("[REDACTED]");
        }
      }
      return result;
    },
  };
}
