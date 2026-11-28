import test from "node:test";
import assert from "node:assert/strict";
import { assertPublicUrl, extractArticle, fetchHtml, isPrivateAddress } from "../lib/fetch-article.js";
import { dedoomArticle } from "../lib/dedoom.js";
import { splitForLlm } from "../lib/llm.js";
import handler from "../api/dedoom.js";

const ARTICLE_HTML = `<!doctype html><html><head><title>Is AI misaligned?</title></head><body>
<nav>Home | About</nav>
<article>
  <h1>Is AI misaligned?</h1>
  <p class="byline">By Jane Writer</p>
  <p>Researchers say the new model is misaligned and poses an existential risk to everyone who uses it, according to a report released on Tuesday by a group of academics.</p>
  <p>The company disagreed. It said the system passed every internal test and that customers had reported no serious problems in the three months since launch.</p>
  <h2>What critics say</h2>
  <p>Critics warned that a rogue AI could emerge within years, and that superintelligence would follow soon after, unless regulators act quickly and decisively.</p>
</article>
<footer>Copyright</footer>
</body></html>`;

test("blocks private and non-http addresses", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::ffff:a00:1", "::ffff:c0a8:1", "::7f00:1", "64:ff9b::a00:1", "2002:a00:1::"]) {
    assert.ok(isPrivateAddress(ip), ip);
  }
  assert.ok(!isPrivateAddress("93.184.216.34"));
  await assert.rejects(assertPublicUrl("http://127.0.0.1/"), /publicly reachable/);
  await assert.rejects(assertPublicUrl("http://[::1]/"), /publicly reachable/);
  await assert.rejects(assertPublicUrl("http://[::ffff:7f00:1]/"), /publicly reachable/);
  await assert.rejects(assertPublicUrl("http://[::ffff:a9fe:a9fe]/"), /publicly reachable/);
  await assert.rejects(assertPublicUrl("http://[::7f00:1]/"), /publicly reachable/);
  await assert.rejects(assertPublicUrl("http://[64:ff9b::a00:1]/"), /publicly reachable/);
  await assert.rejects(assertPublicUrl("http://[2002:a00:1::]/"), /publicly reachable/);
  await assert.rejects(assertPublicUrl("http://localhost:3000/"), /publicly reachable/);
  await assert.rejects(assertPublicUrl("file:///etc/passwd"), /http and https/);
  await assert.rejects(assertPublicUrl("not a url"), /valid URL/);
});

test("refuses redirects to private addresses", async () => {
  const fakeFetch = async () =>
    new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
  await assert.rejects(fetchHtml("http://93.184.216.34/", fakeFetch), /publicly reachable/);
});

test("rejected upstream bodies are cancelled before any redirect fetch", async () => {
  for (const [status, headers, expectedStatus] of [
    [302, { location: "http://127.0.0.1/private" }, 400],
    [503, { "content-type": "text/html" }, 502],
    [200, { "content-type": "application/pdf" }, 415],
    [302, {}, 502],
  ]) {
    let cancelled = false;
    const fetch = async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status, headers });
    await assert.rejects(fetchHtml("http://93.184.216.34/a", fetch), (err) => err.status === expectedStatus);
    assert.equal(cancelled, true, `status ${status}`);
  }
  const order = [];
  await fetchHtml("http://93.184.216.34/a", async (url) => {
    order.push(url.pathname);
    if (url.pathname === "/a") return new Response(new ReadableStream({ cancel() { order.push("cancelled"); } }), { status: 302, headers: { location: "/b" } });
    return new Response("<p>Article</p>", { headers: { "content-type": "text/html" } });
  });
  assert.deepEqual(order, ["/a", "cancelled", "/b"]);
});

test("body timeouts and broken streams produce actionable upstream errors", async () => {
  for (const [error, status] of [[new DOMException("timeout", "AbortError"), 504], [new Error("broken connection"), 502]]) {
    await assert.rejects(fetchHtml("http://93.184.216.34/a", async () => new Response(new ReadableStream({ start(controller) { controller.error(error); } }), { headers: { "content-type": "text/html" } })), (err) => err instanceof Error && err.status === status);
  }
});

