import { createRunner } from './engine/runner.js';

// Runs in a worker because browsers slow page timers in background tabs.
let runner;

function publish(engine, withSave) {
  postMessage({ state: engine.snapshot(), saved: withSave ? engine.serialize() : undefined });
}

addEventListener('message', ({ data }) => {
  if (data.type === 'init') {
    let saved;
    try {
      saved = data.saved ? JSON.parse(data.saved) : undefined;
    } catch {
      saved = undefined;
    }
    runner = createRunner({ saved, onState: (engine) => publish(engine, true) });
    publish(runner.engine, false);
  } else {
    runner?.command(data);
  }
});
