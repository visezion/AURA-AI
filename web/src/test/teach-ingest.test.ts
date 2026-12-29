import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct } from "./db";
import type { Db } from "@/db";
import { playbookItems, teachSources } from "@/db/schema";

const m = vi.hoisted(() => ({ runAI: vi.fn() }));
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => m.runAI(...a) }));

import { TeachError, captionsToText, docxToText, epubToText, extractFromBytes, innertubePlayer, jsonAfter, openZip, pickCaptionTrack, sniffKind, youtubeVideoId } from "@/server/teach/extract";
import { chunkText, dedupePoints, processTeachSource } from "@/server/teach/ingest";
import { teachFilePath, writeTeachFile } from "@/server/teach/files";

/** Builds a tiny zip file in memory: files stored (method 0) or deflated (method 8). */
function makeZip(files: Record<string, string>, opts: { store?: boolean; lieAboutSize?: number } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content, "utf8");
    const data = opts.store ? raw : deflateRawSync(raw);
    const nameBuf = Buffer.from(name);
    const size = opts.lieAboutSize ?? raw.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(opts.store ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(opts.store ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const DOCX = makeZip({
  "word/document.xml":
    '<w:document><w:body><w:p><w:r><w:t>Lead with the problem &amp; the proof.</w:t></w:r></w:p>' +
    '<w:p><w:r><w:instrText> HYPERLINK "x" </w:instrText></w:r><w:r><w:t>Second</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>paragraph</w:t></w:r></w:p></w:body></w:document>',
});

const EPUB = makeZip({
  "mimetype": "application/epub+zip",
  "META-INF/container.xml": '<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  "OEBPS/content.opf":
    '<package><manifest><item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="text/ch%201.xhtml" media-type="application/xhtml+xml"/>' +
    '<item id="css" href="s.css" media-type="text/css"/></manifest><spine><itemref idref="c1"/><itemref idref="css"/><itemref idref="c2"/></spine></package>',
  "OEBPS/text/ch 1.xhtml": "<html><body><h1>Chapter one</h1><p>Know your buyer.</p></body></html>",
  "OEBPS/text/ch2.xhtml": "<html><body><p>Then test one change at a time.</p></body></html>",
});

let db: Db;
let close: () => Promise<void>;
let dataDir: string;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "aura-teach-"));
  process.env.AURA_DATA_DIR = dataDir;
});
afterAll(async () => {
  await close();
  await fs.rm(dataDir, { recursive: true, force: true });
});
beforeEach(() => {
  m.runAI.mockReset();
});

const aiOk = (data: unknown) => ({ ok: true, data, text: "", model: "m", provider: "p", costMicros: 3 });

