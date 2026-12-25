const STORAGE_KEY = 'paper-trader-state';
const POLL_MS = 3000;

/**
 * Connects the page to an engine: the Node server when it is serving this page,
 * otherwise a worker inside this tab.
 */
export async function connect({ onState, onProblem }) {
  const first = await fetchState().catch(() => null);
  return first ? connectServer(first, onState, onProblem) : connectWorker(onState, onProblem);
}

async function fetchState() {
  const res = await fetch('./api/state', { cache: 'no-store' });
  if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) return null;
  const body = await res.json();
  return body?.version ? body : null;
}

function connectServer(first, onState, onProblem) {
  onState(first);
  setInterval(async () => {
    try {
      const state = await fetchState();
      if (!state) throw new Error('bad response');
      onProblem('');
      onState(state);
    } catch {
      onProblem('連不上背景程式。請確認終端機裡的程式還在執行，畫面會自動恢復。');
    }
  }, POLL_MS);
  return {
    mode: 'server',
    async command(message) {
      try {
        const res = await fetch('./api/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(message),
        });
        if (!res.ok) throw new Error(String(res.status));
        onState(await res.json());
      } catch {
        onProblem('指令沒有送出，請再試一次。');
      }
    },
  };
}

async function connectWorker(onState, onProblem) {
  if (!(await acquireTabLock())) {
    onProblem('模擬已經在另一個分頁執行。請回到那個分頁，或關掉它再重新整理這一頁。');
    return { mode: 'blocked', command() {} };
  }
  const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.addEventListener('message', ({ data }) => {
    if (data.saved) {
      try {
        localStorage.setItem(STORAGE_KEY, data.saved);
      } catch {
        onProblem('瀏覽器無法儲存紀錄，關閉分頁後這次的結果會消失。');
      }
    }
    onState(data.state);
  });
  worker.addEventListener('error', () => onProblem('模擬引擎載入失敗，請重新整理頁面。'));
  let saved = null;
  try {
    saved = localStorage.getItem(STORAGE_KEY);
  } catch {
    onProblem('瀏覽器禁止儲存資料，關閉分頁後紀錄會消失。');
  }
  worker.postMessage({ type: 'init', saved });
  return { mode: 'browser', command: (message) => worker.postMessage(message) };
}

/** Two tabs would overwrite each other's saved state. The lock is held until the tab closes. */
function acquireTabLock() {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    navigator.locks.request(STORAGE_KEY, { ifAvailable: true }, (lock) => {
      resolve(Boolean(lock));
      return lock ? new Promise(() => {}) : undefined;
    });
  });
}
