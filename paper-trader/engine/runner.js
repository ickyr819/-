import { Engine } from './engine.js';
import { createMarket } from './market.js';

const STEP_MS = 10_000;

/** Drives an engine on a timer. Shared by the browser worker and the Node server. */
export function createRunner({ saved, onState, market = createMarket() }) {
  let engine = new Engine({ market, saved });

  /** One loop per method; a round that overruns the interval skips, never overlaps. */
  function loop(method) {
    let busy = false;
    return async () => {
      if (busy) return;
      busy = true;
      const current = engine;
      try {
        await current[method]();
      } catch (err) {
        console.error(err);
        current.log('risk', 'warn', `內部錯誤：${String(err?.message ?? err).slice(0, 160)}`);
      } finally {
        busy = false;
      }
      if (current === engine) onState?.(engine);
    };
  }

  const protect = loop('protect');
  const scan = loop('scan');
  const timers = [setInterval(protect, STEP_MS), setInterval(scan, STEP_MS)];

  return {
    get engine() { return engine; },
    command({ type, config } = {}) {
      if (type === 'start') engine.start();
      else if (type === 'pause') engine.pause();
      else if (type === 'config') engine.configure(config);
      else if (type === 'reset') {
        const previous = engine.state.config;
        engine.state.running = false;
        engine = new Engine({ market, config: previous });
      } else return false;
      onState?.(engine);
      if (type === 'start') scan();
      return true;
    },
    stop() { timers.forEach(clearInterval); },
  };
}
