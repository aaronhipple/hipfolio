import { describe, expect, it } from 'vitest';
import {
  captureStackFrames,
  MAX_STACK_FRAME_CHARS,
  MAX_STACK_FRAMES,
  MAX_STACK_INPUT_CHARS,
  MAX_STACK_RAW_LINE_CHARS,
  MAX_STACK_TOTAL_CHARS,
  validateStackFrames,
} from './stackFrames';

function errorWithStack(message: string, stack: string, name = 'Error'): Error {
  const error = new Error(message);
  error.name = name;
  error.stack = stack;
  return error;
}

describe('stack frames', () => {
  it('captures V8 and Safari frames while removing only the exact error header', () => {
    const message = 'SECRET_MESSAGE at user@example.com';
    const stack = [
      `Error: ${message}`,
      '    at renderChart (/Users/alice/Library/Application Support/HipFolio/app.js:42:7)',
      '    at async openBook (https://app.example.test/assets/index-abc123.js:12:4)',
      '    at Object.<anonymous> (/home/alice/books/private.pdf:1:1)',
      '    at native',
      '    at Array.forEach (<anonymous>)',
      'workerBoot@file:///Users/alice/Code/hipfolio/src/storage/opfsWorker.ts:88:13',
      'onmessage@https://app.example.test/assets/worker.js:3:9',
    ].join('\r\n');

    expect(captureStackFrames(errorWithStack(message, stack))).toEqual([
      'at renderChart (/Users/alice/Library/Application Support/HipFolio/app.js:42:7)',
      'at async openBook (https://app.example.test/assets/index-abc123.js:12:4)',
      'at Object.<anonymous> (/home/alice/books/private.pdf:1:1)',
      'at native',
      'at Array.forEach (<anonymous>)',
      'workerBoot@file:///Users/alice/Code/hipfolio/src/storage/opfsWorker.ts:88:13',
      'onmessage@https://app.example.test/assets/worker.js:3:9',
    ]);
  });

  it('removes a multiline message header as an exact value, including frame-like message lines', () => {
    const message = [
      'SECRET_FIRST_LINE',
      'at forged (/Users/alice/FORGED.js:1:2)',
      'SECRET_LAST_LINE',
    ].join('\n');
    const stack = [`Error: ${message}`, '    at genuine (/Users/alice/genuine.js:2:3)'].join('\n');
    const frames = captureStackFrames(errorWithStack(message, stack));
    expect(frames).toEqual(['at genuine (/Users/alice/genuine.js:2:3)']);
    expect(JSON.stringify(frames)).not.toContain('SECRET_FIRST_LINE');
    expect(JSON.stringify(frames)).not.toContain('SECRET_LAST_LINE');
    expect(JSON.stringify(frames)).not.toContain('FORGED');

    // A different header or prose between frames is ambiguous; do not resume
    // parsing at a later frame-like line and risk serializing message content.
    expect(
      captureStackFrames(
        errorWithStack('actual message', 'Error: different message\nat forged (/tmp/forge.js:1:2)'),
      ),
    ).toBeUndefined();
    expect(
      captureStackFrames(
        errorWithStack(
          'at forged (/tmp/message.js:1:2)',
          'Error\nat forged (/tmp/message.js:1:2)\nat genuine (/tmp/genuine.js:2:3)',
        ),
      ),
    ).toBeUndefined();
    expect(
      captureStackFrames(
        errorWithStack(
          'actual message',
          'Error: actual message\nprose\nat forged (/tmp/forge.js:1:2)',
        ),
      ),
    ).toBeUndefined();
  });

  it('accepts unambiguous frame-only Safari stacks and rejects non-errors and throwing getters', () => {
    const safari = errorWithStack(
      'message is not part of this frame-only stack',
      [
        'workerBoot@file:///Users/alice/Code/hipfolio/src/storage/opfsWorker.ts:88:13',
        'onmessage@https://app.example.test/assets/worker.js:3:9',
      ].join('\n'),
    );
    expect(captureStackFrames(safari)).toEqual([
      'workerBoot@file:///Users/alice/Code/hipfolio/src/storage/opfsWorker.ts:88:13',
      'onmessage@https://app.example.test/assets/worker.js:3:9',
    ]);

    expect(captureStackFrames(null)).toBeUndefined();
    expect(captureStackFrames('Error: prose')).toBeUndefined();
    expect(captureStackFrames({ stack: 'at forged (/Users/alice/app.js:1:2)' })).toBeUndefined();
    expect(captureStackFrames(errorWithStack('', ''))).toBeUndefined();
    expect(
      captureStackFrames(errorWithStack('', 'Error: only a message\nnot a frame')),
    ).toBeUndefined();

    const throwing = new Error('SECRET_GETTER');
    Object.defineProperty(throwing, 'stack', {
      get(): string {
        throw new Error('SECRET_STACK_GETTER');
      },
    });
    expect(() => captureStackFrames(throwing)).not.toThrow();
    expect(captureStackFrames(throwing)).toBeUndefined();

    let reads = 0;
    const readable = new Error('');
    Object.defineProperty(readable, 'stack', {
      get(): string {
        reads += 1;
        return 'at guarded (/Users/alice/app.js:1:2)';
      },
    });
    expect(captureStackFrames(readable)).toEqual(['at guarded (/Users/alice/app.js:1:2)']);
    expect(reads).toBe(1);
  });

  it('bounds input, lines, captured frames, and total characters before processing', () => {
    const many = errorWithStack(
      '',
      Array.from(
        { length: MAX_STACK_FRAMES + 5 },
        (_, index) => `    at fn${index} (/Users/alice/app.js:${index + 1}:2)`,
      ).join('\n'),
    );
    expect(captureStackFrames(many)).toHaveLength(MAX_STACK_FRAMES);

    const longPath = `/${'a'.repeat(800)}/song.pdf`;
    const longFrames =
      captureStackFrames(errorWithStack('', `    at open (${longPath}:12:3)`)) ?? [];
    expect(longFrames).toHaveLength(1);
    const longFrame = longFrames[0];
    expect(longFrame.length).toBeLessThanOrEqual(MAX_STACK_FRAME_CHARS);
    expect(longFrame.length).toBe(MAX_STACK_FRAME_CHARS);
    expect(longFrame.startsWith('at open (/')).toBe(true);
    expect(longFrame.endsWith('/song.pdf:12:3)')).toBe(true);
    expect(longFrame).toContain('…');

    const paddedPath = `/${'b'.repeat(400)}.js`;
    const totalLimited = errorWithStack(
      '',
      Array.from(
        { length: MAX_STACK_FRAMES },
        (_, index) => `    at fn${index} (${paddedPath}:${index + 1}:2)`,
      ).join('\n'),
    );
    const capturedTotal = captureStackFrames(totalLimited) ?? [];
    expect(capturedTotal.length).toBeGreaterThan(0);
    expect(capturedTotal.length).toBeLessThan(MAX_STACK_FRAMES);
    const totalChars = capturedTotal.reduce((sum, frame) => sum + frame.length, 0);
    expect(totalChars).toBeLessThanOrEqual(MAX_STACK_TOTAL_CHARS);
    expect(totalChars).toBeGreaterThan(MAX_STACK_TOTAL_CHARS - MAX_STACK_FRAME_CHARS);

    expect(
      captureStackFrames(
        errorWithStack('', `at one (/tmp/one.js:1:2)\n${'x'.repeat(MAX_STACK_INPUT_CHARS)}`),
      ),
    ).toBeUndefined();
    expect(
      captureStackFrames(
        errorWithStack('', `at one (${'x'.repeat(MAX_STACK_RAW_LINE_CHARS)}.js:1:2)`),
      ),
    ).toBeUndefined();
  });

  it('validates strict frame-only arrays and rejects prose, raw messages, and out-of-bounds input', () => {
    const valid = [
      'at render (/Users/alice/Music/private-song.pdf:3:9)',
      'at worker (https://app.example.test/assets/worker.js:12:4)',
      'at native',
      'worker@file:///Users/alice/Code/app.js:1:2',
    ];
    expect(validateStackFrames(valid)).toEqual(valid);

    const maxFrames = Array.from(
      { length: MAX_STACK_FRAMES },
      (_, index) => `at fn${index} (/Users/alice/app.js:${index + 1}:2)`,
    );
    expect(validateStackFrames(maxFrames)).toEqual(maxFrames);

    const invalidInputs: unknown[] = [
      undefined,
      null,
      'at render (/Users/alice/app.js:1:2)',
      [],
      [1],
      [''],
      [' '],
      ['@'],
      ['at render'],
      ['Error: SECRET_MESSAGE'],
      ['a plain prose sentence'],
      ['at render (/Users/alice/app.js:1:2)\nError: SECRET_MESSAGE'],
      ['at render (/Users/alice/app.js:1:2)', 'Error: user@host:1:2'],
      [' at render (/Users/alice/app.js:1:2)'],
      ['at render (/Users/alice/app.js:1:2) '],
      ['at render (/Users/alice/app.js:1:2)', 42],
      ['at render (/Users/alice/app.js:1:2)', 'workerMessage@/Users/alice/app.js:1:2\nprose'],
      ['at render (/Users/alice/line\u2028break.js:1:2)'],
      ['at render (/Users/alice/control\u0000char.js:1:2)'],
      Array.from(
        { length: MAX_STACK_FRAMES + 1 },
        (_, index) => `at fn${index} (/Users/alice/app.js:${index + 1}:2)`,
      ),
      [`at render (/Users/alice/${'x'.repeat(MAX_STACK_FRAME_CHARS)}.js:1:2)`],
      Array.from({ length: 20 }, (_, index) => `at fn${index} (/${'x'.repeat(480)}.js:1:2)`),
    ];
    for (const input of invalidInputs) {
      expect(validateStackFrames(input)).toBeUndefined();
    }

    const throwingFrame = ['at render (/Users/alice/app.js:1:2)'];
    Object.defineProperty(throwingFrame, 0, {
      get(): string {
        throw new Error('SECRET_FRAME_GETTER');
      },
    });
    expect(() => validateStackFrames(throwingFrame)).not.toThrow();
    expect(validateStackFrames(throwingFrame)).toBeUndefined();
  });
});
