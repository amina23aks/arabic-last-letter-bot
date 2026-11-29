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

  function msg(text, from = host, date = Math.floor(now / 1000), id) {
    return dispatch({ message: { chat, from, text, date } }, id);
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
    await msg("/game");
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

test("registration deadline, buttons, edits, duplicate joins and cancellation", async t => {
  const f = fixture(t);
  const [join, start] = await f.open();
  const game = await f.game();
  assert.equal(game.deadline, f.now() + 120_000);
  assert.equal(f.storage.alarmAt, game.deadline);
  assert.match(f.last().text, /عدد المسجلين: 1/);
  assert.deepEqual(f.last().reply_markup.inline_keyboard[0].map(button => button.text),
    ["انضمام للجولة", "بدء الجولة"]);
  await f.callback(start, host);
  assert.match(f.last("answerCallbackQuery").text, /لاعبين اثنين/);
  await f.callback(join);
  assert.match(f.last("editMessageText").text, /عدد المسجلين: 2/);
  const oldMessage = game.lobbyMessageId;
  assert.equal(f.last("editMessageText").message_id, oldMessage);
  await f.callback(join, second, oldMessage);
  assert.match(f.last("answerCallbackQuery").text, /من قبل/);
  assert.equal((await f.game()).players.length, 2);
  assert.equal((await f.game()).deadline, game.deadline);
  await f.msg("/cancelgame", second);
  assert.equal((await f.game()).phase, "lobby");
  await f.msg("/cancelgame", admin);
  assert.equal((await f.game()).phase, "idle");
  assert.equal(f.storage.alarmAt, null);
  assert.deepEqual(f.last("editMessageReplyMarkup").reply_markup.inline_keyboard, []);
  await f.open();
  await f.callback(join, second, oldMessage);
  assert.equal((await f.game()).players.length, 1);
});

test("host and admin can start with the button, while the old command gives instructions", async t => {
  const f = fixture(t);
  const [join, start] = await f.open();
  await f.callback(join);
  await f.callback(start);
  assert.match(f.last("answerCallbackQuery").text, /مشرف/);
  await f.msg("/startgame", second);
  assert.match(f.last().text, /اضغط «بدء الجولة»/);
  await f.msg("/startgame@OtherBot");
  assert.equal((await f.game()).phase, "lobby");
  await f.msg("/startgame@EndToStartBot");
  assert.equal((await f.game()).phase, "lobby");
  await f.callback(start, host);
  assert.equal((await f.game()).phase, "playing");
  assert.equal(f.storage.alarmAt, f.now() + 15_000);
  assert.ok(f.calls.some(call => call.text?.includes("صنارة صيد &lt;&gt;&amp; — 💚💚💚")));
  assert.ok(!f.calls.some(call => call.text?.includes("second_account")));
  await f.msg("/cancelgame");
  assert.equal((await f.game()).phase, "idle");
  const [newJoin, newStart] = await f.open();
  await f.callback(newJoin);
  await f.callback(newStart, admin);
  assert.equal((await f.game()).phase, "playing");
  assert.equal(f.last("answerCallbackQuery").text, "بدأت الجولة.");
});

test("registration auto-cancels with one player and auto-starts once at the deadline", async t => {
  const f = fixture(t);
  await f.open();
  f.restart();
  await f.expire();
  assert.equal((await f.game()).phase, "idle");
  assert.match(f.last().text, /لعدم تسجيل لاعبين/);
  const [join, start] = await f.open();
  await f.callback(join);
  const deadline = (await f.game()).deadline;
  f.at(deadline - 1);
  await f.alarm();
  assert.equal((await f.game()).phase, "lobby");
  f.at(deadline);
  await Promise.all([f.callback(start, host), f.alarm(), f.msg("/startgame")]);
  assert.equal((await f.game()).phase, "playing");
  assert.equal(f.storage.alarmAt, deadline + 15_000);
  assert.equal(f.calls.filter(call => call.text?.startsWith("بدأت الجولة!")).length, 1);
  assert.equal(f.calls.filter(call => call.method === "editMessageReplyMarkup").length, 2);
});

test("life icons render three positions for every chance count", () => {
  assert.deepEqual([0, 1, 2, 3].map(lifeIcons), ["🕊️🕊️🕊️", "💚🕊️🕊️", "💚💚🕊️", "💚💚💚"]);
});

test("Arabic normalization, turn ownership, wrong letter and repeat handling", async t => {
  const f = fixture(t);
  const [join, start] = await f.open();
  await f.callback(join);
  await f.callback(start, host);
  const [first, next] = (await f.game()).players.map(player => player.id === host.id ? host : second);
  await f.msg("أب", next);
  assert.deepEqual((await f.game()).used, []);
  const before = f.calls.length;
  await f.msg("أَب", first);
  assert.deepEqual((await f.game()).used, ["اب"]);
  assert.equal(f.calls.length, before + 1);
  assert.match(f.last().text, /اكتب كلمة تبدأ بحرف: <b>ب<\/b>/);
  assert.equal(f.last().parse_mode, "HTML");
  const name = next.id === host.id ? "آمنة" : "صنارة صيد &lt;&gt;&amp;";
  assert.equal(f.last().text, `دور ${name}!\n\nاكتب كلمة تبدأ بحرف: <b>ب</b>\n\n⏳ الوقت المتبقي: 15 ثانية\n\nالفرص: 💚💚💚 (3/3)`);
  await f.msg("قلم", next);
  assert.ok(f.last().text.includes("«<b>ب</b>»"));
  assert.equal(f.last().parse_mode, "HTML");
  await f.msg("بَدَأ", next);
  assert.deepEqual((await f.game()).used, ["اب", "بدا"]);
  await f.msg("إب", first);
  assert.match(f.last().text, /استُعملت من قبل/);
  assert.equal((await f.game()).used.length, 2);
});

test("timeouts and duplicate updates create one pending shared win without changing archived scores", async t => {
  const f = fixture(t);
  const archived = { 10: { user_id: 10, name: "آمنة", points: 40, wins: 4 } };
  await f.storage.put("scores", archived);
  const [join, start] = await f.open();
  await f.callback(join);
  await f.callback(start, host);
  let game = await f.game();
  const first = game.players[0].id === host.id ? host : second;
  f.at(game.deadline);
  const lateDate = Math.floor(f.now() / 1000) - 1;
  await Promise.all([f.msg("أب", first, lateDate, 999), f.alarm()]);
  await f.msg("أب", first, lateDate, 999);
  assert.deepEqual((await f.game()).players.map(player => player.lives), [2, 3]);
  f.restart();
  for (let i = 0; i < 4; i++) await f.expire();
  game = await f.game();
  assert.equal(game.phase, "idle");
  const outbox = await f.storage.list({ prefix: "sharedWin:" });
  assert.equal(outbox.size, 1);
  const [record] = outbox.values();
  assert.equal(record.status, "pending");
  assert.equal(record.award.points, 10);
  assert.equal(record.award.username, [host, second].find(p => p.id === record.award.user_id).username);
  assert.deepEqual(await f.storage.get("scores"), archived);
  await new WordGame({ storage: f.storage }, env).save({ ...game, pendingReward: record.award });
  assert.equal((await f.storage.list({ prefix: "sharedWin:" })).size, 1);
  assert.deepEqual(await f.storage.get("scores"), archived);
  await f.msg("/mypoints");
  assert.match(f.last().text, /GamesScoreZZ_bot/);
  await f.msg("/leaderboard");
  assert.match(f.last().text, /checkpoints/);
});


test("webhook routes group /start, registers the host, and updates the player list", async t => {
  const f = fixture(t);
  const routeNames = [];
  const dispatch = (text, update_id) => f.webhook({ update_id, message: { chat, from: host, text } }, {
    idFromName(name) { routeNames.push(name); return name; },
    get(id) {
      assert.equal(id, String(chat.id));
      return f.bindings.get(id);
    },
  });

  await dispatch("/start@OtherBot", 100);
  assert.equal(await f.game(), undefined);
  assert.equal((await dispatch("/start@EndToStartBot", 101)).status, 200);
  const lobby = await f.game();
  assert.equal(lobby.hostId, host.id);
  assert.deepEqual(lobby.players.map(player => player.id), [host.id]);
  assert.equal(lobby.deadline, f.now() + 120_000);
  assert.match(f.last().text, /1\. آمنة/);
  const [join, start] = f.last().reply_markup.inline_keyboard[0].map(button => button.callback_data);
  const beforeReplay = f.calls.length;
  await dispatch("/start@EndToStartBot", 101);
  assert.equal(f.calls.length, beforeReplay);
  await dispatch("/start", 102);
  assert.match(f.last().text, /بالفعل/);
  assert.equal((await f.game()).roundId, lobby.roundId);
  await f.callback(join, second, lobby.lobbyMessageId);
  assert.match(f.last("editMessageText").text, /2\. صنارة صيد <>&/);
  await f.callback(start, host, lobby.lobbyMessageId);
  assert.equal((await f.game()).phase, "playing");
  assert.equal(f.storage.alarmAt, f.now() + 15_000);
  assert.match(f.last().text, /أي كلمة عربية صالحة/);
  assert.deepEqual(routeNames, Array(4).fill(String(chat.id)));
});



test("a failed lobby message is logged safely and the same webhook can retry", async t => {
  const f = fixture(t);
  const error = t.mock.method(console, "error", () => {});
  const update = { update_id: 100, message: { chat, from: host, text: "/start" } };
  f.failTelegram(() => Response.json({
    ok: false, error_code: 403, description: `Sensitive: ${env.BOT_TOKEN}`,
  }, { status: 403 }));
  assert.equal((await f.webhook(update)).status, 500);
  assert.equal(await f.game(), undefined);
  assert.equal(f.storage.alarmAt, null);
  assert.deepEqual(error.mock.calls[0].arguments[1], {
    message: "Telegram sendMessage failed", status: 403, telegramCode: 403,
  });
  f.failTelegram(null);
  assert.equal((await f.webhook(update)).status, 200);
  assert.equal((await f.game()).phase, "lobby");
});

test("registration script replaces the scoped command lists on repeated runs", async t => {
  const token = process.env.BOT_TOKEN;
  const requests = [];
  process.env.BOT_TOKEN = env.BOT_TOKEN;
  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const method = new URL(url).pathname.split("/").at(-1);
    requests.push([method, JSON.parse(options.body)]);
    return Response.json({ ok: true, result: method === "getMe" ? { username: "EndToStartBot" } : true });
  });
  try {
    await import("./scripts/register-commands.mjs?first");
    await import("./scripts/register-commands.mjs?second");
  } finally {
    if (token === undefined) delete process.env.BOT_TOKEN;
    else process.env.BOT_TOKEN = token;
  }
  assert.deepEqual(requests.slice(0, 5), requests.slice(5));
  assert.equal(requests[0][0], "getMe");
  assert.deepEqual(requests[4], ["deleteMyCommands", { scope: { type: "default" } }]);
  const group = ["start", "help"];
  const expected = {
    all_group_chats: group,
    all_chat_administrators: group,
    all_private_chats: ["start", "help"],
  };
  for (const [method, registration] of requests.slice(1, 4)) {
    assert.equal(method, "setMyCommands");
    assert.deepEqual(registration.commands.map(entry => entry.command), expected[registration.scope.type]);
    assert.ok(registration.commands.every(entry => /\p{Script=Arabic}/u.test(entry.description)));
  }
});

