# Shared GamesScoreZZ_bot PostgreSQL integration

Only @EndToStartBot's Cloudflare Worker was changed. The uploaded friend bot (Python, running on Railway) has **not** been edited, and no external database connection has been attempted.

## Exact compatibility with uploaded `score-bott.zip`

The friend's `scores.py` defines the `wins` table with columns `user_id`, `name`, `username`, `game`, `points`, and other columns with defaults. A game winner is recorded using:

```sql
INSERT INTO wins (user_id, name, username, game, points)
VALUES ($1, $2, $3, $4, $5)
```

Cloudflare uses Node.js `pg` parameter markers `$1`–`$5`, **not** Python `%s` placeholders. Do not add `RETURNING`. The five values are:

- `user_id`: Telegram numeric user ID
- `name`: Telegram display name at the time of winning
- `username`: username without @, or null
- `game`: **`آخر حرف`**, not `الرقم الخفي`
- `points`: **10**

## Manual setup

1. **Rotate the exposed Railway database password before reusing the account.** Create a new insert-only PostgreSQL role or equivalent credential authorized for INSERT on wins, and necessary sequence permissions if the table uses SERIAL. Keep credentials exclusively in Railway/Cloudflare configuration; do not commit them.
2. Create a Cloudflare Hyperdrive configuration targeting the existing PostgreSQL database using the rotated credential. No Railway app is required for your game bot.
3. Bind it to the **production** Cloudflare Worker as `HYPERDRIVE`. If deployment uses Wrangler, add this block to wrangler.toml using the actual generated ID:

   ```toml
   [[hyperdrive]]
   binding = "HYPERDRIVE"
   id = "YOUR_REAL_CONFIG_ID"
   ```

4. Keep production Worker name, Telegram webhook, `BOT_TOKEN`, `WEBHOOK_SECRET`, and Durable Object `GAMES` unchanged. Confirm which Worker is live; current wrangler.toml uses `arabic-last-letter-game` while old Telegram screenshots pointed to `arabic-last-letter-bot`.
5. Install dependencies and run `npm test` and `npm run check` before merge and deployment.
6. Test **one real game winner**, then confirm in the friend's bot /checkpoints → total leaderboard that 10 new points appeared once. Never manually fake a win against the production database as a connection test.

## Friend's bot: optional manual category display

The uploaded friend's `bot.py` `GAMES` list does not include "آخر حرف". To display a separate **لوحة آخر حرف** button, only the friend's bot owner should add `("آخر حرف", "🔤")` to GAMES when they wish. Without it, the score can still be included in the total leaderboard. This change is **not part of this PR**.

## Safety limitations

Cloudflare game state and alarms remain on Durable Objects; the old local scores are retained but never updated. New wins are queued as `sharedWin:<chatId>:<roundId>`. No old scores are migrated. An unconfigured `HYPERDRIVE` causes events to remain pending and be rescheduled. A failed/uncertain database operation is marked `needs_review`, not automatically retried, because the friend's existing wins table has no shared unique game-event field. The gap between a successful SQL INSERT and marking the event delivered cannot be made exactly-once without a database-side idempotency mechanism. Do not replay flagged wins until a trusted operator has reviewed the corresponding database entries.

Use a separate, limited PostgreSQL user for game bot INSERTs. The game bot has no database SELECT, UPDATE, or DELETE operations, and doesn't alter the friend's score bot or schema.
