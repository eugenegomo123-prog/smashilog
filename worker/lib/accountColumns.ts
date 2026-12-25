import { getTableColumns } from "drizzle-orm";
import { accounts } from "../../db/schema";

// Every accounts column except the profile picture. The picture is a whole image
// stored as text (up to ~600 KB each), so a plain `db.select().from(accounts)` drags
// everybody's photo out of the database just to read a name or a rating -- the
// leaderboard and every finished match used to. Always select with this; only the
// two picture routes read `profilePicture`.
const { profilePicture: _picture, ...rest } = getTableColumns(accounts);
export const ACCOUNT_COLUMNS = rest;
