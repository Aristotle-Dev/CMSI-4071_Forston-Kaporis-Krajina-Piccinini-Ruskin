const {test} = require("node:test");
const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {PassThrough} = require("node:stream");
const http = require("node:http");
const {extractHtml} = require("../src/ingestion/webExtraction");
const {
  fetchWebsite, validateUrl, isPublicAddress, requestPage, blockedHint, isLoginRedirect,
} = require("../src/ingestion/webFetch");

const url = "https://course.example/schedule/";
const publicIp = {address: "93.184.216.34", family: 4};
const lookup = async () => [publicIp];
const page = (body = "<h1>Schedule</h1>") => ({
  status: 200, headers: {"content-type": "text/html"}, body: Buffer.from(body),
});

test("preserves ordered headings, inline text, lists, tables, and resolved links", () => {
  const result = extractHtml(`<title>Course &amp; Schedule</title>
    <nav>Menu</nav><h1>Assignments</h1><p>Read <b>chapter 2</b>.</p>
    <ul><li>First task<ul><li>Subtask</li></ul></li><li>Second task</li></ul>
    <table><caption>Due dates</caption><tr><th>Work</th><th>Due</th></tr>
    <tr><td rowspan="2"><a href="../hw.pdf">Homework</a></td><td>Dec 8</td></tr>
    <tr><td colspan="2">Dec 9</td></tr></table><p>After table</p>`, url);
  assert.equal(result.title, "Course & Schedule");
  assert.deepEqual(result.blocks.map((b) => b.type),
      ["heading", "paragraph", "listItem", "listItem", "listItem", "table", "paragraph"]);
  assert.equal(result.blocks[1].text, "Read chapter 2.");
  assert.equal(result.blocks[2].text, "First task");
  const table = result.blocks[5];
  assert.equal(table.rows[0][0].header, true);
  assert.equal(table.rows[1][0].rowSpan, 2);
  assert.equal(table.rows[2][0].colSpan, 2);
  assert.equal(table.rows[1][0].links[0].url, "https://course.example/hw.pdf");
  assert.equal(result.blocks[6].text, "After table");
  assert.equal(result.blocks[6].id, "block-7");
});

test("removes inactive/hidden content and ignores unsafe link schemes", () => {
  const result = extractHtml(`<script>secret()</script><style>secret</style>
    <div hidden>secret</div><p aria-hidden="true">secret</p>
    <a href="javascript:alert(1)">Bad link</a>
    <p>Visible<br>text &amp; more</p><a href="/work">Work</a>`, url);
  assert.equal(JSON.stringify(result.blocks).includes("secret"), false);
  assert.equal(result.links.length, 1);
  assert.equal(result.links[0].url, "https://course.example/work");
  assert.ok(result.blocks.some((b) => b.text === "Visible text & more"));
});

test("honors a safe HTML base URL without fetching links", () => {
  const result = extractHtml("<base href=\"/files/\"><a href=\"work.pdf\">PDF</a>", url);
  assert.equal(result.links[0].url, "https://course.example/files/work.pdf");
});

test("handles empty and malformed HTML and character encodings", () => {
  assert.equal(extractHtml("", url).hasText, false);
  assert.equal(extractHtml("<h2>Work<p>Due Friday", url).hasText, true);
  const latin = Buffer.from("<p>Caf\xe9</p>", "latin1");
  assert.equal(extractHtml(latin, url, "text/html; charset=windows-1252").blocks[0].text, "Café");
  assert.throws(() => extractHtml(null, url), /string or Buffer/);
  assert.throws(() => extractHtml("x".repeat(2097153), url), /too large/);
});

test("handles deeply nested markup without recursive traversal", () => {
  const result = extractHtml("<div>".repeat(2000) + "Work" + "</div>".repeat(2000), url);
  assert.equal(result.blocks[0].text, "Work");
});

