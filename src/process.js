// Crash capture: the errors that kill a Node process are exactly the ones teams never see,
// because the process dies before logs are shipped. These handlers log + flush first.

/**
 * @param {import('winston').Logger & {flush:Function}} logger
 * @param {{exitOnUncaught?:boolean, signals?:string[], flushTimeoutMs?:number, onShutdown?:Function, exit?:Function}} [o]
 * @returns {() => void} uninstall
 */
export function installProcessHandlers(logger, { exitOnUncaught = true, signals = ['SIGTERM', 'SIGINT'], flushTimeoutMs = 4_000, onShutdown, exit = (c) => process.exit(c) } = {}) {
  let shuttingDown = false;

  const onUncaught = async (err, origin) => {
    logger.error(`Uncaught exception${exitOnUncaught ? ' - process exiting' : ''}`, { err, fatal: true, origin, kind: 'crash' });
    await logger.flush?.(flushTimeoutMs);
    if (exitOnUncaught) exit(1);
  };

  const onRejection = (reason) => {
    let err = reason;
    if (!(reason instanceof Error)) {
      let text;
      try { text = JSON.stringify(reason); } catch { text = String(reason); }
      err = new Error(`Unhandled rejection with non-error value: ${text}`);
    }
    logger.error('Unhandled promise rejection', { err, kind: 'unhandled-rejection' });
  };

  const onSignal = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${sig} received - shutting down`, { kind: 'lifecycle' });
    try { await onShutdown?.(sig); } catch (err) { logger.error('Error during shutdown', { err }); }
    await logger.flush?.(flushTimeoutMs);
    exit(0);
  };

  const onWarning = (w) => logger.warn(`Process warning: ${w.name}: ${w.message}`, { kind: 'process-warning', code: w.code });

  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);
  process.on('warning', onWarning);
  const sigHandlers = signals.map((s) => { const h = () => onSignal(s); process.on(s, h); return [s, h]; });

  const uninstall = () => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onRejection);
    process.off('warning', onWarning);
    for (const [s, h] of sigHandlers) process.off(s, h);
  };
  uninstall.handlers = { onUncaught, onRejection, onSignal, onWarning }; // for tests
  return uninstall;
}
