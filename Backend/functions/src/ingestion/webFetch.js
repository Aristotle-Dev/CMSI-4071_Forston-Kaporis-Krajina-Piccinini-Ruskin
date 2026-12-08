const dns = require("node:dns/promises");
const http = require("node:http");
const https = require("node:https");
const {isIP} = require("node:net");
const ipaddr = require("ipaddr.js");

const DEFAULTS = Object.freeze({
  timeoutMs: 10000, maxBytes: 2 * 1024 * 1024, maxPdfBytes: 10 * 1024 * 1024, maxRedirects: 3,
});
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/131.0.0.0 Safari/537.36";
// Shown after a refusal the user can work around from their own browser.
const SAVE_AS_PDF = "Open it in your browser, save it as a PDF (Print → Save as PDF), and upload that instead.";
const SIGN_IN_HINT = `The page requires a sign-in, which Gather can't do. ${SAVE_AS_PDF}`;
// Bot-protection services, recognized by headers they add to their refusals.
const BOT_PROTECTION = [
  ["Cloudflare", (h) => h["cf-mitigated"] === "challenge" || /cloudflare/i.test(h.server || "")],
  ["Akamai", (h) => /akamai/i.test(h.server || "")],
  ["Imperva", (h) => "x-iinfo" in h || /imperva|incapsula/i.test(h["x-cdn"] || "")],
  ["Sucuri", (h) => "x-sucuri-id" in h || /sucuri/i.test(h.server || "")],
  ["AWS WAF", (h) => "x-amzn-waf-action" in h],
  ["DataDome", (h) => "x-datadome" in h],
];
// Redirect targets that are sign-in pages (SSO, LMS and CMS logins).
const LOGIN_HOST = /^(login|signin|sso|idp|auth|shibboleth|adfs)\.|^accounts\.google\.com$/i;
const LOGIN_PATH =
  /(^|\/)(login|log-in|logon|signin|sign-in|sso|saml2?|adfs|idp|oauth2?|shibboleth\.sso|wp-login\.php)(\/|\.|$)/i;
const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const PDF_TYPES = new Set(["application/pdf", "application/x-pdf"]);
// Some servers send PDFs as generic binary; accepted only for a .pdf path.
const BINARY_TYPES = new Set(["application/octet-stream", "binary/octet-stream"]);

/**
 * Explains a non-2xx status for the user. For 401/403 the response headers
 * tell a sign-in wall apart from a bot-protection service.
 *
 * @param {number} status
 * @param {Object} headers Response headers (lowercase names).
 * @return {string|null}
 */
function blockedHint(status, headers = {}) {
  if (status === 429) return "The site is rate-limiting requests; try again in a few minutes.";
  if (status !== 401 && status !== 403) return null;
  if (status === 401 || headers["www-authenticate"]) return SIGN_IN_HINT;
  const service = BOT_PROTECTION.find(([, matches]) => matches(headers))?.[0];
  if (service) {
    return `The site's bot protection (${service}) blocks automated readers like Gather. ${SAVE_AS_PDF}`;
  }
  return `The site refused the request; it may need a sign-in or block automated readers. ${SAVE_AS_PDF}`;
}

/**
 * Whether a redirect target is a sign-in page.
 *
 * @param {URL} url
 * @return {boolean}
 */
function isLoginRedirect(url) {
  return LOGIN_HOST.test(url.hostname) || LOGIN_PATH.test(url.pathname);
}

/**
 * "html", "pdf", or null for what a response's Content-Type allows.
 *
 * @param {string} contentType
 * @param {URL} url
 * @return {"html"|"pdf"|null}
 */
function kindOf(contentType, url) {
  const type = contentType.split(";")[0].trim().toLowerCase();
  if (HTML_TYPES.has(type)) return "html";
  if (PDF_TYPES.has(type)) return "pdf";
  if (BINARY_TYPES.has(type) && /\.pdf$/i.test(url.pathname)) return "pdf";
  return null;
}

function validateUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("A valid absolute HTTP or HTTPS URL is required.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Only HTTP/HTTPS URLs without credentials are allowed.");
  }
  if (url.port) throw new Error("Only the standard HTTP/HTTPS ports are allowed.");
  url.hash = "";
  return url;
}

function isPublicAddress(address) {
  if (!isIP(address)) return false;
  const parsed = ipaddr.parse(address);
  // Reject mapped and transition IPv6 ranges too, rather than unwrapping them.
  return parsed.range() === "unicast";
}

async function resolvePublicAddress(url, lookup) {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname) ?
    [{address: hostname, family: isIP(hostname)}] :
    await lookup(hostname, {all: true, verbatim: true});
  if (!addresses.length || addresses.some(({address}) => !isPublicAddress(address))) {
    throw new Error("The URL must resolve only to public internet addresses.");
  }
  return addresses[0];
}

