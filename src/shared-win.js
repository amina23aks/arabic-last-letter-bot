import { Client } from "pg";

// This label must be agreed with the maintainer of the shared leaderboard.
// Never pretend our game is "الرقم الخفي": that is a different game.
export const SHARED_GAME = "آخر حرف";
export const WIN_POINTS = 10;

// Cloudflare Worker -> Hyperdrive -> existing Railway PostgreSQL.
// Only INSERT is used. No schema changes, reads, deletes, or RETURNING.
export async function insertSharedWin(env, award, ClientType = Client) {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) return false;
  const userId = Number(award.user_id);
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error("Invalid winner ID");
  if (typeof award.name !== "string" || !award.name.trim()) throw new Error("Invalid winner name");
  const client = new ClientType({ connectionString });
  try {
    await client.connect();
    await client.query(
      "INSERT INTO wins (user_id, name, username, game, points) VALUES ($1, $2, $3, $4, $5)",
      [userId, award.name, award.username || null, SHARED_GAME, WIN_POINTS],
    );
    return true;
  } finally {
    await client.end().catch(() => {});
  }
}