test("an existing untimed lobby can use its old join button after upgrade", async t => {
  const f = fixture(t);
  await f.storage.put("game", {
    phase: "lobby",
    hostId: host.id,
    players: [{ id: host.id, name: "آمنة (@host_account)", lives: 3 }],
    roundId: "previous-round",
    deadline: null,
    recentUpdates: [],
  });
  await f.callback("join", second, 90);
  assert.equal((await f.game()).deadline, f.now() + 120_000);
  assert.equal(f.last("editMessageText").message_id, 90);
  assert.match(f.last("editMessageText").text, /عدد المسجلين: 2/);
  assert.doesNotMatch(f.last("editMessageText").text, /@host_account/);
  const start = f.last("editMessageText").reply_markup.inline_keyboard[0][1].callback_data;
  await f.callback(start, host);
  assert.equal((await f.game()).phase, "playing");
  assert.equal(f.last("editMessageReplyMarkup").message_id, 90);
});

test("registration rejects a wrong bot and keeps token-bearing errors private", async t => {
  const token = process.env.BOT_TOKEN;
  const exitCode = process.exitCode;
  const methods = [];
  const error = t.mock.method(console, "error", () => {});
  process.env.BOT_TOKEN = env.BOT_TOKEN;
  t.mock.method(globalThis, "fetch", async url => {
    methods.push(new URL(url).pathname.split("/").at(-1));
    if (methods.length === 2) throw new Error(`Failed to request ${url}`);
    return Response.json({ ok: true, result: { username: "OtherBot" } });
  });
  try {
    await import("./scripts/register-commands.mjs?wrong-bot");
    assert.equal(process.exitCode, 1);
    await import("./scripts/register-commands.mjs?failed-network");
    assert.equal(process.exitCode, 1);
  } finally {
    if (token === undefined) delete process.env.BOT_TOKEN;
    else process.env.BOT_TOKEN = token;
    process.exitCode = exitCode;
  }
  assert.deepEqual(methods, ["getMe", "getMe"]);
  assert.equal(error.mock.callCount(), 2);
  assert.ok(error.mock.calls.every(call => !call.arguments[0].includes(env.BOT_TOKEN)));
});

