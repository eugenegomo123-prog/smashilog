// Shown while the phone can't reach the server; it goes away by itself the moment an
// answer gets through. On the session pages it stands above the last thing they loaded.
// `loading` is for a page that has nothing to show yet (App.tsx): then it floats at the
// bottom of the screen instead.
export function ConnectionNotice({ show, loading = false }: { show: boolean; loading?: boolean }) {
  if (!show) return null;
  return (
    <div className={loading ? "connection-notice floating" : "connection-notice"} role="status">
      {loading ? "No connection. Trying again…" : "No connection — showing the last update. Reconnecting…"}
    </div>
  );
}
