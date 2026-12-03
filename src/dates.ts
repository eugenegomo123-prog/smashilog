// One way of writing dates and times everywhere in the app, so a session's
// date doesn't read "12/3/2026" on one screen, "Dec 3" on another and
// "3 Dec, 11:10 AM" on a third. All of them follow the phone's own language
// settings (the `undefined` locale) -- only the shape is fixed here:
//
//   formatDate      "Dec 3"            ("Dec 3, 2025" when it isn't this year)
//   formatDateLong  "Dec 3, 2026"      (always with the year)
//   formatTime      "11:10 AM"
//   formatDateTime  "11:10 AM" today, otherwise "Dec 3, 11:10 AM"
//                   (with the year when it isn't this year)

type When = string | number | Date;

function sameYear(d: Date) {
  return d.getFullYear() === new Date().getFullYear();
}

export function formatDate(when: When): string {
  const d = new Date(when);
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear(d) ? {} : { year: "numeric" }),
  });
}

export function formatDateLong(when: When): string {
  return new Date(when).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function formatTime(when: When): string {
  return new Date(when).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function formatDateTime(when: When): string {
  const d = new Date(when);
  if (d.toDateString() === new Date().toDateString()) return formatTime(d);
  return `${formatDate(d)}, ${formatTime(d)}`;
}
