// Shown on the session pages while the phone can't reach the server. The page keeps
// showing the last thing it loaded and keeps trying, and this goes away by itself
// the moment an update gets through.
export function ConnectionNotice({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <div className="connection-notice" role="status">
      No connection — showing the last update. Reconnecting…
    </div>
  );
}
