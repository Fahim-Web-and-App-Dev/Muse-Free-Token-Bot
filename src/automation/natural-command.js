const MAX_NATURAL_INPUT = 300;

function parseNaturalCommand(input) {
  const text = String(input || "").trim().toLowerCase();
  if (!text || text.length > MAX_NATURAL_INPUT) throw new Error("কাজটি ১–৩০০ অক্ষরের মধ্যে লিখুন।");

  const rules = [
    [/^(?:pwd|বর্তমান (?:ফোল্ডার|ডিরেক্টরি)(?: দেখাও)?|আমি কোথায় আছি)$/, "pwd", "বর্তমান ফোল্ডার দেখানো"],
    [/^(?:ls|ফাইল(?:গুলো)? দেখাও|ফোল্ডারের ফাইল দেখাও|ফাইল লিস্ট)$/, "ls -la /data/ai-agent", "AI workspace-এর ফাইল তালিকা"],
    [/^(?:disk|ডিস্ক(?: স্পেস)?(?: দেখাও)?|স্টোরেজ দেখাও)$/, "df -h", "ডিস্ক/স্টোরেজ ব্যবহার দেখা"],
    [/^(?:memory|ram(?: দেখাও)?|মেমোরি দেখাও)$/, "free -h", "RAM ব্যবহার দেখা"],
    [/^(?:cpu|প্রসেস(?:গুলো)? দেখাও|চলমান প্রসেস)$/, "ps aux --sort=-%cpu | head -n 15", "চলমান প্রসেস দেখা"],
    [/^(?:system status|সিস্টেম স্ট্যাটাস|সিস্টেমের অবস্থা)$/, "uptime && df -h /data && free -h", "সিস্টেমের অবস্থা দেখা"],
    [/^(?:git status|গিট স্ট্যাটাস)$/, "cd /data/ai-agent && git status --short --branch", "AI workspace-এর Git অবস্থা দেখা"],
    [/^(?:test|টেস্ট চালাও|পরীক্ষা চালাও)$/, "cd /data/ai-agent && npm test", "AI workspace-এর test চালানো"],
    [/^(?:check|কোড চেক করো|সিনট্যাক্স চেক)$/, "cd /data/ai-agent && npm run check", "AI workspace-এর check চালানো"]
  ];
  for (const [pattern, command, description] of rules) {
    if (pattern.test(text)) return { command, description };
  }
  throw new Error("এই কাজটি এখন নিরাপদ preset হিসেবে নেই। /run দিয়ে pwd, ফাইল দেখাও, disk, memory, প্রসেস দেখাও, system status, git status, test বা check ব্যবহার করুন।");
}

module.exports = { parseNaturalCommand, MAX_NATURAL_INPUT };
