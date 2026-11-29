import assert from "node:assert/strict";
import test from "node:test";
import worker, { lifeIcons, WordGame } from "./src/index.js";
import { insertSharedWin, SHARED_GAME } from "./src/shared-win.js";

const chat = { id: -987, type: "supergroup" };
const host = { id: 10, first_name: "آمنة", username: "mefxyou" };
const second = { id: 20, first_name: "صنارة", last_name: "صيد <>&", username: "second_account" };
const admin = { id: 30, first_name: "محمد" };
const env = { BOT_TOKEN: "123:test-token", WEBHOOK_SECRET: "test-webhook" };

class Storage {
  data = new Map();
  alarmAt = null;

  async get(key) { return structuredClone(this.data.get(key)); }

  async put(key, value) { this.data.set(key, structuredClone(value)); }

  async list({ prefix }) {
    return new Map([...this.data].filter(([key]) => key.startsWith(prefix)));
  }

  async delete(key) { this.data.delete(key); }

  async setAlarm(time) { this.alarmAt = time; }

  async deleteAlarm() { this.alarmAt = null; }

  async transaction(action) {
    const transaction = new Storage();
    transaction.data = structuredClone(this.data);
    transaction.alarmAt = this.alarmAt;
    const result = await action(transaction);
    this.data = transaction.data;
    this.alarmAt = transaction.alarmAt;
    return result;
  }
}

function fixture(t, overrides = {}) {
  const config = { ...env, ...overrides };
  const storage = new Storage();
  const calls = [];
  let telegramFailure;
  let now = 1_800_000_000_000;
  let updateId = 0;
  let messageId = 0;
  const objects = new Map();
  const bindings = {
    idFromName: String,
    get(id) {
      if (!objects.has(id)) objects.set(id, new WordGame({ storage: new Storage() }, config));
      return objects.get(id);
    },
  };
  config.GAMES = bindings;
  let object = new WordGame({ storage }, config);
  objects.set(String(chat.id), object);
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const method = new URL(url).pathname.split("/").at(-1);
    const body = JSON.parse(options.body);
    calls.push({ method, ...body });
    if (telegramFailure) return telegramFailure(method, body);
    const result = method === "getChatMember"
      ? { status: body.user_id === admin.id ? "administrator" : "member" }
      : { message_id: ++messageId };
    return Response.json({ ok: true, result });
  });

  function dispatch(update, id = ++updateId) {
    return object.fetch(new Request("https://internal/update", {
      method: "POST",
      body: JSON.stringify({ update_id: id, ...update }),
    }));
  }

  function msg(text, from = host, date = Math.floor(now / 1000), id, replyId) {
    return dispatch({ message: { chat, from, text, date, ...(replyId ? { reply_to_message: { message_id: replyId } } : {}) } }, id);
  }

  function callback(data, from = second, id = messageId) {
    return dispatch({ callback_query: { id: `callback-${updateId}`, from, data, message: { chat, message_id: id } } });
  }

  const last = (method = "sendMessage") => calls.findLast(call => call.method === method);
  const game = () => storage.get("game");
  const alarm = () => object.alarm();
  const at = (time) => { now = time; };
  const expire = async () => {
    at((await game()).deadline);
    await alarm();
  };
  const open = async () => {
    await msg("/start");
    return last().reply_markup.inline_keyboard[0].map(button => button.callback_data);
  };
  function webhook(update, routing = bindings) {
    return worker.fetch(new Request("https://worker/webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": env.WEBHOOK_SECRET },
      body: JSON.stringify(update),
    }), { ...config, GAMES: routing });
  }

  const restart = () => {
    for (const [id, instance] of objects) {
      objects.set(id, new WordGame({ storage: instance.ctx.storage }, config));
    }
    object = objects.get(String(chat.id));
  };
  return { dispatch, storage, calls, game, webhook, bindings, failTelegram: handler => { telegramFailure = handler; }, msg, callback, open, at, alarm, expire, last, restart, now: () => now };
}

test("short help and private start show the real last-letter game rules", async t => {
  const f = fixture(t);
  await f.msg("/help");
  assert.match(f.last().text, /📜 طريقة اللعب/);
  assert.match(f.last().text, /50 لاعب/);
  assert.match(f.last().text, /ردّ على رسالة/);
  assert.match(f.last().text, /15 ثانية/);
  assert.doesNotMatch(f.last().text, /الرقم الخفي/);
  await f.webhook({ message: { chat: { id: host.id, type: "private" }, from: host, text: "/start" } });
  assert.match(f.last().text, /طريقة اللعب/);
  await f.webhook({ message: { chat: { id: host.id, type: "private" }, from: host, text: "/help" } });
  assert.match(f.last().text, /آخر حرف/);
});

