// Calls render(state, now, visible) many times a second, using the server's clock.
// Calls onRevoked once, and stops, if the link this page uses has been replaced.
export function watch(url, render, onRevoked) {
  let state, clock;
  const tick = () => {
    if (!state) return;
    const now = clock + performance.now();
    const { current, showAt, hideAt } = state;
    render(state, now, current !== null && showAt !== null && now >= showAt && (hideAt === null || now < hideAt));
  };
  const connect = () => {
    const events = new EventSource(url);
    events.onmessage = (e) => {
      const next = JSON.parse(e.data);
      if (next.revoked) {
        state = null;
        events.close();
        return onRevoked();
      }
      state = next;
      clock = state.now - performance.now();
      tick();
    };
    // EventSource gives up for good on an HTTP error, and nobody is there to refresh OBS.
    events.onerror = () => { if (events.readyState === EventSource.CLOSED) setTimeout(connect, 3000); };
  };
  connect();
  setInterval(tick, 100);
}
