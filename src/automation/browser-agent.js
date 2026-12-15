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
  const script = [
    'const {chromium}=require("playwright");',
    '(async()=>{',
    'const browser=await chromium.launch({headless:true,executablePath:"/usr/bin/chromium",args:["--no-sandbox","--disable-dev-shm-usage"]});',
    'try{const page=await browser.newPage({viewport:{width:1280,height:800}});',
    'await page.goto(process.argv[1],{waitUntil:"domcontentloaded",timeout:25000});',
    'const action=JSON.parse(process.argv[2]);',
    'let actionResult="Page inspected";',
    'if(action){',
    'if(action.type==="click"){',
    'const candidates=[page.getByRole("button",{name:action.target,exact:true}),page.getByRole("link",{name:action.target,exact:true}),page.getByText(action.target,{exact:true})];',
    'let chosen=null;for(const locator of candidates){const count=await locator.count();if(count===1){chosen=locator;break;}if(count>1)throw new Error("The click target is ambiguous; use more specific exact text.");}',
    'if(!chosen)throw new Error("No unique button, link, or exact text target was found.");await chosen.click({timeout:8000});actionResult="Clicked: "+action.target;',
    '}else if(action.type==="type"){',
    'let locator=page.getByLabel(action.field,{exact:true});let count=await locator.count();if(count===0){locator=page.getByPlaceholder(action.field,{exact:true});count=await locator.count();}',
    'if(count!==1)throw new Error("Could not find exactly one field by that label or placeholder.");',
    'const meta=await locator.evaluate(el=>({type:el.getAttribute("type")||"",name:el.getAttribute("name")||"",id:el.id||"",autocomplete:el.getAttribute("autocomplete")||"",placeholder:el.getAttribute("placeholder")||"",aria:el.getAttribute("aria-label")||"",labels:Array.from(el.labels||[]).map(x=>x.innerText).join(" ")}));',
    'const sensitive=/password|passcode|one.?time.?code|otp|verification.?code|security.?code|auth.?code|access.?token|recovery.?code/i;',
    'if(meta.type.toLowerCase()==="password"||sensitive.test([meta.name,meta.id,meta.autocomplete,meta.placeholder,meta.aria,meta.labels].join(" ")))throw new Error("This looks like a password, OTP, or authentication field. Enter it yourself in a private browser session.");',
    'await locator.fill(action.value,{timeout:8000});actionResult="Text entered into field: "+action.field;',
    '}else if(action.type==="scroll"){',
    'await page.evaluate(pixels=>window.scrollBy(0,pixels),action.pixels);actionResult="Scrolled "+action.pixels+" pixels";',
    '}',
    '}',
    'const bodyText=await page.locator("body").innerText({timeout:5000}).catch(()=> "");const text="Action: "+actionResult+"\n\n"+bodyText;',
    'console.log(JSON.stringify({title:await page.title(),url:page.url(),text:text.slice(0,2200),action:actionResult,session:"temporary"}));',
    '}finally{await browser.close();}})().catch(error=>{console.error(error.message);process.exit(1)});'
  ].join("");
  return "cd /data/home/browser-agent && node -e " + shellQuote(script) + " " +
    shellQuote(request.url) + " " + shellQuote(JSON.stringify(action));
}

module.exports = {
  MAX_BROWSER_URL_LENGTH,
  MAX_BROWSER_INPUT_LENGTH,
  validateBrowserUrl,
  parseBrowserRequest,
  buildInspectCommand
};
