interface ParsedEvent {
  type?: string;
  timestamp?: number;
  sessionID?: string;
  part?: {
    sessionID?: string;
    messageID?: string;
    type?: string;
    text?: string;
    tool?: string;
    state?: { status?: string };
  };
  error?: { type?: string; message?: string };
}

export class LineSplitter {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer): string[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const lines: string[] = [];
    let index = this.buffer.indexOf(0x0a);
    while (index >= 0) {
      let line = this.buffer.subarray(0, index).toString("utf8");
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.buffer = this.buffer.subarray(index + 1);
      lines.push(line);
      index = this.buffer.indexOf(0x0a);
    }
    return lines;
  }

  flush(): string[] {
    if (this.buffer.length === 0) return [];
    const line = this.buffer.toString("utf8").replace(/\r$/, "");
    this.buffer = Buffer.alloc(0);
    return [line];
  }
}

const MAX_ACCUMULATED_TEXT_CHARS = 1_000_000;
const MAX_RETAINED_ERRORS = 10;

export class EventAccumulator {
  eventsSeen = 0;
  sessionId: string | null = null;
  lastActivity = "starting";
  lastActivityAt = Date.now();
  lastFinishReason: string | null = null;
  aborted = false;
  malformedLines = 0;

  private readonly textByMessage = new Map<string, string[]>();
  private readonly messageOrder: string[] = [];
  private readonly errors: string[] = [];
  private totalTextChars = 0;
  onSessionId: ((sessionId: string) => void) | null = null;

  ingestLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: ParsedEvent;
    try {
      event = JSON.parse(trimmed.charCodeAt(0) === 0xfeff ? trimmed.slice(1) : trimmed) as ParsedEvent;
    } catch {
      this.malformedLines++;
      return;
    }
    if (!event || typeof event !== "object") {
      this.malformedLines++;
      return;
    }
    this.eventsSeen++;

    const sessionId = event.sessionID ?? event.part?.sessionID;
    if (sessionId && !this.sessionId) {
      this.sessionId = sessionId;
      this.onSessionId?.(sessionId);
    }

    const now = Date.now();
    switch (event.type) {
      case "text": {
        const text = event.part?.text;
        if (typeof text === "string" && this.totalTextChars < MAX_ACCUMULATED_TEXT_CHARS) {
          let chunk = text;
          const remaining = MAX_ACCUMULATED_TEXT_CHARS - this.totalTextChars;
          if (chunk.length > remaining) {
            chunk = chunk.slice(0, remaining);
            const lastCode = chunk.charCodeAt(chunk.length - 1);
            if (lastCode >= 0xd800 && lastCode <= 0xdbff) chunk = chunk.slice(0, -1);
          }
          if (chunk.length > 0) {
            const messageId = event.part?.messageID ?? "__default";
            if (!this.textByMessage.has(messageId)) {
              this.textByMessage.set(messageId, []);
              this.messageOrder.push(messageId);
            }
            this.textByMessage.get(messageId)!.push(chunk);
            this.totalTextChars += chunk.length;
          }
        }
        this.setActivity("event:text", now);
        break;
      }
      case "tool_use": {
        const tool = event.part?.tool ?? "unknown";
        this.setActivity(`tool:${tool}`, now);
        break;
      }
      case "step_start": {
        this.setActivity("event:step_start", now);
        break;
      }
      case "step_finish": {
        this.lastFinishReason = typeof (event.part as { reason?: unknown } | undefined)?.reason === "string"
          ? ((event.part as { reason: string }).reason)
          : null;
        this.setActivity("event:step_finish", now);
        break;
      }
      case "error": {
        const message = event.error?.message ?? "OpenCode reported an unknown error.";
        if (this.errors.length < MAX_RETAINED_ERRORS) this.errors.push(message);
        if (event.error?.type === "aborted") this.aborted = true;
        this.setActivity("error", now);
        break;
      }
      default: {
        this.setActivity(event.type ? `event:${event.type}` : "event:unknown", now);
        break;
      }
    }
  }

  private setActivity(activity: string, at: number): void {
    this.lastActivity = activity;
    this.lastActivityAt = at;
  }

  outputText(): string {
    const pieces: string[] = [];
    for (const messageId of this.messageOrder) {
      const chunks = this.textByMessage.get(messageId);
      if (!chunks || chunks.length === 0) continue;
      const value = chunks.join("");
      if (value.length > 0) pieces.push(value);
    }
    return pieces.join("\n");
  }

  /** Releases retained output text after the caller has extracted it. */
  clearText(): void {
    this.textByMessage.clear();
    this.messageOrder.length = 0;
    this.totalTextChars = 0;
  }

  errorMessage(): string | null {
    if (this.errors.length === 0) return null;
    return this.errors.join("; ");
  }
}