test("accepts big news pages but refuses huge ones", async () => {
  const page = (mb) => async () =>
    new Response("<p>" + "x".repeat(mb * 1024 * 1024) + "</p>", { headers: { "content-type": "text/html" } });
  const { html } = await fetchHtml("http://93.184.216.34/", page(8));
  assert.ok(html.length > 8 * 1024 * 1024);
  await assert.rejects(fetchHtml("http://93.184.216.34/", page(16)), /too big/);
});

test("extracts the article body", () => {
  const article = extractArticle(ARTICLE_HTML, "https://example.com/a");
  assert.equal(article.title, "Is AI misaligned?");
  assert.ok(article.blocks.some((b) => b.type === "heading" && b.text === "What critics say"));
  assert.ok(article.blocks.some((b) => b.text.startsWith("Researchers say")));
  assert.ok(!article.blocks.some((b) => b.text.includes("Copyright")));
});

test("reader rules rewrite benchmark framing when the publisher omits document tags", async () => {
  const title = "Claude Code sabotage: preliminary benchmarking";
  const html = `<!doctype html><meta charset="utf-8"><title>${title}</title>
    <h1>${title}</h1><p>Those are the two things the sabotage claim turns on. With that framing the kernels came out worse.</p>`;
  const article = extractArticle(html, "https://example.com/benchmark");
  const result = await dedoomArticle(article, { mode: "rules" });
  assert.equal(result.originalTitle, title);
  assert.equal(result.title, "Claude Code’s GPU kernel performance under model-training framing: preliminary benchmarking");
  assert.ok(result.blocks.some((block) => block.text.includes("the claim of intentional degradation turns on")));
});

test("reader extraction and rules preserve direct quotations", async () => {
  const html = '<html><head><title>AI story</title></head><body><article><p>She said <q>the model is misaligned</q>. Outside, the model is misaligned. This paragraph includes enough ordinary reporting context for article extraction: researchers described the test setup, the company published its methodology, and independent reviewers examined the results before publication.</p><blockquote><p>The model is misaligned.</p></blockquote></article></body></html>';
  const article = extractArticle(html, "https://example.com/quotes");
  const paragraph = article.blocks.find((b) => b.type === "paragraph");
  assert.match(paragraph.text, /“the model is misaligned”/);
  const result = await dedoomArticle(article, { mode: "rules" });
  const rewritten = result.blocks.find((b) => b.type === "paragraph");
  assert.match(rewritten.text, /“the model is misaligned”/);
  assert.match(rewritten.text, /Outside, the model has a bug\./);
  const quote = result.blocks.find((b) => b.type === "quote");
  assert.equal(quote.text, "The model is misaligned.");
});

test("rules mode rewrites the title and body", async () => {
  const article = extractArticle(ARTICLE_HTML, "https://example.com/a");
  const result = await dedoomArticle(article, { mode: "rules" });
  assert.equal(result.engine, "rules");
  assert.equal(result.title, "Is AI buggy?");
  assert.equal(result.originalTitle, "Is AI misaligned?");
  const first = result.blocks.find((b) => b.original.startsWith("Researchers"));
  assert.match(first.text, /the new model has a bug and poses a product risk to everyone/);
  assert.ok(result.changed >= 2);
});

test("uses Claude when configured and falls back to rules when it fails", async (t) => {
  process.env.ANTHROPIC_API_KEY = "test-key";
  t.after(() => delete process.env.ANTHROPIC_API_KEY);
  const article = { title: "Doom", blocks: [{ type: "paragraph", text: "It is misaligned." }] };

  const ok = await dedoomArticle(article, { llm: async (texts) => texts.map((s) => s.toUpperCase()) });
  assert.equal(ok.engine, "claude");
  assert.equal(ok.title, "DOOM");
  assert.equal(ok.blocks[0].text, "IT IS MISALIGNED.");

  const failed = await dedoomArticle(article, {
    llm: async () => { throw new Error("boom"); },
    log: { error() {} },
  });
  assert.equal(failed.engine, "rules");
  assert.equal(failed.blocks[0].text, "It has a bug.");
  assert.match(failed.notice, /quick phrase rules/);
});