test("a new group can open and join a round without approval", async t => {
  const f = fixture(t);
  const newChat = { id: -654, type: "group" };
  const membership = {
    chat: newChat, from: host, old_chat_member: { status: "left" },
    new_chat_member: { status: "member" },
  };
  assert.equal((await f.webhook({ my_chat_member: membership })).status, 200);
  assert.equal(f.calls.length, 0);

  for (const [update_id, text, expected] of [
    [100, "/help", /120 ثانية/],
    [101, "/leaderboard", /GamesScoreZZ_bot/],
    [102, "/game", /فُتح التسجيل/],
  ]) {
    const response = await f.webhook({ update_id, message: { chat: newChat, from: host, text } });
    assert.equal(response.status, 200);
    assert.equal(f.last().chat_id, newChat.id);
    assert.match(f.last().text, expected);
  }
  const object = f.bindings.get(String(newChat.id));
  const lobby = await object.ctx.storage.get("game");
  const join = f.last().reply_markup.inline_keyboard[0][0].callback_data;
  await f.webhook({ update_id: 103, callback_query: {
    id: "join", from: second, data: join, message: { chat: newChat, message_id: lobby.lobbyMessageId },
  } });
  assert.deepEqual((await object.ctx.storage.get("game")).players.map(({ id }) => id), [host.id, second.id]);
  f.at(lobby.deadline);
  await object.alarm();
  assert.equal((await object.ctx.storage.get("game")).phase, "playing");
  assert.equal(object.ctx.storage.alarmAt, f.now() + 15_000);
});