// The HTTP request keeps the original hostname for Host and TLS verification,
// but its lookup callback can return only the address already checked above.
function requestPage(url, address, signal, maxBytes, maxPdfBytes = DEFAULTS.maxPdfBytes) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request(url, {
      method: "GET",
      agent: false,
      signal,
      // Many sites (and CDNs/WAFs in front of them) answer 403 to anything
      // that doesn't look like a browser, so send browser-like headers. The
      // fetch is still one user-requested page, like opening it in a tab.
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml;q=0.9,application/pdf;q=0.8,*/*;q=0.5",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "identity",
      },
      lookup: (hostname, options, callback) => {
        if (options.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      },
    }, (res) => {
      res.on("error", reject);
      if (REDIRECTS.has(res.statusCode)) {
        resolve({status: res.statusCode, headers: res.headers, body: Buffer.alloc(0)});
        res.destroy();
        return;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const hint = blockedHint(res.statusCode, res.headers);
        reject(new Error(`Website returned HTTP ${res.statusCode}.${hint ? ` ${hint}` : ""}`));
        res.destroy();
        return;
      }
      const kind = kindOf(res.headers["content-type"] || "", url);
      if (!kind) {
        reject(new Error("The URL did not return an HTML page or a PDF."));
        res.destroy();
        return;
      }
      const limit = kind === "pdf" ? maxPdfBytes : maxBytes;
      const tooLarge = kind === "pdf" ?
        `The PDF is larger than the ${Math.floor(maxPdfBytes / (1024 * 1024))} MB limit.` :
        "Website exceeds the maximum HTML size.";
      // No transparent decompression: this also prevents compressed-body bombs.
      if (res.headers["content-encoding"] && res.headers["content-encoding"] !== "identity") {
        reject(new Error("Compressed responses are not supported; the server must honor identity encoding."));
        res.destroy();
        return;
      }
      if (Number(res.headers["content-length"]) > limit) {
        reject(new Error(tooLarge));
        res.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > limit) {
          reject(new Error(tooLarge));
          res.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        // A PDF's header must appear in its first 1024 bytes.
        if (kind === "pdf" && !body.subarray(0, 1024).includes("%PDF-")) {
          reject(new Error("The URL did not return a valid PDF."));
          return;
        }
        resolve({status: res.statusCode, headers: res.headers, body, kind});
      });
      res.on("aborted", () => reject(new Error("Website response was interrupted.")));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Fetch one public HTML page or PDF. Resolves to {requestedUrl, sourceUrl,
 * contentType, kind: "html"|"pdf", body: Buffer}. Dependencies are injectable only for offline tests;
 * never populate these options from an HTTP request body.
 */
async function fetchWebsite(value, options = {}) {
  const {timeoutMs, maxBytes, maxPdfBytes, maxRedirects} = {...DEFAULTS, ...options};
  for (const [name, number] of Object.entries({timeoutMs, maxBytes, maxPdfBytes, maxRedirects})) {
    if (!Number.isSafeInteger(number) || number < (name === "maxRedirects" ? 0 : 1)) {
      throw new Error(`Invalid ${name} limit.`);
    }
  }
  const lookup = options.lookup || dns.lookup;
  const request = options.request || requestPage;
  const original = validateUrl(value);
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Website request timed out."));
    }, timeoutMs);
  });
  const work = async () => {
    let url = original;
    const visited = new Set();
    for (let redirects = 0; ; redirects++) {
      if (controller.signal.aborted) throw new Error("Website request timed out.");
      if (visited.has(url.href)) throw new Error("Website redirect loop detected.");
      visited.add(url.href);
      const address = await resolvePublicAddress(url, lookup);
      if (controller.signal.aborted) throw new Error("Website request timed out.");
      const response = await request(url, address, controller.signal, maxBytes, maxPdfBytes);
      if (REDIRECTS.has(response.status)) {
        if (redirects >= maxRedirects) throw new Error("Too many website redirects.");
        if (!response.headers.location) throw new Error("Website redirect has no location.");
        const next = validateUrl(new URL(response.headers.location, url).href);
        if (url.protocol === "https:" && next.protocol === "http:") {
          throw new Error("HTTPS to HTTP redirects are not allowed.");
        }
        if (isLoginRedirect(next)) throw new Error(`Website redirected to a sign-in page, which Gather can't get past. ${SAVE_AS_PDF}`);
        url = next;
        continue;
      }
      return {
        requestedUrl: original.href, sourceUrl: url.href,
        contentType: response.headers["content-type"], kind: response.kind || "html", body: response.body,
      };
    }
  };
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

module.exports = {fetchWebsite, validateUrl, isPublicAddress, requestPage, blockedHint, isLoginRedirect};