test("registration keeps 120 seconds, working buttons and host/admin cancellation", async t => {
  const f = fixture(t);
  const [join, start] = await f.open();
  assert.equal((await f.game()).deadline, f.now() + 120000);
  assert.deepEqual(f.last().reply_markup.inline_keyboard[0].map(x => x.text), ["انضمام للجولة", "بدء الجولة"]);
  await f.callback(start, host);
  assert.match(f.last("answerCallbackQuery").text, /لاعبين اثنين/);
  await f.callback(join);
  await f.msg("/cancelgame", second);
  assert.equal((await f.game()).phase, "lobby");
  await f.msg("/cancelgame", admin);
  assert.equal((await f.game()).phase, "idle");
  await f.open();
  assert.equal((await f.game()).phase, "lobby");
});

test("50 players can join, but the 51st cannot", async t => {
  const f = fixture(t);
  const [join] = await f.open();
  for (let i = 0; i < 49; i++) {
    await f.callback(join, { id: 1000 + i, first_name: "لاعبة " + i });
  }
  assert.equal((await f.game()).players.length, 50);
  await f.callback(join, { id: 99999, first_name: "زائدة" });
  assert.equal((await f.game()).players.length, 50);
  assert.match(f.last("answerCallbackQuery").text, /50 لاعب/);
});

test("turn needs a Telegram reply to the active bot message and keeps 15 seconds", async t => {
  const f = fixture(t);
  const [join, start] = await f.open();
  await f.callback(join);
  await f.callback(start, host);
  let g = await f.game();
  assert.equal(g.phase, "playing");
  assert.equal(g.deadline, f.now() + 15000);
  assert.ok(Number.isSafeInteger(g.turnMessageId));
  const first = g.players[0].id === host.id ? host : second;
  await f.msg("أب", first);
  assert.deepEqual((await f.game()).used, []);
  assert.match(f.last().text, /ردّي على رسالة دورك/);
  await f.msg("أب", first, Math.floor(f.now()/1000), undefined, g.turnMessageId+100);
  assert.deepEqual((await f.game()).used, []);
  await f.msg("أب", first, Math.floor(f.now()/1000), undefined, g.turnMessageId);
  g = await f.game();
  assert.deepEqual(g.used, ["اب"]);
  assert.equal(g.deadline, f.now() + 15000);
  assert.ok(Number.isSafeInteger(g.turnMessageId));
  assert.match(f.last().text, /دور/);
  assert.match(f.last().text, /اكتب كلمة تبدأ ب: <b>ب<\/b>/);
});

test("the same turn message changes from 15 to 10 to 5 seconds", async t => {
  const f = fixture(t);
  const [join, start] = await f.open();
  await f.callback(join);
  await f.callback(start, host);
  const game = await f.game();
  const turnId = game.turnMessageId;
  const t0 = f.now();
  assert.equal(f.storage.alarmAt, t0 + 5000);
  f.at(t0 + 5000);
  await f.alarm();
  assert.equal(f.last("editMessageText").message_id, turnId);
  assert.match(f.last("editMessageText").text, /10 ثانية/);
  assert.equal(f.storage.alarmAt, t0 + 10000);
  f.at(t0 + 10000);
  await f.alarm();
  assert.equal(f.last("editMessageText").message_id, turnId);
  assert.match(f.last("editMessageText").text, /5 ثانية/);
  assert.equal(f.storage.alarmAt, t0 + 15000);
  f.at(t0 + 15000);
  await f.alarm();
  assert.match(f.calls.filter(c => c.method === "sendMessage").at(-2).text, /انتهى وقت/);
  assert.match(f.calls.filter(c => c.method === "sendMessage").at(-2).text, /💚💚🕊️/);
});

test("repeated word receives short wording, and uses normalized Arabic", async t => {
  const f = fixture(t);
  const [join, start] = await f.open();
  await f.callback(join);
  await f.callback(start, host);
  let game = await f.game();
  const first = game.players[0].id === host.id ? host : second;
  const next = first.id === host.id ? second : host;
  await f.msg("أب", first, Math.floor(f.now()/1000), undefined, game.turnMessageId);
  game = await f.game();
  await f.msg("بَدا", next, Math.floor(f.now()/1000), undefined, game.turnMessageId);
  game = await f.game();
  await f.msg("أب", first, Math.floor(f.now()/1000), undefined, game.turnMessageId);
  assert.match(f.last().text, /الكلمة مكررة، استخدم كلمة أخرى/);
  assert.deepEqual((await f.game()).used, ["اب", "بدا"]);
});

