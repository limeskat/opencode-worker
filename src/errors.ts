export class ToolError extends Error {
  readonly hint: string;
  readonly code: string;

  constructor(message: string, hint: string, code = "INVALID_INPUT") {
    super(message);
    this.name = "ToolError";
    this.hint = hint;
    this.code = code;
  }
}

export class BusyError extends ToolError {
  constructor(message: string, hint: string) {
    super(message, hint, "BUSY");
    this.name = "BusyError";
  }
}

export function toToolError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ToolError(message, "Check the tool arguments and the OpenCode installation, then retry.", "INTERNAL");
}

export function errorPayload(error: unknown): { error: string; hint: string; code?: string } {
  const toolError = toToolError(error);
  return {
    error: toolError.message,
    hint: toolError.hint,
    code: toolError.code,
  };
}
