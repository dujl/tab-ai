// Deliver complete frames as (event name, raw data) and retain an incomplete tail.
export function parseSseChunk(buffer, onEvent) {
  const separator = /\r?\n\r?\n/g;
  let start = 0;
  for (const match of buffer.matchAll(separator)) {
    let type = 'message';
    const data = [];
    for (const line of buffer.slice(start, match.index).split(/\r?\n/)) {
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') type = value || 'message';
      if (field === 'data') data.push(value);
    }
    if (data.length) onEvent(type, data.join('\n'));
    start = match.index + match[0].length;
  }
  return buffer.slice(start);
}

export function createSseClient({
  url,
  getToken,
  onEvent,
  onStatus = () => {},
  fetchImpl = fetch,
}) {
  let controller, retry, watchdog;
  let connected = false;
  let delay = 1000;

  function stop() {
    clearTimeout(retry);
    clearTimeout(watchdog);
    controller?.abort();
    controller = undefined;
    connected = false;
    delay = 1000;
  }

  async function connect() {
    const token = getToken();
    if (!token) return;
    const attempt = (controller = new AbortController());
    const { signal } = attempt;
    // Allow two missed heartbeats before falling back on a stalled connection.
    function armWatchdog() {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => attempt.abort(), 45_000);
    }
    armWatchdog();
    let reader;
    try {
      const response = await fetchImpl(url, {
        headers: { Authorization: 'Bearer ' + token, Accept: 'text/event-stream' },
        signal,
      });
      if (signal.aborted) return;
      if (!response.ok || !response.body) {
        void response.body?.cancel();
        if (response.status === 401) {
          stop();
          onStatus('unauthorized');
        }
        return;
      }
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        buffer = parseSseChunk(buffer + decoder.decode(value, { stream: true }), (type, data) => {
          if (signal.aborted) return;
          const event = { ...JSON.parse(data), type };
          armWatchdog();
          if (!connected) {
            connected = true;
            delay = 1000;
            onStatus('connected');
          }
          onEvent(event);
        });
      }
    } catch {
      // Network errors, aborted reads and malformed streams all require a fresh reader.
    } finally {
      if (reader) void reader.cancel().catch(() => {});
      if (controller === attempt) {
        clearTimeout(watchdog);
        connected = false;
        retry = setTimeout(connect, delay + Math.floor(Math.random() * 200));
        delay = Math.min(15_000, delay * 2);
        onStatus('disconnected');
      }
    }
  }

  return {
    start() {
      if (!controller) void connect();
    },
    stop,
    reconnectNow() {
      stop();
      void connect();
    },
    isConnected: () => connected,
  };
}