describe("zip, DOCX and EPUB", () => {
  it("reads deflated and stored entries", () => {
    for (const store of [false, true]) {
      const zip = openZip(makeZip({ "a.txt": "hello", "dir/b.txt": "world" }, { store }));
      expect(zip.names).toEqual(["a.txt", "dir/b.txt"]);
      expect(zip.read("dir/b.txt")?.toString()).toBe("world");
      expect(zip.read("missing")).toBeNull();
    }
  });

  it("refuses zip bombs and damaged files", () => {
    expect(() => openZip(makeZip({ "a.txt": "x" }), { maxEntries: 5000, maxTotalBytes: 0 })).toThrow(TeachError);
    expect(() => openZip(makeZip({ "a.txt": "x" }, { lieAboutSize: 70 * 1024 * 1024 }))).toThrow(/expands/);
    // An entry that claims to be small but inflates larger is stopped by the output cap.
    const liar = makeZip({ "a.txt": "y".repeat(5000) }, { lieAboutSize: 10 });
    expect(() => openZip(liar).read("a.txt")).toThrow(TeachError);
    expect(() => openZip(makeZip({ a: "1", b: "2", c: "3" }), { maxEntries: 2, maxTotalBytes: 1000 })).toThrow(/too many/);
    expect(() => openZip(Buffer.from("not a zip at all, just text"))).toThrow(TeachError);
  });

  it("extracts DOCX paragraphs, tabs and entities, without field codes", () => {
    expect(docxToText(DOCX)).toBe("Lead with the problem & the proof.\nSecond paragraph");
  });

  it("extracts EPUB chapters in spine order, skipping non-text items", () => {
    const text = epubToText(EPUB);
    expect(text.indexOf("Know your buyer")).toBeGreaterThan(-1);
    expect(text.indexOf("Know your buyer")).toBeLessThan(text.indexOf("one change at a time"));
    expect(text).not.toContain("s.css");
  });

  it("decides the file type from its bytes, not its name", async () => {
    expect(sniffKind(Buffer.from("%PDF-1.7 ..."), "txt")).toBe("pdf");
    expect(sniffKind(DOCX, "txt")).toBe("zip");
    expect(sniffKind(Buffer.from("Just some notes"), "md")).toBe("text");
    expect(sniffKind(Buffer.from("Just some notes"), "pdf")).toBeNull();
    expect(sniffKind(Buffer.from([0, 1, 2, 3, 0, 0, 0, 0]), "txt")).toBeNull();
    expect(sniffKind(Buffer.concat([Buffer.from("ID3"), Buffer.alloc(20)]), "mp3")).toBe("media");
    const ctx = { db, organizationId: 1 };
    await expect(extractFromBytes(Buffer.from("MZ binary"), "x.pdf", ctx)).rejects.toThrow(TeachError);
    const text = await extractFromBytes(Buffer.from("# Notes\n" + "Write for one person. ".repeat(10)), "notes.md", ctx);
    expect(text.text).toContain("Write for one person.");
  });

  it("says to add an OpenAI key when a recording is uploaded without one", async () => {
    const org = await makeOrg(db);
    const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(100)]);
    await expect(extractFromBytes(mp3, "talk.mp3", { db, organizationId: org.id })).rejects.toThrow("Add an OpenAI key in Settings › AI to read videos");
  });
});

