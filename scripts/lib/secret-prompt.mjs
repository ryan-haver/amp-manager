// A single interactive input. No echo, shell command line, editor history or credential persistence.
import { stdin, stderr } from 'node:process';

export async function readHiddenLine(label) {
  if (!stdin.isTTY || !stderr.isTTY || !stdin.setRawMode) throw new Error('A terminal is required for hidden input.');
  const previous = stdin.isRaw;
  stdin.setRawMode(true);
  try {
    stderr.write(label);
    return await new Promise((resolve, reject) => {
      // Keep one element per Unicode code point so backspace cannot split a surrogate pair.
      const input = [];
      const end = error => {
        stdin.off('data', receive);
        stdin.off('end', cancel);
        stdin.off('close', cancel);
        stdin.off('error', cancel);
        clearTimeout(timer);
        if (error) reject(new Error('Input cancelled.'));
        else resolve(input.join(''));
      };
      const cancel = () => end(true);
      const receive = bytes => {
        for (const char of bytes) {
          if (char === '\r' || char === '\n') return end(false);
          if (char === '\x03' || char === '\x04' || char === '\x1b') return cancel();
          if (char === '\x7f' || char === '\b') input.pop();
          else if (input.length >= 4096) return cancel();
          else input.push(char);
        }
      };
      const timer = setTimeout(cancel, 120000);
      try {
        stdin.setEncoding('utf8');
        stdin.once('end', cancel);
        stdin.once('close', cancel);
        stdin.once('error', cancel);
        stdin.on('data', receive);
        // A previous hidden prompt explicitly paused this stream on completion.
        stdin.resume();
      } catch { cancel(); }
    });
  } finally {
    try { stdin.pause(); }
    finally {
      stdin.setRawMode(previous);
      stderr.write('\n');
    }
  }
}