test("legacy score modification commands do not affect historical stored scores", async t => {
  const f = fixture(t);
  const archived = { 10: { user_id: 10, points: 99, wins: 9 } };
  await f.storage.put("scores", archived);
  for (const cmd of ["/addpoints 10", "/removepoints 10", "/setpoints 0", "/resetpoints", "/managepoints"]) {
    await f.msg(cmd);
  }
  assert.deepEqual(await f.storage.get("scores"), archived);
  await f.webhook({ message: { chat: { type: "private", id: host.id }, from: host, text: "/mypoints" } });
  assert.match(f.last().text, /GamesScoreZZ_bot/);
});
test("shared win INSERT uses the friend's exact five columns without RETURNING", async () => {
  const calls = [];
  class FakeClient {
    constructor(config) { calls.push(["new", config.connectionString]); }
    async connect() { calls.push(["connect"]); }
    async query(sql, values) { calls.push(["query", sql, values]); }
    async end() { calls.push(["end"]); }
  }
  const env = { HYPERDRIVE: { connectionString: "postgres://fake-do-not-connect" } };
  const result = await insertSharedWin(env, {
    user_id: 123, name: "آمنة", username: "mefxyou", points: 10,
  }, FakeClient);
  assert.equal(result, true);
  const sql = calls.find(call => call[0] === "query");
  assert.match(sql[1], /^INSERT INTO wins \(user_id, name, username, game, points\) VALUES/);
  assert.doesNotMatch(sql[1], /RETURNING|DELETE|UPDATE|SELECT/);
  assert.deepEqual(sql[2], [123, "آمنة", "mefxyou", SHARED_GAME, 10]);
  assert.equal(await insertSharedWin({}, { user_id: 123, name: "آمنة" }, FakeClient), false);
  assert.equal(calls.filter(c => c[0] === "end").length, 1);
});