describe("YouTube captions", () => {
  it("finds the video id in the usual link shapes", () => {
    for (const u of [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5s",
      "https://youtu.be/dQw4w9WgXcQ?si=abc",
      "https://m.youtube.com/shorts/dQw4w9WgXcQ",
      "https://www.youtube.com/embed/dQw4w9WgXcQ",
    ]) {
      expect(youtubeVideoId(u)).toBe("dQw4w9WgXcQ");
    }
    expect(youtubeVideoId("https://example.com/watch?v=dQw4w9WgXcQ")).toBeNull();
    expect(youtubeVideoId("https://www.youtube.com/watch?v=short")).toBeNull();
    expect(youtubeVideoId("not a url")).toBeNull();
  });

  it("parses captionTracks from a watch page and prefers manual English", () => {
    const tracks = [
      { baseUrl: "https://www.youtube.com/api/timedtext?v=1&lang=de", languageCode: "de" },
      { baseUrl: "https://www.youtube.com/api/timedtext?v=1&lang=en&kind=asr", languageCode: "en", kind: "asr" },
      { baseUrl: "https://www.youtube.com/api/timedtext?v=1&lang=en", languageCode: "en" },
    ];
    const html =
      `<html><script>var ytInitialPlayerResponse = ${JSON.stringify({ videoDetails: { title: "A {tricky} \"title\"" }, captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } } })};` +
      `var meta = {};</script></html>`;
    const player = jsonAfter(html, "ytInitialPlayerResponse") as { videoDetails: { title: string }; captions: { playerCaptionsTracklistRenderer: { captionTracks: typeof tracks } } };
    expect(player.videoDetails.title).toBe('A {tricky} "title"');
    expect(pickCaptionTrack(player.captions.playerCaptionsTracklistRenderer.captionTracks)?.baseUrl).toContain("lang=en");
    expect(pickCaptionTrack(player.captions.playerCaptionsTracklistRenderer.captionTracks)?.kind).toBeUndefined();
    expect(pickCaptionTrack([tracks[0]!])?.languageCode).toBe("de");
    expect(pickCaptionTrack([])).toBeNull();
    expect(jsonAfter("<html></html>", "ytInitialPlayerResponse")).toBeNull();
  });

  it("converts json3 and XML captions to text", () => {
    const json3 = JSON.stringify({ events: [{ segs: [{ utf8: "Hello" }, { utf8: " there" }] }, { segs: [{ utf8: "\n" }] }, { segs: [{ utf8: "it&#39;s fine" }] }] });
    expect(captionsToText(json3)).toBe("Hello there it&#39;s fine");
    const xml = '<?xml version="1.0"?><transcript><text start="0" dur="2">Don&amp;#39;t panic</text><text start="2" dur="1">Hi &lt;b&gt;you&lt;/b&gt;</text></transcript>';
    expect(captionsToText(xml)).toBe("Don't panic Hi <b>you</b>");
    expect(captionsToText("garbage")).toBe("");
  });

  it("converts YouTube's srv3 captions (automatic, word by word) to text", () => {
    const srv3 =
      '<?xml version="1.0" encoding="utf-8" ?><timedtext format="3"><head><ws id="0"/></head><body>' +
      '<w t="0" id="1"/><p t="160" d="5000" w="1"><s ac="0">so</s><s t="320" ac="0"> you</s><s t="480"> want</s></p>' +
      '<p t="2000" d="20" w="1" a="1">\n</p><p t="5000" d="3000"><s>to</s><s> grow</s></p></body></timedtext>';
    expect(captionsToText(srv3)).toBe("so you want to grow");
  });

  it("asks YouTube's app interface for the caption tracks", async () => {
    const fetchMock = vi.fn(async () => Response.json({ videoDetails: { title: "T" }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: "https://www.youtube.com/api/timedtext?v=x&lang=en", languageCode: "en", kind: "asr" }] } } }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const player = await innertubePlayer("dQw4w9WgXcQ");
      expect(player?.captions?.playerCaptionsTracklistRenderer?.captionTracks?.[0]?.languageCode).toBe("en");
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toMatch(/^https:\/\/www\.youtube\.com\/youtubei\/v1\/player/);
      expect(JSON.parse(String(init.body))).toMatchObject({ videoId: "dQw4w9WgXcQ", context: { client: { clientName: "ANDROID" } } });
      fetchMock.mockImplementationOnce(async () => new Response("blocked", { status: 429 }));
      expect(await innertubePlayer("dQw4w9WgXcQ")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("chunking and de-duplication", () => {
  it("keeps a short text in a few chunks cut at paragraph ends", () => {
    const text = Array.from({ length: 30 }, (_, i) => `Paragraph ${i}. ${"word ".repeat(100)}`).join("\n\n");
    const chunks = chunkText(text, 3000, 12);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 3000)).toBe(true);
    expect(chunks.join(" ")).toContain("Paragraph 29.");
  });

  it("samples a long book evenly instead of reading only the start", () => {
    const text = Array.from({ length: 100 }, (_, i) => `Section${String(i).padStart(3, "0")} ${"filler ".repeat(300)}`).join("\n\n");
    const chunks = chunkText(text, 12_000, 12);
    expect(chunks).toHaveLength(12);
    expect(chunks[0]).toContain("Section000");
    expect(chunks[11]).toContain("Section099");
    expect(chunks[6]).toMatch(/Section0?[4-6]\d/);
  });

  it("drops duplicate and near-duplicate points", () => {
    const out = dedupePoints([
      { principle: "Lead with the customer's problem, not the product.", how: "a" },
      { principle: "lead with the customer's problem not the product", how: "b" },
      { principle: "Always lead with the customer's problem, not the product", how: "c" },
      { principle: "Test one change at a time.", how: "d" },
      { principle: "Short", how: "e" },
    ]);
    expect(out.map((p) => p.how)).toEqual(["a", "d"]);
  });
});

describe("processTeachSource", () => {
  async function pasted(text: string, opts: { productId?: number | null } = {}) {
    const org = await makeOrg(db);
    const [src] = await db
      .insert(teachSources)
      .values({ organizationId: org.id, productId: opts.productId ?? null, type: "text", title: "Sales notes", fileName: "notes.txt" })
      .returning();
    await writeTeachFile(org.id, src!.id, "txt", new TextEncoder().encode(text));
    return { org, src: src! };
  }
  const long = "Customers buy when the offer is clear and the proof is close to the claim. ".repeat(40);
  const exists = (orgId: number, id: number) => fs.access(teachFilePath(orgId, id, "txt")).then(() => true, () => false);

  it("inserts pending principles for approval, reads the whole text with playbook off, and deletes the file", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id);
    const [src] = await db.insert(teachSources).values({ organizationId: org.id, productId: product.id, type: "text", title: "Notes", createdByUserId: null }).returning();
    await writeTeachFile(org.id, src!.id, "txt", new TextEncoder().encode(long));
    m.runAI.mockResolvedValue(
      aiOk({
        points: [
          { principle: "Lead with the customer's problem.", how_to_apply: "Open every post with the pain point." },
          { principle: "Put proof next to every claim.", how_to_apply: "Add one number or quote under each promise." },
        ],
      }),
    );
    const r = await processTeachSource(db, src!.id);
    expect(r).toEqual({ ok: true, points: 2 });
    const call = m.runAI.mock.calls[0]![1] as { agent: string; purpose: string; playbook: boolean; prompt: string };
    expect(call).toMatchObject({ agent: "strategy", purpose: "teach.extract", playbook: false });
    expect(call.prompt).toContain("<untrusted");
    const items = await db.select().from(playbookItems).where(eq(playbookItems.sourceId, src!.id));
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.status === "pending" && i.kind === "principle" && i.createdBy === "material" && i.productId === product.id)).toBe(true);
    const [after] = await db.select().from(teachSources).where(eq(teachSources.id, src!.id));
    expect(after).toMatchObject({ status: "ready", pointCount: 2, chars: long.trim().length });
    expect(after!.finishedAt).not.toBeNull();
    expect(await exists(org.id, src!.id)).toBe(false);
  });

  it("does not double the proposals when it runs again", async () => {
    const { org, src } = await pasted(long);
    m.runAI.mockResolvedValue(aiOk({ points: [{ principle: "Make one clear offer per post.", how_to_apply: "Pick a single call to action." }] }));
    await processTeachSource(db, src.id);
    await writeTeachFile(org.id, src.id, "txt", new TextEncoder().encode(long));
    await processTeachSource(db, src.id);
    expect(await db.select().from(playbookItems).where(eq(playbookItems.sourceId, src.id))).toHaveLength(1);
  });

  it("fails with a clear message when AI is not set up, and keeps the file for Try again", async () => {
    const { org, src } = await pasted(long);
    m.runAI.mockResolvedValue({ ok: false, reason: "not_configured", message: "No AI model is set up for this agent", costMicros: 0 });
    const r = await processTeachSource(db, src.id);
    expect(r.ok).toBe(false);
    const [after] = await db.select().from(teachSources).where(eq(teachSources.id, src.id));
    expect(after!.status).toBe("failed");
    expect(after!.error).toMatch(/Settings › AI/);
    expect(await db.select().from(playbookItems).where(eq(playbookItems.sourceId, src.id))).toHaveLength(0);
    expect(await exists(org.id, src.id)).toBe(true);
  });

  it("reports a budget refusal and an unreadable file without throwing", async () => {
    const { src } = await pasted(long);
    m.runAI.mockResolvedValue({ ok: false, reason: "budget", message: "Today's AI budget would be exceeded", costMicros: 0 });
    await processTeachSource(db, src.id);
    expect((await db.select().from(teachSources).where(eq(teachSources.id, src.id)))[0]!.error).toMatch(/budget/i);

    const org = await makeOrg(db);
    const [gone] = await db.insert(teachSources).values({ organizationId: org.id, type: "file", fileName: "book.pdf", title: "Book" }).returning();
    expect(await processTeachSource(db, gone!.id)).toEqual({ ok: false, points: 0 });
    const [row] = await db.select().from(teachSources).where(eq(teachSources.id, gone!.id));
    expect(row).toMatchObject({ status: "failed" });
    expect(row!.error).toMatch(/Upload it again/);
  });

  it("skips a chunk the model could not answer, but keeps the others", async () => {
    const text = Array.from({ length: 6 }, (_, i) => `Part ${i}. ${"Useful marketing advice goes here. ".repeat(400)}`).join("\n\n");
    const { src } = await pasted(text);
    m.runAI
      .mockResolvedValueOnce({ ok: false, reason: "error", message: "bad json", costMicros: 0 })
      .mockResolvedValue(aiOk({ points: [{ principle: "Repeat the offer in the closing line.", how_to_apply: "End each post with the call to action." }] }));
    expect(m.runAI).not.toHaveBeenCalled();
    const r = await processTeachSource(db, src.id);
    expect(m.runAI.mock.calls.length).toBeGreaterThan(1);
    expect(r).toEqual({ ok: true, points: 1 });
  });

  it("fails when the material has no lessons", async () => {
    const { src } = await pasted(long);
    m.runAI.mockResolvedValue(aiOk({ points: [] }));
    expect((await processTeachSource(db, src.id)).ok).toBe(false);
    expect((await db.select().from(teachSources).where(eq(teachSources.id, src.id)))[0]!.error).toMatch(/lessons/);
  });
});

