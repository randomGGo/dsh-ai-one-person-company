const READ_TIMEOUT_MS = 15_000;

export async function readWithDeadline(read, controller = new AbortController()) {
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(new DOMException('读取超过 15 秒', 'TimeoutError')), READ_TIMEOUT_MS);
  let abort;
  try {
    const interrupted = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([
      interrupted,
      Promise.resolve().then(() => { signal.throwIfAborted(); return read(signal); }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