test("rejects credentials, non-web schemes, and nonstandard ports", () => {
  for (const value of ["file:///etc/passwd", "ftp://site.test", "https://u:p@site.test", "https://site.test:8443", "invalid"]) {
    assert.throws(() => validateUrl(value));
  }
  assert.equal(validateUrl("https://course.example:443/#top").href, "https://course.example/");
});

test("blocks nonpublic IPv4, IPv6, mapped, and transition addresses", () => {
  for (const address of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1",
    "169.254.169.254", "0.0.0.0", "100.64.0.1", "224.0.0.1", "192.0.2.1",
    "::1", "::", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "2001:db8::1",
    "64:ff9b::7f00:1", "2002:7f00:1::"]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress(publicIp.address), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
});

test("rejects normalized alternative loopback URLs before making a request", async () => {
  for (const value of ["http://2130706433", "http://0x7f000001", "http://127.1", "http://[::ffff:127.0.0.1]"]) {
    await assert.rejects(fetchWebsite(value, {
      request: () => assert.fail("Must not connect"),
    }), /public internet/);
  }
});

test("rejects DNS answers containing any private address", async () => {
  await assert.rejects(fetchWebsite(url, {
    lookup: async () => [publicIp, {address: "10.0.0.1", family: 4}],
    request: () => assert.fail("Must not connect"),
  }), /public internet/);
  await assert.rejects(fetchWebsite(url, {lookup: async () => []}), /public internet/);
});

test("passes only a validated address to transport and rechecks redirects", async () => {
  const checked = [];
  const connected = [];
  const result = await fetchWebsite(url, {
    lookup: async (host) => {
      checked.push(host);
      return [publicIp];
    },
    request: async (target, address) => {
      connected.push([target.href, address]);
      return connected.length === 1 ?
        {status: 302, headers: {location: "https://other.example/final"}} : page();
    },
  });
  assert.deepEqual(checked, ["course.example", "other.example"]);
  assert.equal(connected[0][1], publicIp);
  assert.equal(result.sourceUrl, "https://other.example/final");
  assert.equal(result.requestedUrl, url);
});

test("blocks private redirect targets, loops, missing location, and downgrade", async () => {
  for (const location of ["http://127.0.0.1/", "https://127.0.0.1/", url, "http://course.example/"]) {
    let count = 0;
    await assert.rejects(fetchWebsite(url, {
      lookup,
      request: async () => {
        count++;
        return {status: 302, headers: {location}};
      },
    }));
    assert.equal(count, 1);
  }
  await assert.rejects(fetchWebsite(url, {
    lookup, request: async () => ({status: 301, headers: {}}),
  }), /no location/);
  await assert.rejects(fetchWebsite(url, {
    lookup, maxRedirects: 0, request: async () => ({status: 301, headers: {location: "/next"}}),
  }), /Too many/);
});

test("DNS change on the same host cannot bypass redirect validation", async () => {
  let resolutions = 0;
  let requests = 0;
  await assert.rejects(fetchWebsite(url, {
    lookup: async () => ++resolutions === 1 ? [publicIp] : [{address: "127.0.0.1", family: 4}],
    request: async () => {
      requests++;
      return {status: 302, headers: {location: "/next"}};
    },
  }), /public internet/);
  assert.equal(requests, 1);
});

test("deadline covers stalled DNS and prevents a later connection", async () => {
  let release;
  let connections = 0;
  const pending = fetchWebsite(url, {
    timeoutMs: 20,
    lookup: () => new Promise((resolve) => {
      release = resolve;
    }),
    request: async () => {
      connections++;
      return page();
    },
  });
  await assert.rejects(pending, /timed out/);
  release([publicIp]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connections, 0);
});

test("deadline aborts a stalled request", async () => {
  let signal;
  await assert.rejects(fetchWebsite(url, {
    lookup, timeoutMs: 20,
    request: (target, address, abortSignal) => {
      signal = abortSignal;
      return new Promise(() => {});
    },
  }), /timed out/);
  assert.equal(signal.aborted, true);
});