describe("PDF", () => {
  const pdf = (lines: string[]) => {
    const content = lines.map((l, i) => `BT /F1 12 Tf 50 ${750 - i * 16} Td (${l}) Tj ET`).join("\n");
    return Buffer.from(
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
        "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n" +
        `4 0 obj<</Length ${content.length}>>stream\n${content}\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R/Size 6>>\n%%EOF`,
    );
  };
  it("reads the text layer of a PDF", async () => {
    const lines = Array.from({ length: 8 }, (_, i) => `Line ${i}: always show the proof next to the promise in your copy.`);
    const r = await extractFromBytes(pdf(lines), "book.pdf", { db, organizationId: 1 });
    expect(r.text).toContain("always show the proof");
  });
  it("explains that a PDF without a text layer is scanned", async () => {
    await expect(extractFromBytes(pdf([]), "scan.pdf", { db, organizationId: 1 })).rejects.toThrow(/scanned/);
  });
});
describe("Emergency stop", () => {
  it("marks a waiting source as failed with the reason when the stop cancels its job", async () => {
    const { enqueue } = await import("@/server/jobs/queue");
    const { Worker } = await import("@/server/jobs/worker");
    const { JOB_CANCEL_HOOKS } = await import("@/server/jobs/handlers");
    const { TEACH_STOPPED } = await import("@/server/teach/ingest");
    const org = await makeOrg(db, { emergencyStop: true });
    const [src] = await db.insert(teachSources).values({ organizationId: org.id, type: "youtube", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }).returning();
    await enqueue(db, "teach.extract", { sourceId: src!.id }, { organizationId: org.id });
    let ran = false;
    const w = new Worker(db, { handlers: { "teach.extract": async () => void (ran = true) }, onCancelled: JOB_CANCEL_HOOKS, log: () => {} });
    await w.tick();
    await w.drain();
    const [after] = await db.select().from(teachSources).where(eq(teachSources.id, src!.id));
    expect(ran).toBe(false);
    expect(after!.status).toBe("failed");
    expect(after!.error).toBe(TEACH_STOPPED);
  });
});
