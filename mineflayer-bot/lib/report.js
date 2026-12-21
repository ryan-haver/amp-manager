'use strict';

// A disconnect can synchronously emit another event. Commit one outcome
// before quitting, and let the pipe finish writing even a large JSON report.
function createReporter(output, bot, results) {
  let sent = false;
  return (code, disconnect = false) => {
    if (sent) return;
    sent = true;
    // Capture the report before quit() triggers any more client callbacks.
    let body = JSON.stringify(results, null, 2);
    if (disconnect) {
      try { bot.quit(); }
      catch {
        body = JSON.stringify({ ...results, error: 'Bot disconnect failed' }, null, 2);
        code = 1;
      }
    }
    output.exitCode = code;
    output.stdout.write(body + '\n', error => output.exit(error ? 1 : code));
  };
}

module.exports = { createReporter };