test("old stored score balances are untouched; game does not award local points", async t => {
  const f = fixture(t);
  const scores = { 10: { points: 70, wins: 7 } };
  await f.storage.put("scores", scores);
  const [join, start] = await f.open();
  await f.callback(join);
  await f.callback(start, host);
  for (let i=0;i<5;i++) {
    const game = await f.game();
    if (game.phase === "idle") break;
    f.at(game.deadline);
    await f.alarm();
  }
  assert.equal((await f.game()).phase, "idle");
  assert.deepEqual(await f.storage.get("scores"), scores);
  assert.equal(await f.storage.get("rewardEvents"), undefined);
});

test("registered menus contain only group start/cancelgame/help and private start/help", async t => {
  const old = process.env.BOT_TOKEN;
  const requests = [];
  process.env.BOT_TOKEN = env.BOT_TOKEN;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const method = new URL(url).pathname.split("/").at(-1);
    requests.push([method, JSON.parse(options.body)]);
    return Response.json({ ok: true, result: method === "getMe" ? { username: "EndToStartBot" } : true });
  });
  try { await import("./scripts/register-commands.mjs?clean"); }
  finally { if (old === undefined) delete process.env.BOT_TOKEN; else process.env.BOT_TOKEN = old; }
  assert.deepEqual(requests[1][1].commands.map(x=>x.command), ["start","cancelgame","help"]);
  assert.deepEqual(requests[2][1].commands.map(x=>x.command), ["start","cancelgame","help"]);
  assert.deepEqual(requests[3][1].commands.map(x=>x.command), ["start","help"]);
});

test("winner is queued once for shared scores without restoring local points", async t => {
  const f = fixture(t);
  const archived = { 10: { user_id: 10, name: "آمنة", points: 40, wins: 4 } };
  await f.storage.put("scores", archived);
  const [join, start] = await f.open();
  await f.callback(join);
  await f.callback(start, host);
  for (let i = 0; i < 5; i++) {
    const game = await f.game();
    if (game.phase === "idle") break;
    f.at(game.deadline);
    await f.alarm();
  }
  const done = await f.game();
  assert.equal(done.phase, "idle");
  const outbox = await f.storage.list({ prefix: "sharedWin:" });
  assert.equal(outbox.size, 1);
  const event = [...outbox.values()][0];
  assert.equal(event.status, "pending");
  assert.equal(event.award.points, 10);
  assert.ok(["mefxyou", "second_account"].includes(event.award.username));
  assert.deepEqual(await f.storage.get("scores"), archived);
  await new WordGame({ storage: f.storage }, env).save({ ...done, pendingWin: event.award });
  assert.equal((await f.storage.list({ prefix: "sharedWin:" })).size, 1);
  assert.deepEqual(await f.storage.get("scores"), archived);
  assert.ok(f.storage.alarmAt > f.now());
});

test("shared points use insert-only SQL with the correct separate game label", async () => {
  const calls = [];
  class TestClient {
    constructor(options) { calls.push(["new", options.connectionString]); }
    async connect() { calls.push(["connect"]); }
    async query(sql, params) { calls.push(["query", sql, params]); }
    async end() { calls.push(["end"]); }
  }
  assert.equal(SHARED_GAME, "آخر حرف");
  const env = { HYPERDRIVE: { connectionString: "postgresql://fake-test-connection" } };
  assert.equal(await insertSharedWin(env, {
    user_id: 10, name: "آمنة", username: "mefxyou",
  }, TestClient), true);
  const query = calls.find(entry => entry[0] === "query");
  assert.match(query[1], /^INSERT INTO wins \(user_id, name, username, game, points\) VALUES/);
  assert.doesNotMatch(query[1], /RETURNING|DELETE|UPDATE|SELECT/);
  assert.deepEqual(query[2], [10, "آمنة", "mefxyou", "آخر حرف", 10]);
  assert.equal(calls.filter(entry => entry[0] === "end").length, 1);
  assert.equal(await insertSharedWin({}, { user_id: 10, name: "آمنة" }, TestClient), false);
});
