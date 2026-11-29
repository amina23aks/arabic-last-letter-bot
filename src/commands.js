export const groupCommands = [
  { command: "start", description: "بدء جولة جديدة" },
  { command: "cancelgame", description: "إلغاء الجولة (لصاحب الجولة أو المشرف)" },
  { command: "help", description: "طريقة اللعب" },
];
export const privateCommands = [
  { command: "start", description: "الترحيب" },
  { command: "help", description: "طريقة اللعب" },
];

export const help = [
  "📜 طريقة اللعب",
  "",
  "1️⃣ اكتب /start في المجموعة لفتح التسجيل لمدة دقيقتين.",
  "2️⃣ اضغط «انضمام للجولة». يمكن مشاركة 50 لاعبًا كحد أقصى.",
  "3️⃣ يبدأ اللعب بعد تسجيل لاعبين على الأقل، بالزر أو تلقائيًا عند انتهاء التسجيل.",
  "4️⃣ في دورك، ردّ على رسالة البوت بكلمة عربية تبدأ بآخر حرف من الكلمة السابقة.",
  "5️⃣ لديك 15 ثانية و3 فرص 💚💚💚. انتهاء الوقت يخسرك فرصة 🕊️.",
  "6️⃣ ممنوع تكرار الكلمات. آخر لاعب يبقى هو الفائز 🏆.",
  "",
  "الأوامر:",
  "/start — بدء التسجيل",
  "/cancelgame — إلغاء الجولة (صاحبها أو المشرف فقط)",
  "/help — شرح اللعبة",
].join("\n");

export const welcome = "مرحبًا في لعبة آخر حرف! 🌿\n\n" + help;

export function parseCommand(text) {
  const match = /^\/(\w+)(?:@(\w+))?(?:\s|$)/.exec(text);
  return match && {
    name: match[1].toLowerCase(),
    addressedHere: !match[2] || match[2].toLowerCase() === "endtostartbot",
  };
}
