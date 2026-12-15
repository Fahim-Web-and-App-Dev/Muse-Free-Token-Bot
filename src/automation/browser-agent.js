const { isIP } = require("node:net");

const MAX_BROWSER_URL_LENGTH = 500;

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

function buildInspectCommand(url) {
  const safeUrl = validateBrowserUrl(url);
  const script = [
    'const {chromium}=require("playwright");',
    '(async()=>{',
    'const browser=await chromium.launch({headless:true,executablePath:"/usr/bin/chromium",args:["--no-sandbox","--disable-dev-shm-usage"]});',
    'try{const page=await browser.newPage({viewport:{width:1280,height:800}});',
    'await page.goto(process.argv[1],{waitUntil:"domcontentloaded",timeout:25000});',
    'const text=await page.locator("body").innerText({timeout:5000}).catch(()=> "");',
    'console.log(JSON.stringify({title:await page.title(),url:page.url(),text:text.slice(0,2500)}));',
    '}finally{await browser.close();}})().catch(error=>{console.error(error.message);process.exit(1)});'
  ].join("");
  return "cd /data/home/browser-agent && node -e " + shellQuote(script) + " " + shellQuote(safeUrl);
}

module.exports = { MAX_BROWSER_URL_LENGTH, validateBrowserUrl, buildInspectCommand };
