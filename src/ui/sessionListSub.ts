import type { Session } from "../api";
import { formatDate } from "../dates";

// The detail line under a session's name in the session lists: when it was
// (the day it started, or ended for a past one) and how many players it has --
// "Dec 3 · 14 players". The host's list also shows the court count, and a
// private session ends with "Private" (only the host ever sees those listed).
export function sessionListSub(session: Session, withCourts = false): string {
  const parts = [formatDate(session.status === "ended" ? (session.endedAt ?? session.createdAt) : session.createdAt)];
  if (session.playerCount != null) parts.push(`${session.playerCount} ${session.playerCount === 1 ? "player" : "players"}`);
  if (withCourts) parts.push(`${session.courtCount} ${session.courtCount === 1 ? "court" : "courts"}`);
  if (session.isPrivate) parts.push("Private");
  return parts.join(" · ");
}
