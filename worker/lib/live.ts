import { sql } from "drizzle-orm";
import type { Db } from "../../db";

// A short fingerprint of everything the session pages show (the session, its players
// and their picture versions, its matches), worked out inside the database. Every
// open phone asks "anything new?" every few seconds, and almost always nothing is:
// comparing this one line replaces sending the whole roster and match list each time.
// Null when the session doesn't exist.
export async function sessionVersion(
  db: Db,
  sessionId: number,
): Promise<{ version: string; joinCode: string | null } | null> {
  const result = await db.execute<{ version: string; joinCode: string | null }>(sql`
    select
      s.join_code as "joinCode",
      md5(concat_ws('~',
        s::text,
        (select string_agg(p::text, '|' order by p.id) from players p where p.session_id = s.id),
        (select string_agg(m::text, '|' order by m.id) from matches m where m.session_id = s.id),
        (select string_agg(p.id || ':' || a.picture_updated_at, '|' order by p.id)
           from players p join accounts a on a.id = p.account_id where p.session_id = s.id)
      )) as version
    from sessions s
    where s.id = ${sessionId}
  `);
  return result.rows[0] ?? null;
}
