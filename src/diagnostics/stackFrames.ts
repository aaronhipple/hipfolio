/**
 * Bounded, frame-only stack capture and validation.
 *
 * Stack frames can contain local file paths or URLs. They are only read while
 * an explicit diagnostic recording session is active. Ordinary frames stay in
 * memory; the specifically disclosed OPFS restore-failure frames may be written
 * to the bounded checkpoint as space allows. This module stays pure and
 * lightweight so it can be shared with worker adapters without pulling in Zod
 * or the recorder.
 */

export const MAX_STACK_FRAMES = 24;
export const MAX_STACK_FRAME_CHARS = 512;
export const MAX_STACK_TOTAL_CHARS = 8192;
export const MAX_STACK_INPUT_CHARS = 16 * 1024;
export const MAX_STACK_RAW_LINE_CHARS = 1024;

const MAX_STACK_NAME_CHARS = 128;
const MAX_STACK_MESSAGE_CHARS = 1024;
const LINE_BREAK = /[\r\n\u2028\u2029]/;
const STACK_LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/;
const COLON_LOCATION_END = /:\d+(?::\d+)?\)?$/;
const SPECIAL_LOCATION_END =
  /(?:\((?:native|\[native code\]|<anonymous>|index \d+)\)|(?:^|\s)(?:native|\[native code\]|<anonymous>|index \d+))$/;
const SAFARI_SPECIAL_LOCATION = /^(?:native|\[native code\]|<anonymous>)$/;

function hasFrameSyntax(frame: string): boolean {
  if (!frame || LINE_BREAK.test(frame)) return false;
  for (let index = 0; index < frame.length; index++) {
    const code = frame.charCodeAt(index);
    if ((code < 32 && code !== 9) || code === 127) return false;
  }
  if (/^at\s+\S/.test(frame)) {
    return COLON_LOCATION_END.test(frame) || SPECIAL_LOCATION_END.test(frame);
  }
  const at = frame.indexOf('@');
  if (at < 0) return false;
  // Reject message headers such as "Error: user@host:1:2" masquerading as frames.
  if (at > 0 && frame.slice(0, at).includes(':')) return false;
  const location = frame.slice(at + 1);
  if (!location) return false;
  return COLON_LOCATION_END.test(location) || SAFARI_SPECIAL_LOCATION.test(location);
}

function isValidStackFrame(frame: string): boolean {
  return (
    frame.length > 0 &&
    frame.length <= MAX_STACK_FRAME_CHARS &&
    frame === frame.trim() &&
    hasFrameSyntax(frame)
  );
}

function boundCapturedFrame(line: string): string | undefined {
  // Do not trim or run expressions over an unbounded line supplied by an error.
  if (!line || line.length > MAX_STACK_RAW_LINE_CHARS) return undefined;
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_STACK_FRAME_CHARS) {
    return hasFrameSyntax(trimmed) ? trimmed : undefined;
  }

  // Preserve the location suffix so a truncated frame still looks like a frame.
  // Only the bounded candidate is inspected, never the original long line.
  const suffixLength = Math.min(64, Math.floor(MAX_STACK_FRAME_CHARS / 4));
  const headLength = MAX_STACK_FRAME_CHARS - suffixLength - 1;
  const candidate = `${trimmed.slice(0, headLength)}…${trimmed.slice(-suffixLength)}`;
  return candidate.length <= MAX_STACK_FRAME_CHARS && hasFrameSyntax(candidate)
    ? candidate
    : undefined;
}

function isGenuineError(value: object): boolean {
  try {
    return (
      value instanceof Error ||
      (typeof DOMException !== 'undefined' && value instanceof DOMException)
    );
  } catch {
    return false;
  }
}

function readErrorHeader(error: object): { name: string; message: string } | null {
  try {
    const name = (error as { name?: unknown }).name;
    const message = (error as { message?: unknown }).message;
    if (
      typeof name !== 'string' ||
      typeof message !== 'string' ||
      name.length === 0 ||
      name.length > MAX_STACK_NAME_CHARS ||
      message.length > MAX_STACK_MESSAGE_CHARS
    ) {
      return null;
    }
    // These values are used only for an exact, in-memory header comparison.
    // They are never copied into an event or any serialized report field.
    return { name, message };
  } catch {
    return null;
  }
}

