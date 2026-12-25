// Phone alerts, the database side: this app's push keys, which phones want alerts for
// which player, and sending the ones that are due.
//
// Two tables, push_keys and push_subscriptions. Until they exist in the database the
// feature is simply switched off: pushKeys() answers null, the app shows no alert
// buttons, and nothing here is ever an error for the pages around it.
import { eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../../db";
import { players, pushKeys, pushSubscriptions } from "../../db/schema";
import { alertFor, type AlertMatch } from "./alerts";
import { createPushKeys, sendPush, type PushKeys, type PushSubscriptionKeys } from "./push";

// Postgres' "that table doesn't exist" (42P01), however deep the drivers wrapped it.
function isMissingTable(err: unknown): boolean {
  for (let e = err; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === "42P01") return true;
  }
  return false;
}

// This app's own key pair, made by itself the first time it's needed and kept in the
// database. It has to stay the same: phones sign up for alerts from this one key.
let remembered: PushKeys | null = null;
export async function loadPushKeys(db: Db): Promise<PushKeys | null> {
  if (remembered) return remembered;
  try {
    let [row] = await db.select().from(pushKeys).where(eq(pushKeys.id, 1));
    if (!row) {
      // Two requests at once: the first to save wins, and both read that one back.
      await db.insert(pushKeys).values({ id: 1, ...(await createPushKeys()) }).onConflictDoNothing();
      [row] = await db.select().from(pushKeys).where(eq(pushKeys.id, 1));
    }
    remembered = row ? { publicKey: row.publicKey, privateKey: row.privateKey } : null;
    return remembered;
  } catch (err) {
    if (isMissingTable(err)) return null;
    throw err;
  }
}

type SessionNow = {
  matches: AlertMatch[];
  players: { id: number; name: string }[];
  courts: { id: string; label: string }[];
};

function currentAlert(playerId: number, now: SessionNow) {
  return alertFor(playerId, now.matches, (id) => now.players.find((p) => p.id === id)?.name ?? "?", now.courts);
}

// One phone follows one player: signing up again (another session, "Not you?") moves it.
// What is on the player's screen at that moment counts as already announced.
export async function savePushSubscription(db: Db, playerId: number, phone: PushSubscriptionKeys, now: SessionNow) {
  const lastAlert = currentAlert(playerId, now)?.key ?? null;
  await db
    .insert(pushSubscriptions)
    .values({ ...phone, playerId, lastAlert })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: { p256dh: phone.p256dh, auth: phone.auth, playerId, lastAlert },
    });
}

export async function deletePushSubscription(db: Db, endpoint: string) {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
}

// How many alerts one request may send: every one is an outside call, and a request
// gets about 50 of those in all.
const MAX_ALERTS_PER_RUN = 36;

// Sends every alert that is due in a session. Called (in the background) when the
// host's page has just picked up a change -- see GET /sessions/:id/live -- so it has the
// session's data already, and its own budget of outside calls.
export async function sendSessionAlerts(db: Db, sessionId: number, now: SessionNow, contact: string): Promise<void> {
  const keys = await loadPushKeys(db);
  if (!keys) return;
  const phones = await db
    .select({
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
      playerId: pushSubscriptions.playerId,
      lastAlert: pushSubscriptions.lastAlert,
    })
    .from(pushSubscriptions)
    .innerJoin(players, eq(pushSubscriptions.playerId, players.id))
    .where(eq(players.sessionId, sessionId));

  const due = phones
    .map((phone) => ({ phone, alert: currentAlert(phone.playerId, now) }))
    .filter((d): d is { phone: (typeof phones)[number]; alert: NonNullable<ReturnType<typeof currentAlert>> } =>
      d.alert !== null && d.alert.key !== d.phone.lastAlert,
    )
    // "You're up" before "You're next", should there ever be too many.
    .sort((a, b) => a.alert.key.localeCompare(b.alert.key))
    .slice(0, MAX_ALERTS_PER_RUN);
  if (due.length === 0) return;

  // Write down what is about to be announced, and only announce what this run managed
  // to write: with the host's page open on two devices, each alert still goes out once.
  const rows = sql.join(
    due.map((d) => sql`(${d.phone.endpoint}::text, ${d.alert.key}::text)`),
    sql`, `,
  );
  const claimed = await db.execute<{ endpoint: string }>(sql`
    update push_subscriptions as s set last_alert = v.alert
    from (values ${rows}) as v(endpoint, alert)
    where s.endpoint = v.endpoint and s.last_alert is distinct from v.alert
    returning s.endpoint
  `);
  const mine = new Set(claimed.rows.map((r) => r.endpoint));

  const gone: string[] = [];
  await Promise.all(
    due
      .filter((d) => mine.has(d.phone.endpoint))
      .map(async ({ phone, alert }) => {
        try {
          const message = JSON.stringify({ title: alert.title, body: alert.body, url: `/session/${sessionId}` });
          if ((await sendPush(phone, message, contact, keys)) === "gone") gone.push(phone.endpoint);
        } catch (err) {
          console.error("Could not send an alert:", err);
        }
      }),
  );
  if (gone.length > 0) await db.delete(pushSubscriptions).where(inArray(pushSubscriptions.endpoint, gone));
}
