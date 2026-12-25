import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { alertDialog } from "../dialogs";

// "You're up" alerts on this phone, for the player shown on a session page. The server
// side is worker/lib/pushAlerts.ts; the alert itself is drawn by public/sw.js.
//
//   hidden  - not offered: alerts aren't set up on the server, or this browser can't
//   install - an iPhone/iPad in the browser: Apple only allows alerts once the site is
//             added to the Home Screen and opened from there
//   blocked - the person said no to notifications; only the phone's settings undo that
//   off/on  - can be switched here
export type AlertsState = "hidden" | "install" | "blocked" | "off" | "on";

export type PhoneAlerts = {
  state: AlertsState;
  busy: boolean;
  turnOn: () => Promise<void>;
  turnOff: () => Promise<void>;
};

function isIPhoneOrIPad(): boolean {
  // iPads say they are Macs, but Macs have no touch screen.
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

function isOnHomeScreen(): boolean {
  return (
    (navigator as { standalone?: boolean }).standalone === true ||
    window.matchMedia("(display-mode: standalone)").matches
  );
}

function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  const binary = atob(key.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

function sameKey(subscription: PushSubscription, key: string): boolean {
  const used = subscription.options.applicationServerKey;
  if (!used) return true; // this browser doesn't say
  const a = new Uint8Array(used);
  const b = keyBytes(key);
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function usePhoneAlerts({
  sessionId,
  playerId,
  active,
  isPrivate,
}: {
  sessionId: number;
  playerId: number | null;
  // A running session with a known player: otherwise there's nothing to announce.
  active: boolean;
  isPrivate: boolean;
}): PhoneAlerts {
  const [state, setState] = useState<AlertsState>("hidden");
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);

  useEffect(() => {
    let left = false;
    async function look(): Promise<AlertsState> {
      if (!active || playerId === null) return "hidden";
      const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
      // (A private session can't be reached from the Home Screen app: it doesn't have the
      // link's code. So on an iPhone there's nothing to offer there.)
      const needsHomeScreen = !supported && isIPhoneOrIPad() && !isOnHomeScreen() && !isPrivate;
      if (!supported && !needsHomeScreen) return "hidden";
      key.current = (await api.getPushKey()).key;
      if (!key.current) return "hidden";
      if (needsHomeScreen) return "install";
      if (Notification.permission === "denied") return "blocked";
      const worker = await navigator.serviceWorker.register("/sw.js");
      const existing = await worker.pushManager.getSubscription();
      if (!existing) return "off";
      if (!sameKey(existing, key.current)) {
        await existing.unsubscribe();
        return "off";
      }
      // Already on from an earlier session: follow this session's player from now on.
      await api.saveAlerts(sessionId, playerId, existing);
      return "on";
    }
    look()
      .catch(() => "hidden" as const) // no signal, or a browser that refuses: just don't offer it
      .then((found) => {
        if (!left) setState(found);
      });
    return () => {
      left = true;
    };
  }, [sessionId, playerId, active, isPrivate]);

  async function turnOn() {
    if (!key.current || playerId === null) return;
    setBusy(true);
    try {
      // First thing in the tap, or iPhones refuse to ask.
      const answer = await Notification.requestPermission();
      if (answer !== "granted") {
        setState(answer === "denied" ? "blocked" : "off");
        return;
      }
      const worker = await navigator.serviceWorker.ready;
      const subscription = await worker.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(key.current),
      });
      try {
        await api.saveAlerts(sessionId, playerId, subscription);
      } catch (err) {
        await subscription.unsubscribe();
        throw err;
      }
      setState("on");
    } catch (err) {
      await alertDialog(`Alerts weren't turned on. ${err instanceof Error ? err.message : ""}`.trim());
    } finally {
      setBusy(false);
    }
  }

  async function turnOff() {
    setBusy(true);
    try {
      const worker = await navigator.serviceWorker.ready;
      const subscription = await worker.pushManager.getSubscription();
      if (subscription) {
        await subscription.unsubscribe();
        // The phone is already unsubscribed; if this doesn't get through, the server
        // finds out by itself the next time it tries to send.
        await api.forgetAlerts(subscription.endpoint).catch(() => {});
      }
      setState("off");
    } catch (err) {
      await alertDialog(`Alerts weren't turned off. ${err instanceof Error ? err.message : ""}`.trim());
    } finally {
      setBusy(false);
    }
  }

  return { state, busy, turnOn, turnOff };
}
