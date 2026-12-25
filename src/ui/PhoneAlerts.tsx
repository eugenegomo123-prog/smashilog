import { useState } from "react";
import { Icon } from "./Icon";
import type { PhoneAlerts } from "./usePhoneAlerts";

const DISMISSED_KEY = "smashilog_alerts_nudge_closed";

// One line on the player's Home while alerts are off, so people find out they exist.
// Closing it is remembered on this phone; the switch stays on the Me tab.
export function AlertsNudge({ alerts, onHow }: { alerts: PhoneAlerts; onHow: () => void }) {
  const [closed, setClosed] = useState(() => {
    try {
      return localStorage.getItem(DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  });
  if (closed || (alerts.state !== "off" && alerts.state !== "install")) return null;

  function close() {
    setClosed(true);
    try {
      localStorage.setItem(DISMISSED_KEY, "1");
    } catch {
      // Not remembered, then: it's closed until the page is opened again.
    }
  }

  return (
    <div className="card alerts-nudge">
      <Icon name="bell" size={20} className="alerts-bell" />
      <div className="alerts-nudge-text">
        <b>Get court alerts</b>
        <div className="caption">Even with your phone locked.</div>
      </div>
      {alerts.state === "off" ? (
        <button type="button" className="btn small primary" onClick={alerts.turnOn} disabled={alerts.busy}>
          Turn on
        </button>
      ) : (
        <button type="button" className="btn small" onClick={onHow}>
          How
        </button>
      )}
      <button type="button" className="alerts-close" aria-label="Close" onClick={close}>
        <Icon name="x" size={18} />
      </button>
    </div>
  );
}

// The Me tab's card: the switch, or what to do when this phone needs something first.
export function AlertsCard({ alerts }: { alerts: PhoneAlerts }) {
  const { state, busy, turnOn, turnOff } = alerts;
  if (state === "hidden") return null;
  return (
    <div className="card">
      <div className="row between" style={{ alignItems: "center" }}>
        <div style={{ minWidth: 0 }}>
          <div className="auto-title">Alerts on this phone</div>
          <div className="caption">
            {state === "on" && "On. You'll get one when you're next and when your court is ready."}
            {state === "off" && "Know when you're next and when your court is ready, even with the phone locked."}
            {state === "blocked" &&
              "Notifications are blocked for this site. Allow them in your phone or browser settings, then open this page again."}
            {state === "install" && "On iPhone and iPad, Smashilog needs to be on your Home Screen first:"}
          </div>
        </div>
        {(state === "on" || state === "off") && (
          <button
            type="button"
            role="switch"
            aria-checked={state === "on"}
            aria-label="Alerts on this phone"
            className="switch"
            onClick={state === "on" ? turnOff : turnOn}
            disabled={busy}
          >
            <span className="switch-knob" />
          </button>
        )}
      </div>
      {state === "install" && (
        <ol className="alerts-steps">
          <li>
            Tap the <b>Share</b> button, then <b>Add to Home Screen</b>.
          </li>
          <li>Open Smashilog from the new icon.</li>
          <li>Go back into this session, open this tab, and turn alerts on.</li>
        </ol>
      )}
    </div>
  );
}