function mockResponse(t, {status = 200, headers = {}, chunks = ["<p>Work</p>"], aborted = false} = {}) {
  let captured;
  t.mock.method(http, "request", (target, options, callback) => {
    captured = {target, options};
    const req = new EventEmitter();
    req.end = () => {
      const res = new PassThrough();
      res.statusCode = status;
      res.headers = {"content-type": "text/html", ...headers};
      callback(res);
      if (!res.destroyed) {
        for (const chunk of chunks) res.write(Buffer.from(chunk));
        if (aborted) res.emit("aborted");
        else res.end();
      }
    };
    return req;
  });
  return () => captured;
}

test("real transport pins DNS lookup and preserves the original hostname", async (t) => {
  const captured = mockResponse(t);
  const result = await requestPage(new URL("http://course.example/"), publicIp, new AbortController().signal, 1024);
  assert.equal(result.body.toString(), "<p>Work</p>");
  assert.equal(captured().target.hostname, "course.example");
  assert.equal(captured().options.agent, false);
  captured().options.lookup("course.example", {}, (err, address, family) => {
    assert.equal(err, null);
    assert.equal(address, publicIp.address);
    assert.equal(family, 4);
  });
  captured().options.lookup("course.example", {all: true}, (err, addresses) => {
    assert.deepEqual(addresses, [publicIp]);
  });
});

test("real transport rejects bad status, content type, compression, and excess bytes", async (t) => {
  const scenarios = [
    [{status: 404}, /HTTP 404/],
    [{headers: {"content-type": "image/png"}}, /HTML page or a PDF/],
    [{headers: {"content-type": "application/pdf"}}, /valid PDF/],
    [{headers: {"content-type": "application/octet-stream"}}, /HTML page or a PDF/],
    [{headers: {"content-encoding": "gzip"}}, /Compressed/],
    [{headers: {"content-length": "999"}}, /maximum HTML size/],
    [{chunks: ["123456", "789012"]}, /maximum HTML size/],
    [{aborted: true, chunks: ["short"]}, /interrupted/],
  ];
  for (const [scenario, pattern] of scenarios) {
    mockResponse(t, scenario);
    await assert.rejects(requestPage(new URL("http://course.example"), publicIp, new AbortController().signal, 10), pattern);
    t.mock.restoreAll();
  }
});

test("real transport returns redirects without downloading their bodies", async (t) => {
  mockResponse(t, {status: 302, headers: {"location": "/new", "content-type": "text/plain"}});
  const result = await requestPage(new URL("http://course.example"), publicIp, new AbortController().signal, 10);
  assert.equal(result.status, 302);
  assert.equal(result.body.length, 0);
});


test("retains link fragments for assignment sections", () => {
  const result = extractHtml("<a href=\"/schedule#project\">Project</a>", url);
  assert.equal(result.links[0].url, "https://course.example/schedule#project");
});

test("propagates DNS and connection failures without retrying indefinitely", async (t) => {
  await assert.rejects(fetchWebsite(url, {
    lookup: async () => {
      throw new Error("DNS unavailable");
    },
  }), /DNS unavailable/);
  t.mock.method(http, "request", () => {
    const req = new EventEmitter();
    req.end = () => req.emit("error", new Error("Connection failed"));
    return req;
  });
  await assert.rejects(requestPage(new URL("http://course.example"), publicIp,
      new AbortController().signal, 1024), /Connection failed/);
});

test("explains 401/403 as a sign-in wall, bot protection, or unknown; 429 as rate limiting", () => {
  assert.match(blockedHint(401, {}), /requires a sign-in/);
  assert.match(blockedHint(403, {"www-authenticate": "Basic"}), /requires a sign-in/);
  assert.match(blockedHint(403, {"server": "cloudflare", "cf-mitigated": "challenge"}), /bot protection \(Cloudflare\)/);
  assert.match(blockedHint(403, {"server": "AkamaiGHost"}), /bot protection \(Akamai\)/);
  assert.match(blockedHint(403, {"x-iinfo": "1-2-3"}), /bot protection \(Imperva\)/);
  assert.match(blockedHint(403, {"x-amzn-waf-action": "block"}), /bot protection \(AWS WAF\)/);
  assert.match(blockedHint(403, {"server": "nginx"}), /may need a sign-in or block automated readers/);
  for (const status of [401, 403]) assert.match(blockedHint(status, {}), /save it as a PDF/);
  assert.match(blockedHint(429, {}), /rate-limiting/);
  assert.equal(blockedHint(404, {}), null);
});

