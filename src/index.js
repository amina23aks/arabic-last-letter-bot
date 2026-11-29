import { insertSharedWin } from "./shared-win.js";
import { help, parseCommand, welcome } from "./commands.js";
import { telegram, telegramErrorDetails } from "./telegram.js";

const REGISTRATION_MS = 120_000;
const TURN_MS = 15_000;
const MAX_LIVES = 3;
const MAX_PLAYERS = 30;
const MAX_WORD_LENGTH = 24;
const WIN_POINTS = 10;
const OUTBOX_RETRY_MS = 5 * 60_000;
const SCORE_HELP = "🏆 نقاط الفوز موجودة في بوت @GamesScoreZZ_bot. استعملي /checkpoints هناك أو في المجموعة التي يوجد فيها بوت النقاط.";
const escapeHtml = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const newGame = () => ({
  phase: "idle", // idle | lobby | playing
  hostId: null,
  players: [],
  turnIndex: 0,
  requiredLetter: null,
  used: [],
  deadline: null,
  recentUpdates: [],
  roundId: null,
  pendingReward: null,
});

function display(user) {
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ")
    .replace(/[\r\n\t]/g, " ").trim();
  return name || `لاعب ${user.id}`;
}

function cleanStoredName(name) {
  return name.replace(/\s*\(@[a-z0-9_]+\)$/i, "");
}

function canonical(text) {
  return text
    .normalize("NFC")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/ء/g, "ا");
}

function isWord(text) {
  const word = canonical(text.trim());
  return word.length >= 2 && word.length <= MAX_WORD_LENGTH &&
    /^[\u0627-\u064A]+$/u.test(word) ? word : null;
}

function aliveIndices(game) {
  return game.players.map((p, i) => p.lives > 0 ? i : -1).filter(i => i >= 0);
}

export function lifeIcons(lives) {
  return "💚".repeat(lives) + "🕊️".repeat(MAX_LIVES - lives);
}

function scoreboard(game) {
  return game.players.map((player, index) =>
    `${index + 1}. ${escapeHtml(player.name)} — ${lifeIcons(player.lives)}`
  ).join("\n");
}

function lobbyMessage(game) {
  const names = game.players.map((player, index) => `${index + 1}. ${player.name}`).join("\n");
  return `فُتح التسجيل للعبة آخر حرف لمدة 120 ثانية.\n\nعدد المسجلين: ${game.players.length}\n\n${names}\n\nيمكن لصاحب الجولة أو مشرف المجموعة البدء بعد تسجيل لاعبين على الأقل.`;
}

function lobbyKeyboard(game) {
  return { inline_keyboard: [[
    { text: "انضمام للجولة", callback_data: `join:${game.roundId}` },
    { text: "بدء الجولة", callback_data: `start:${game.roundId}` },
  ]] };
}

function shuffled(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function nextIndex(game, oldIndex) {
  for (let offset = 1; offset <= game.players.length; offset++) {
    const i = (oldIndex + offset) % game.players.length;
    if (game.players[i].lives > 0) return i;
  }
  return -1;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Arabic last-letter game bot is running ✅");
    }
    if (request.method !== "POST" || url.pathname !== "/webhook" ||
      !env.WEBHOOK_SECRET || !env.BOT_TOKEN ||
      request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("Not found", { status: 404 });
    }

    try {
      const update = await request.json();
      const msg = update.message;
      const callback = update.callback_query;
      const chat = msg?.chat || callback?.message?.chat;
      if (chat?.type === "private" && msg?.text && !msg.from?.is_bot) {
        const command = parseCommand(msg.text.trim());
        if (!command?.addressedHere) return new Response("OK");
        const message = command.name === "start" ? welcome :
          ["help", "rules"].includes(command.name) ? help :
          ["mypoints", "points", "leaderboard", "top", "managepoints"].includes(command.name) ? SCORE_HELP : null;
        if (message) await telegram(env.BOT_TOKEN, "sendMessage", { chat_id: chat.id, text: message });
        return new Response("OK");
      } else if (!chat || !["group", "supergroup"].includes(chat.type)) {
        return new Response("OK");
      }
      const id = env.GAMES.idFromName(String(chat.id));
      const object = env.GAMES.get(id);
      return await object.fetch(new Request("https://game.internal/update", {
        method: "POST", body: JSON.stringify(update),
      }));
    } catch (error) {
      console.error("Webhook processing failed", telegramErrorDetails(error));
      return new Response("Temporary error", { status: 500 });
    }
  },
};

