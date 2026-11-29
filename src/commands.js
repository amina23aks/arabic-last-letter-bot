const helpCommand = { command: "help", description: "شرح لعبة آخر حرف" };
export const groupCommands = [
  { command: "start", description: "بدء جولة جديدة" },
  helpCommand,
];
export const privateCommands = [
  { command: "start", description: "الترحيب" },
  helpCommand,
];
export const welcome = "أهلًا بك في لعبة آخر حرف! اكتب /start في المجموعة لفتح جولة. 🏆 النقاط في @GamesScoreZZ_bot باستعمال /checkpoints.";
export const help = [
  "اكتب /start في المجموعة لفتح التسجيل لمدة 120 ثانية، ثم اضغط «انضمام للجولة». يبدأ صاحب الجولة أو مشرف المجموعة بعد تسجيل لاعبين على الأقل، أو تبدأ تلقائيًا.",
  "لكل دور 15 ثانية، ولكل لاعب 3 فرص. يبدأ الأول بأي كلمة عربية، ثم يجب بدء الكلمة الجديدة بآخر حرف من السابقة.",
  "الفائز يحصل على 10 نقاط في بوت النقاط المشترك @GamesScoreZZ_bot بعد نجاح ربط قاعدة البيانات. استعملي /checkpoints لعرض الترتيب هناك.",
  "/start — بدء الجولة.\n/help — شرح القواعد."
].join("\n\n");
export function parseCommand(text) {
  const match = /^\/(\w+)(?:@(\w+))?(?:\s|$)/.exec(text);
  return match && {
    name: match[1].toLowerCase(),
    addressedHere: !match[2] || match[2].toLowerCase() === "endtostartbot",
  };
}
