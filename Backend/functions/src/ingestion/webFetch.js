const dns = require("node:dns/promises");
const http = require("node:http");
const https = require("node:https");
const {isIP} = require("node:net");
const ipaddr = require("ipaddr.js");

const DEFAULTS = Object.freeze({timeoutMs: 10000, maxBytes: 2 * 1024 * 1024, maxRedirects: 3});
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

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
function requestPage(url, address, signal, maxBytes) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request(url, {
      method: "GET",
      agent: false,
      signal,
      headers: {
        "User-Agent": "Gather-Website-Extractor/1.0",
        "Accept": "text/html, application/xhtml+xml",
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
        reject(new Error(`Website returned HTTP ${res.statusCode}.`));
        res.destroy();
        return;
      }
      const contentType = res.headers["content-type"] || "";
      if (!/^(text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(contentType)) {
        reject(new Error("The URL did not return an HTML page."));
        res.destroy();
        return;
      }
      // No transparent decompression: this also prevents compressed-body bombs.
      if (res.headers["content-encoding"] && res.headers["content-encoding"] !== "identity") {
        reject(new Error("Compressed responses are not supported; the server must honor identity encoding."));
        res.destroy();
        return;
      }
      if (Number(res.headers["content-length"]) > maxBytes) {
        reject(new Error("Website exceeds the maximum HTML size."));
        res.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new Error("Website exceeds the maximum HTML size."));
          res.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      res.on("end", () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks),
      }));
      res.on("aborted", () => reject(new Error("Website response was interrupted.")));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Fetch one public HTML page. Dependencies are injectable only for offline tests;
 * never populate these options from an HTTP request body.
 */
async function fetchWebsite(value, options = {}) {
  const {timeoutMs, maxBytes, maxRedirects} = {...DEFAULTS, ...options};
  for (const [name, number] of Object.entries({timeoutMs, maxBytes, maxRedirects})) {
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
      const response = await request(url, address, controller.signal, maxBytes);
      if (REDIRECTS.has(response.status)) {
        if (redirects >= maxRedirects) throw new Error("Too many website redirects.");
        if (!response.headers.location) throw new Error("Website redirect has no location.");
        const next = validateUrl(new URL(response.headers.location, url).href);
        if (url.protocol === "https:" && next.protocol === "http:") {
          throw new Error("HTTPS to HTTP redirects are not allowed.");
        }
        url = next;
        continue;
      }
      return {
        requestedUrl: original.href, sourceUrl: url.href,
        contentType: response.headers["content-type"], html: response.body,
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

module.exports = {fetchWebsite, validateUrl, isPublicAddress, requestPage};