export class WordGame {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.pending = Promise.resolve();
  }

  // Serialize game updates and alarms, including across Telegram API calls.
  runExclusive(action) {
    const result = this.pending.then(action);
    this.pending = result.catch(() => {});
    return result;
  }

  callTelegram(method, payload) {
    return telegram(this.env.BOT_TOKEN, method, payload);
  }

  async tryTelegram(method, payload) {
    try {
      return await this.callTelegram(method, payload);
    } catch (error) {
      console.error(`Telegram ${method} failed`, telegramErrorDetails(error));
    }
  }

  async canManage(game, userId) {
    if (game.hostId === userId) return true;
    const member = await this.tryTelegram("getChatMember", { chat_id: game.chatId, user_id: userId });
    return member?.status === "administrator" || member?.status === "creator";
  }

  // Game state stays in the original group Durable Object. Historical score
  // records are preserved but no longer updated, displayed, or administered.
  async save(game) {
    const award = game.pendingReward;
    await this.ctx.storage.transaction(async txn => {
      if (award) {
        const key = `sharedWin:${award.event_id}`;
        if (!await txn.get(key)) await txn.put(key, { status: "pending", award });
      }
      await txn.put("game", { ...game, pendingReward: null });
    });
    game.pendingReward = null;
    await this.scheduleAlarm(game);
  }

  async scheduleAlarm(game) {
    const records = await this.ctx.storage.list({ prefix: "sharedWin:" });
    const pending = [...records.values()].some(item => item.status === "pending");
    const candidates = [
      ...(game.phase !== "idle" && game.deadline != null ? [game.deadline] : []),
      ...(pending ? [Date.now() + OUTBOX_RETRY_MS] : []),
    ];
    if (candidates.length) await this.ctx.storage.setAlarm(Math.min(...candidates));
    else await this.ctx.storage.deleteAlarm();
  }

  // Do not automatically repeat an uncertain INSERT after a network error:
  // the database may already have committed it and lacks an event-id column.
  async deliverWins() {
    if (!this.env.HYPERDRIVE?.connectionString) return;
    const records = await this.ctx.storage.list({ prefix: "sharedWin:" });
    for (const [key, item] of records) {
      if (item.status !== "pending") continue;
      await this.ctx.storage.put(key, { ...item, status: "attempting" });
      try {
        await insertSharedWin(this.env, item.award);
        await this.ctx.storage.put(key, { ...item, status: "delivered", deliveredAt: Date.now() });
      } catch {
        await this.ctx.storage.put(key, { ...item, status: "needs_review", failedAt: Date.now() });
        console.error("Shared win needs manual reconciliation", { eventId: item.award.event_id });
      }
    }
  }

  async notify(chatId, texts) {
    for (const text of texts) {
      await this.tryTelegram("sendMessage", { chat_id: chatId, text, parse_mode: "HTML" });
    }
  }

  async closeLobby(chatId, messageId) {
    if (messageId == null) return;
    await this.tryTelegram("editMessageReplyMarkup", {
      chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] },
    });
  }

  turnMessage(game) {
    const player = game.players[game.turnIndex];
    const instruction = game.requiredLetter
      ? `اكتب كلمة تبدأ بحرف: <b>${escapeHtml(game.requiredLetter)}</b>`
      : "يمكنك اختيار أي كلمة عربية صالحة.";
    return `دور ${escapeHtml(player.name)}!\n\n${instruction}\n\n⏳ الوقت المتبقي: 15 ثانية\n\nالفرص: ${lifeIcons(player.lives)} (${player.lives}/${MAX_LIVES})`;
  }

  startRound(game, texts, now) {
    game.players = shuffled(game.players);
    game.phase = "playing";
    game.turnIndex = 0;
    game.requiredLetter = null;
    game.used = [];
    game.deadline = now + TURN_MS;
    texts.push(`بدأت الجولة! التسجيل مغلق.\n\nترتيب اللعب:\n\n${scoreboard(game)}\n\nلكل لاعب 3 فرص.`);
    texts.push(this.turnMessage(game));
  }

  async loadGame() {
    const game = (await this.ctx.storage.get("game")) || newGame();
    game.recentUpdates ??= [];
    for (const player of game.players) player.name = cleanStoredName(player.name);
    return game;
  }

  // This function changes the state; callers persist it before sending messages.
  finishOrAdvance(game, priorIndex, texts, now) {
    const alive = aliveIndices(game);
    if (alive.length <= 1) {
      const winnerPlayer = alive.length === 1 ? game.players[alive[0]] : null;
      const winner = winnerPlayer?.name ?? "لا أحد";
      if (winnerPlayer) {
        if (!game.roundId) game.roundId = crypto.randomUUID();
        game.pendingReward = {
          event_id: `${game.chatId}:${game.roundId}`,
          source: "EndToStartBot",
          chat_id: game.chatId,
          round_id: game.roundId,
          user_id: winnerPlayer.id,
          name: winnerPlayer.name,
          username: winnerPlayer.username || null,
          points: WIN_POINTS,
          created_at: new Date(now).toISOString(),
        };
      }
      const reward = winnerPlayer ? `\n\n🎁 +${WIN_POINTS} نقاط للفائز (ستُرسل إلى بوت النقاط عند اتصال قاعدة البيانات)` : "";
      texts.push(`🏁 انتهت الجولة!\n\n🏆 الفائز: ${escapeHtml(winner)}${reward}\n\n📊 النتائج:\n${scoreboard(game)}\n\nاكتب /start لفتح جولة جديدة.`);
      game.phase = "idle";
      game.hostId = null;
      game.deadline = null;
      return;
    }
    game.turnIndex = nextIndex(game, priorIndex);
    game.deadline = now + TURN_MS;
    texts.push(this.turnMessage(game));
  }

  expireTurn(game, texts, now) {
    const old = game.turnIndex;
    const p = game.players[old];
    p.lives -= 1;
    texts.push(`انتهى وقت ${escapeHtml(p.name)}. الفرص: ${lifeIcons(p.lives)} (${p.lives}/${MAX_LIVES})${p.lives === 0 ? " — خرج من الجولة." : ""}`);
    this.finishOrAdvance(game, old, texts, now);
  }

  expireLobby(game, texts, now) {
    const messageId = game.lobbyMessageId;
    game.lobbyMessageId = null;
    if (game.players.length >= 2) {
      this.startRound(game, texts, now);
    } else {
      game.phase = "idle";
      game.hostId = null;
      game.deadline = null;
      game.players = [];
      texts.push("انتهى التسجيل وأُلغيت الجولة لعدم تسجيل لاعبين على الأقل.");
    }
    return messageId;
  }

  alarm() {
    return this.runExclusive(async () => {
      const game = await this.loadGame();
      const now = Date.now();
      if (game.phase !== "idle" && game.deadline != null && now >= game.deadline) {
        const texts = [];
        let closedMessage;
        if (game.phase === "lobby") closedMessage = this.expireLobby(game, texts, now);
        else this.expireTurn(game, texts, now);
        await this.save(game);
        await this.closeLobby(game.chatId, closedMessage);
        await this.notify(game.chatId, texts);
      }
      await this.deliverWins();
      await this.scheduleAlarm(game);
    });
  }

  async fetch(request) {
    const { pathname: path } = new URL(request.url);
    if (path !== "/update" || request.method !== "POST") return new Response("Not found", { status: 404 });
    try {
      const update = await request.json();
      return await this.runExclusive(() => this.handleUpdate(update));
    } catch (error) {
      console.error("Game update failed", telegramErrorDetails(error));
      return new Response("Temporary error", { status: 500 });
    }
  }

  async handleUpdate(update) {
    const msg = update.message;
    const callback = update.callback_query;
    const chat = msg?.chat || callback?.message?.chat;
    const from = msg?.from || callback?.from;
    if (!["group", "supergroup"].includes(chat?.type) || !Number.isSafeInteger(from?.id) || from.id <= 0 || from.is_bot) return new Response("OK");

    const raw = (msg?.text || "").trim();
    const parsed = parseCommand(raw);
    if (parsed && !parsed.addressedHere) return new Response("OK");
    const command = parsed?.name;
    let game = await this.loadGame();
    game.chatId = chat.id;
    if (game.recentUpdates.includes(update.update_id)) {
      if (callback) await this.tryTelegram("answerCallbackQuery", { callback_query_id: callback.id });
      return new Response("OK");
    }
    if (typeof update.update_id === "number") {
      game.recentUpdates.push(update.update_id);
      if (game.recentUpdates.length > 100) game.recentUpdates.shift();
    }

    const texts = [];
    let callbackText = "التسجيل مغلق حاليًا.";
    let closedMessage;
    let createdLobby = false;
    let joinedLobby = false;
    let editedLobby = false;
    let expired = false;

    // Old keyboards used an unscoped "join" callback. Only accept it for existing lobbies.
    const legacyLobby = game.phase === "lobby" && (game.deadline == null || game.legacyLobby);
    const matchesRound = game.phase === "lobby" && callback && (
      callback.data === `join:${game.roundId}` || callback.data === `start:${game.roundId}` ||
      (legacyLobby && callback.data === "join" &&
        (game.lobbyMessageId == null || game.lobbyMessageId === callback.message.message_id))
    );
    if (matchesRound && game.lobbyMessageId == null) {
      game.lobbyMessageId = callback.message.message_id;
    }
    const earlyStart = matchesRound && callback.data.startsWith("start:");
    const cancel = command === "cancelgame";
    const authorized = ((earlyStart && game.phase === "lobby") || (cancel && game.phase !== "idle"))
      && await this.canManage(game, from.id);
    const now = Date.now();

    if (game.phase === "lobby" && game.deadline == null) {
      game.roundId ??= crypto.randomUUID();
      game.legacyLobby = true;
      game.deadline = now + REGISTRATION_MS;
    }
    const player = game.players.find((entry) => entry.id === from.id);
    if (player && game.phase !== "idle") { player.name = display(from); player.username = from.username || null; }

    if (game.phase === "lobby" && now >= game.deadline) {
      closedMessage = this.expireLobby(game, texts, now);
      expired = true;
    } else if (game.phase === "playing" && now >= game.deadline) {
      this.expireTurn(game, texts, now);
      expired = true;
    }

    if (command === "startgame") {
      texts.push("اضغط «بدء الجولة» في رسالة التسجيل للبدء مبكرًا.");
    } else if (earlyStart) {
      let error;
      if (game.phase !== "lobby") error = "التسجيل مغلق. اكتب /start لفتح جولة جديدة.";
      else if (!authorized) error = "يمكن لصاحب الجولة أو مشرف المجموعة فقط بدء الجولة.";
      else if (game.players.length < 2) error = "نحتاج لاعبين اثنين على الأقل.";
      else {
        closedMessage = game.lobbyMessageId;
        game.lobbyMessageId = null;
        this.startRound(game, texts, now);
      }
      callbackText = error || "بدأت الجولة.";
    } else if (callback) {
      if (matchesRound && !expired) {
        if (player) {
          callbackText = "أنت مسجل من قبل.";
          editedLobby = legacyLobby;
        } else if (game.players.length >= MAX_PLAYERS) {
          callbackText = "وصلنا للحد الأقصى (30 لاعبًا).";
        } else {
          joinedLobby = true;
          game.players.push({ id: from.id, name: display(from), username: from.username || null, lives: MAX_LIVES });
          callbackText = "تم تسجيلك.";
          editedLobby = true;
        }
      }
    } else if (command === "help" || command === "rules") {
      texts.push(help);
    } else if (command === "start" || command === "game") {
      if (game.phase !== "idle") texts.push("هناك تسجيل مفتوح أو جولة جارية بالفعل.");
      else {
        game = {
          ...newGame(),
          recentUpdates: game.recentUpdates,
          chatId: chat.id,
          phase: "lobby",
          roundId: crypto.randomUUID(),
          hostId: from.id,
          players: [{ id: from.id, name: display(from), username: from.username || null, lives: MAX_LIVES }],
        };
        createdLobby = true;
      }
    } else if (command === "players") {
      texts.push(game.players.length
        ? `المشاركون (${game.players.length}):\n${scoreboard(game)}`
        : "لا يوجد لاعبون مسجلون. اكتب /start.");
    } else if (["points", "mypoints", "leaderboard", "top", "playerpointendtostartgame", "managepoints"].includes(command)) {
      texts.push(SCORE_HELP);
    } else if (command === "status") {
      const left = Math.max(0, Math.ceil((game.deadline - now) / 1000));
      if (game.phase === "playing") {
        texts.push(`الجولة مستمرة.\nالدور: ${escapeHtml(game.players[game.turnIndex].name)}\nالحرف: ${game.requiredLetter ? `<b>${escapeHtml(game.requiredLetter)}</b>` : "حر"}\nالمتبقي: ${left} ثانية\n\n${scoreboard(game)}`);
      } else if (game.phase === "lobby") {
        texts.push(`التسجيل مفتوح. عدد المسجلين: ${game.players.length}. الوقت المتبقي: ${left} ثانية.`);
      } else texts.push("لا توجد جولة حاليًا. اكتب /start.");
    } else if (cancel) {
      if (game.phase === "idle") texts.push("لا توجد جولة لإلغائها.");
      else if (!authorized) texts.push("يمكن لصاحب الجولة أو مشرف المجموعة فقط الإلغاء.");
      else {
        if (game.phase === "lobby") closedMessage = game.lobbyMessageId;
        game = { ...newGame(), recentUpdates: game.recentUpdates, chatId: chat.id };
        texts.push("تم إلغاء الجولة. اكتب /start لفتح جولة جديدة.");
      }
    } else if (!raw.startsWith("/") && msg?.text && !expired && game.phase === "playing") {
      const currentPlayer = game.players[game.turnIndex];
      const turnStartedAt = Math.floor((game.deadline - TURN_MS) / 1000);
      if (currentPlayer.id === from.id && (msg.date == null || msg.date >= turnStartedAt)) {
        const word = isWord(raw);
        if (!word) texts.push("اكتب كلمة عربية واحدة من حرفين إلى 24 حرفًا، بدون أرقام أو مسافات.");
        else if (game.requiredLetter && word[0] !== game.requiredLetter) {
          texts.push(`لازم تبدأ الكلمة بحرف «<b>${escapeHtml(game.requiredLetter)}</b>». جرّب مرة أخرى قبل انتهاء الوقت.`);
        } else if (game.used.includes(word)) {
          texts.push("هذه الكلمة استُعملت من قبل. اختر كلمة أخرى.");
        } else {
          game.used.push(word);
          game.requiredLetter = word[word.length - 1];
          this.finishOrAdvance(game, game.turnIndex, texts, now);
        }
      }
    }

    if (createdLobby) {
      // Publish the keyboard before committing a lobby that players need it to join.
      const message = await this.callTelegram("sendMessage", {
        chat_id: chat.id, text: lobbyMessage(game), reply_markup: lobbyKeyboard(game),
      });
      game.lobbyMessageId = message.message_id;
      game.deadline = Date.now() + REGISTRATION_MS;
    }
    await this.save(game);
    await this.deliverWins();
    await this.scheduleAlarm(game);

    if (callback) {
      await this.tryTelegram("answerCallbackQuery", {
        callback_query_id: callback.id, text: callbackText, show_alert: false,
      });
    }
    await this.closeLobby(chat.id, closedMessage);
    await this.notify(chat.id, texts);
    if (editedLobby && game.lobbyMessageId != null) {
      await this.tryTelegram("editMessageText", {
        chat_id: chat.id, message_id: game.lobbyMessageId,
        text: lobbyMessage(game), reply_markup: lobbyKeyboard(game),
      });
    }
    return new Response("OK");
  }
}