test("long articles send only the first part to Claude", () => {
  const [head, tail] = splitForLlm(["aaaa", "bbbb", "cccc"], 9);
  assert.deepEqual(head, ["aaaa", "bbbb"]);
  assert.deepEqual(tail, ["cccc"]);
});

function fakeRes() {
  const res = { headers: {}, statusCode: 200, body: "" };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.end = (b) => { res.body = b; };
  return res;
}

test("GET /api/dedoom returns a cacheable rewrite", async () => {
  const res = fakeRes();
  await handler({ method: "GET", url: "/api/dedoom?url=https://example.com/a&mode=rules" }, res, {
    fetchArticle: async (url) => ({ ...extractArticle(ARTICLE_HTML, url), url }),
  });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["cache-control"], /s-maxage/);
  assert.equal(JSON.parse(res.body).title, "Is AI buggy?");
});

test("POST /api/dedoom rewrites pasted text", async () => {
  const res = fakeRes();
  await handler({ method: "POST", url: "/api/dedoom", body: { text: "It is misaligned.\n\nAll good.", mode: "rules" } }, res);
  const body = JSON.parse(res.body);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(body.blocks.map((b) => b.text), ["It has a bug.", "All good."]);
});

test("streamed JSON preserves multibyte text across network chunk boundaries", async () => {
  const text = "The model is misaligned. Café, Perú, 中文 and 😀 stay intact.";
  const bytes = Buffer.from(JSON.stringify({ text, mode: "rules" }));
  const req = { method: "POST", url: "/api/dedoom", async *[Symbol.asyncIterator]() { for (const byte of bytes) yield Buffer.from([byte]); } };
  const res = fakeRes();
  await handler(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).blocks[0].original, text);
  assert.match(JSON.parse(res.body).blocks[0].text, /Café, Perú, 中文 and 😀 stay intact/);
});

test("escaped JSON respects the text limit and rejects malformed UTF-8", async () => {
  for (const [size, status] of [[100_000, 200], [100_001, 413]]) {
    const bytes = Buffer.from('{"text":"' + "\\u0061".repeat(size) + '","mode":"rules"}');
    const res = fakeRes();
    await handler({ method: "POST", url: "/api/dedoom", async *[Symbol.asyncIterator]() { yield bytes; } }, res);
    assert.equal(res.statusCode, status);
  }
  const res = fakeRes();
  await handler({ method: "POST", url: "/api/dedoom", async *[Symbol.asyncIterator]() { yield Buffer.from([0xff]); } }, res);
  assert.equal(res.statusCode, 400);
});

test("API reports bad input clearly", async () => {
  let res = fakeRes();
  await handler({ method: "GET", url: "/api/dedoom" }, res);
  assert.equal(res.statusCode, 400);
  res = fakeRes();
  await handler({ method: "GET", url: "/api/dedoom?url=http://127.0.0.1/" }, res);
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /publicly reachable/);
  res = fakeRes();
  await handler({ method: "DELETE", url: "/api/dedoom" }, res);
  assert.equal(res.statusCode, 405);
});

test("only globally routable destinations pass the shared fetch filter", async () => {
  for (const ip of ["192.0.0.1", "192.0.0.8", "192.88.99.1", "192.0.2.1", "198.51.100.1", "203.0.113.1", "2001:db8::1", "2001:2::1", "2001:20::1", "3fff::1", "5f00::1", "0:0:0:0:0:0:0:1", "0:0:0:0:0:ffff:c000:201"]) {
    assert.ok(isPrivateAddress(ip), ip);
    const host = ip.includes(":") ? `[${ip}]` : ip;
    await assert.rejects(assertPublicUrl(`http://${host}/`), /publicly reachable/, ip);
  }
  for (const ip of ["93.184.216.34", "8.8.8.8", "2001:4860:4860::8888", "2606:4700:4700::1111"]) assert.ok(!isPrivateAddress(ip), ip);
});