function removeExactHeader(stack: string, header: string): string | undefined {
  if (stack === header) return '';
  if (!stack.startsWith(header)) return undefined;
  const rest = stack.slice(header.length);
  if (rest.startsWith('\r\n')) return rest.slice(2);
  const first = rest.charCodeAt(0);
  if (first === 10 || first === 13 || first === 0x2028 || first === 0x2029) {
    return rest.slice(1);
  }
  // A prefix is not enough: the complete engine header must be an exact value
  // followed by a line boundary, otherwise the stack is ambiguous.
  return undefined;
}

function stripStandardEngineHeader(stack: string, name: string, message: string): string {
  // A name-only header is standard only for an empty message. With a
  // nonempty message, accepting it could expose a frame-like message line.
  const headers = message.length > 0 ? [`${name}: ${message}`] : [`${name}: `, name];
  for (const header of headers) {
    const rest = removeExactHeader(stack, header);
    // Headers are ordered longest first, so the full name/message form wins.
    if (rest !== undefined) return rest;
  }
  // No header match is valid only for a completely frame-only Safari/Firefox
  // stack. The strict parser below rejects any prose or ambiguous header.
  return stack;
}

function parseFrameLines(stack: string): string[] | undefined {
  // stack is bounded by captureStackFrames before this split. Every raw line is
  // bounded again before trim/regex work, and every emitted frame is bounded.
  const lines = stack.split(STACK_LINE_BREAK);
  const frames: string[] = [];
  let total = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (frames.length >= MAX_STACK_FRAMES || total >= MAX_STACK_TOTAL_CHARS) break;
    const rawLine = lines[index];
    if (rawLine.length > MAX_STACK_RAW_LINE_CHARS) return undefined;
    // Permit one terminal line ending, but no blank/prose lines in a stack.
    if (!rawLine && index === lines.length - 1) continue;
    const frame = boundCapturedFrame(rawLine);
    // In particular, never skip an unrecognized line and resume at a later
    // frame-like line: that could resume inside a multiline exception message.
    if (!frame) return undefined;
    if (total + frame.length > MAX_STACK_TOTAL_CHARS) break;
    frames.push(frame);
    total += frame.length;
  }
  return frames.length > 0 ? frames : undefined;
}

/**
 * Read frames from a genuine Error/DOMException while recording is active.
 * Returns undefined for plain objects, oversized input, unreadable headers, or
 * ambiguous stacks. A standard engine header is removed only by exact comparison
 * with the actual name/message in memory; those properties are never serialized.
 *
 * Browser JavaScript cannot prove that same-origin code has not mutated
 * Error.stack. The instanceof check, exact header handling, and strict frame-only
 * parsing limit accidental disclosure but are not a security boundary against
 * malicious same-origin script.
 */
export function captureStackFrames(error: unknown): string[] | undefined {
  try {
    if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
      return undefined;
    }
    if (!isGenuineError(error)) return undefined;
    let stack: unknown;
    try {
      stack = (error as { stack?: unknown }).stack;
    } catch {
      return undefined;
    }
    if (typeof stack !== 'string' || stack.length === 0 || stack.length > MAX_STACK_INPUT_CHARS) {
      return undefined;
    }
    const header = readErrorHeader(error);
    if (!header) return undefined;
    const frameStack = stripStandardEngineHeader(stack, header.name, header.message);
    // Some browsers omit the name/message header. Do not accept a headerless
    // stack if its beginning could instead be the message itself.
    if (
      frameStack === stack &&
      header.message &&
      removeExactHeader(stack, header.message) !== undefined
    )
      return undefined;
    return parseFrameLines(frameStack);
  } catch {
    return undefined;
  }
}

/**
 * Strict validation for received frame fields. Rejects arbitrary coercion,
 * raw multiline messages, non-frame strings, and anything over the bounds.
 */
export function validateStackFrames(input: unknown): string[] | undefined {
  try {
    if (!Array.isArray(input)) return undefined;
    if (input.length === 0 || input.length > MAX_STACK_FRAMES) return undefined;
    const frames: string[] = [];
    let total = 0;
    for (let i = 0; i < input.length; i += 1) {
      const value: unknown = input[i];
      if (typeof value !== 'string' || !isValidStackFrame(value)) return undefined;
      total += value.length;
      if (total > MAX_STACK_TOTAL_CHARS) return undefined;
      frames.push(value);
    }
    return frames;
  } catch {
    return undefined;
  }
}
