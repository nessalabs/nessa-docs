import { describe, expect, it } from 'vitest';
import { nodeCommandRunner } from './run.js';

describe('nodeCommandRunner', () => {
  it('answers only after the program has exited and all of its output was read', async () => {
    const size = 4 * 1024 * 1024;
    const script = `process.stdout.write('x'.repeat(${size} - 8) + '\\nVERDICT'); process.exitCode = 12;`;
    for (let round = 0; round < 5; round += 1) {
      let streamed = 0;
      const result = await nodeCommandRunner.run(process.execPath, ['-e', script], {
        cwd: process.cwd(),
        signal: new AbortController().signal,
        onOutput: (chunk) => { streamed += chunk.length; },
      });
      expect(result.code).toBe(12);
      expect(result.stdout.length).toBe(size);
      expect(result.stdout.endsWith('VERDICT')).toBe(true);
      expect(streamed).toBe(size);
    }
  });
});
