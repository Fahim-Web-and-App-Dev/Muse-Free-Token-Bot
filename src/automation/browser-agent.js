const { isIP } = require("node:net");

const MAX_BROWSER_URL_LENGTH = 500;
const MAX_BROWSER_INPUT_LENGTH = 1500;
const SENSITIVE_FIELD_PATTERN = /password|passcode|one.?time.?code|otp|verification.?code|security.?code|auth.?code|access.?token|recovery.?code/i;

function validateBrowserUrl(value) {
  const raw = String(value || "").trim();
  if (!raw || raw.length > MAX_BROWSER_URL_LENGTH) {
    throw new Error("URL must be between 1 and " + MAX_BROWSER_URL_LENGTH + " characters.");
  }
  let url;
  try { url = new URL(raw); }
  catch { throw new Error("Send a complete website URL, for example https://example.com"); }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only HTTP and HTTPS websites are supported.");
  }
  if (url.username || url.password) {
    throw new Error("URLs containing embedded usernames or passwords are not allowed.");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("Local and internal network addresses are not allowed.");
  }
  if (isIP(hostname) === 4) {
    const parts = hostname.split(".").map(Number);
    const [a,b] = parts;
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127)) {
      throw new Error("Private or link-local IP addresses are not allowed.");
    }
  } else if (isIP(hostname) === 6) {
    if (hostname === "::1" || hostname.startsWith("fc") || hostname.startsWith("fd") || hostname.startsWith("fe80:")) {
      throw new Error("Private or link-local IP addresses are not allowed.");
    }
  }
  url.hash = url.hash.slice(0, 300);
  return url.toString();
}

function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function parseBrowserRequest(input) {
  const raw = String(input || "").trim();
  if (!raw || raw.length > MAX_BROWSER_INPUT_LENGTH) {
    throw new Error("Browser command must be between 1 and " + MAX_BROWSER_INPUT_LENGTH + " characters.");
  }
  const firstSpace = raw.indexOf(" ");
  const mode = firstSpace > 0 ? raw.slice(0, firstSpace).toLowerCase() : "inspect";
  if (!["inspect", "click", "type", "scroll"].includes(mode)) {
    throw new Error("Use: /browser URL, /browser click URL | button text, /browser type URL | field label | text, or /browser scroll URL | pixels.");
  }
  if (mode === "inspect") {
    return { mode, url: validateBrowserUrl(raw) };
  }
  const parts = raw.slice(firstSpace + 1).split("|").map((part) => part.trim());
  if (parts.some((part) => !part)) throw new Error("Browser action arguments must not be empty.");
  const url = validateBrowserUrl(parts[0]);
  if (mode === "click") {
    if (parts.length !== 2 || parts[1].length > 120) throw new Error("Click usage: /browser click URL | exact button or link text");
    return { mode, url, target: parts[1] };
  }
  if (mode === "type") {
    if (parts.length !== 3 || parts[1].length > 100 || parts[2].length > 300) {
      throw new Error("Type usage: /browser type URL | field label | text (maximum 300 characters).");
    }
    if (SENSITIVE_FIELD_PATTERN.test(parts[1]) || /^\d{4,8}$/.test(parts[2])) {
      throw new Error("Password, OTP, verification codes, and authentication tokens must never be entered through Telegram.");
    }
    return { mode, url, field: parts[1], value: parts[2] };
  }
  if (parts.length !== 2 || !/^-?\d{1,4}$/.test(parts[1])) {
    throw new Error("Scroll usage: /browser scroll URL | pixels (between -2000 and 2000).");
  }
  const pixels = Number(parts[1]);
  if (!Number.isInteger(pixels) || pixels === 0 || Math.abs(pixels) > 2000) {
    throw new Error("Scroll distance must be between -2000 and 2000 pixels, excluding zero.");
  }
  return { mode, url, pixels };
}

function buildInspectCommand(input) {
  const request = parseBrowserRequest(input);
  const action = request.mode === "inspect" ? null : {
    type: request.mode,
    target: request.target,
    field: request.field,
    value: request.value,
    pixels: request.pixels
  };
  const script = "const{chromium}=require(\"playwright\");(async()=>{let b=await chromium.launch({headless:true,executablePath:\"/usr/bin/chromium\",args:[\"--no-sandbox\"]}),p=await b.newPage();try{await p.goto(process.argv[1],{waitUntil:\"domcontentloaded\",timeout:25000});let a=JSON.parse(process.argv[2]),r=\"Inspected\";if(a){if(a.type===\"scroll\"){await p.evaluate(n=>scrollBy(0,n),a.pixels);r=\"Scrolled\"}else if(a.type===\"click\"){let x=p.getByRole(\"button\",{name:a.target,exact:true}),n=await x.count();if(!n){x=p.getByRole(\"link\",{name:a.target,exact:true});n=await x.count()}if(!n){x=p.getByText(a.target,{exact:true});n=await x.count()}if(n!==1)throw Error(\"Target not unique\");await x.click({timeout:8000});r=\"Clicked\"}else{let x=p.getByLabel(a.field,{exact:true}),n=await x.count();if(!n){x=p.getByPlaceholder(a.field,{exact:true});n=await x.count()}if(n!==1)throw Error(\"Field not unique\");let m=await x.evaluate(e=>[e.type,e.name,e.autocomplete,e.placeholder,e.getAttribute(\"aria-label\"),Array.from(e.labels||[]).map(l=>l.innerText)].join(\" \"));if(/pass|otp|code|token|auth/i.test(m))throw Error(\"Sensitive field\");await x.fill(a.value,{timeout:8000});r=\"Typed\"}}console.log(JSON.stringify({title:await p.title(),url:p.url(),text:(await p.locator(\"body\").innerText().catch(()=>\"\")).slice(0,1800),action:r,session:\"temporary\"}))}finally{await b.close()}})().catch(e=>{console.error(e.message);process.exit(1)})";
  const compressedScript = require("node:zlib").gzipSync(Buffer.from(script)).toString("base64");
  const loader = 'const z=require("node:zlib"),s=process.argv[1];process.argv.splice(1,1);eval(z.gunzipSync(Buffer.from(s,"base64")).toString())';
  const command = "cd /data/home/browser-agent && node -e " + shellQuote(loader) + " " +
    shellQuote(compressedScript) + " " + shellQuote(request.url) + " " + shellQuote(JSON.stringify(action));
  if (command.length > 1500) throw new Error("This URL and action are too long for the InstaBox command limit. Shorten the URL or text and try again.");
  return command;
}

module.exports = {
  MAX_BROWSER_URL_LENGTH,
  MAX_BROWSER_INPUT_LENGTH,
  validateBrowserUrl,
  parseBrowserRequest,
  buildInspectCommand
};