test("real transport puts the diagnosis in the error message", async (t) => {
  mockResponse(t, {status: 403, headers: {"server": "cloudflare", "cf-mitigated": "challenge"}});
  await assert.rejects(requestPage(new URL("http://course.example"), publicIp,
      new AbortController().signal, 1024), /HTTP 403\. The site's bot protection \(Cloudflare\)/);
});

test("recognizes sign-in redirect targets without flagging ordinary pages", () => {
  for (const target of ["https://login.lmu.edu/", "https://sso.example.edu/start", "https://accounts.google.com/x",
    "https://a.edu/cas/login?service=x", "https://a.edu/saml2/sso", "https://a.edu/wp-login.php",
    "https://a.edu/idp/profile/SAML2"]) {
    assert.equal(isLoginRedirect(new URL(target)), true, target);
  }
  for (const target of ["https://a.edu/authors/", "https://a.edu/courses/sso-design/", "https://a.edu/cmsi/login-lab.html",
    "https://author.example.edu/"]) {
    assert.equal(isLoginRedirect(new URL(target)), false, target);
  }
});

test("a redirect to a sign-in page stops the fetch", async () => {
  await assert.rejects(fetchWebsite(url, {
    lookup,
    request: async () => ({status: 302, headers: {location: "https://login.course.example/?next=/schedule"}}),
  }), /redirected to a sign-in page/);
});

test("real transport accepts PDFs, including binary-typed .pdf paths, with their own size limit", async (t) => {
  const pdf = "%PDF-1.4\nrest of file";
  mockResponse(t, {headers: {"content-type": "application/pdf"}, chunks: [pdf]});
  let result = await requestPage(new URL("http://course.example/syllabus"), publicIp,
      new AbortController().signal, 10);
  assert.equal(result.kind, "pdf");
  assert.equal(result.body.toString(), pdf);
  t.mock.restoreAll();

  mockResponse(t, {headers: {"content-type": "application/octet-stream"}, chunks: [pdf]});
  result = await requestPage(new URL("http://course.example/files/Syllabus.PDF"), publicIp,
      new AbortController().signal, 10);
  assert.equal(result.kind, "pdf");
  t.mock.restoreAll();

  mockResponse(t, {headers: {"content-type": "application/pdf", "content-length": "5000"}, chunks: [pdf]});
  await assert.rejects(requestPage(new URL("http://course.example/a.pdf"), publicIp,
      new AbortController().signal, 1024 * 1024, 1024), /PDF is larger than/);
  t.mock.restoreAll();

  mockResponse(t, {chunks: ["<p>Page</p>"]});
  result = await requestPage(new URL("http://course.example/"), publicIp, new AbortController().signal, 1024);
  assert.equal(result.kind, "html");
});

test("fetchWebsite reports the kind of document and passes the PDF limit on", async () => {
  let limits;
  const result = await fetchWebsite(url, {
    lookup,
    maxPdfBytes: 1234,
    request: async (target, address, signal, maxBytes, maxPdfBytes) => {
      limits = [maxBytes, maxPdfBytes];
      return {status: 200, headers: {"content-type": "application/pdf"}, body: Buffer.from("%PDF-"), kind: "pdf"};
    },
  });
  assert.equal(result.kind, "pdf");
  assert.equal(result.body.toString(), "%PDF-");
  assert.deepEqual(limits, [2 * 1024 * 1024, 1234]);
  assert.equal((await fetchWebsite(url, {lookup, request: async () => page()})).kind, "html");
});
