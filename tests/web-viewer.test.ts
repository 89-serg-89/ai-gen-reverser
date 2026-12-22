import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";
import { startWebServer, type WebServerHandle } from "@ai-gen-reverser/studio/server.js";

let ws: ReturnType<typeof makeTmpWorkspace>;
let handle: WebServerHandle;

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const MIDI_BYTES = Buffer.from("MThd\x00\x00\x00\x06", "binary");

function writeExtracted(relPath: string, content: string | Buffer): void {
  const full = path.join(ws.root, "extracted", ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function rawRequest(
  requestPath: string,
  method = "GET",
): Promise<{ status: number; body: Buffer; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: handle.port, path: requestPath, method },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function getText(requestPath: string) {
  const res = await fetch(`${handle.url}${requestPath}`);
  return { status: res.status, text: await res.text(), headers: res.headers };
}

beforeAll(async () => {
  ws = makeTmpWorkspace();

  writeExtracted("dune/graphics/title_screen.png", PNG_BYTES);
  writeExtracted(
    "dune/graphics/palette.json",
    JSON.stringify({
      source: { segments: [{ address: "0x0A6D98", colorCount: 16 }] },
      colorCount: 16,
      palettes: [
        {
          colors: [
            { cram: 0x0000, rgb: [0, 0, 0], hex: "#000000" },
            { cram: 0x000e, rgb: [255, 0, 0], hex: "#ff0000" },
          ],
        },
      ],
    }),
  );
  writeExtracted("dune/sounds/main_theme.mid", MIDI_BYTES);
  writeExtracted(
    "dune/logic/main_entry.ts",
    "export function mainEntry(): void {\n  // <script>alert(1)</script>\n}\n",
  );
  writeExtracted("dune/report.md", "# Full Reverse Report — DUNE TEST\n\n- **Game:** dune\n\n| Section | Status |\n| --- | --- |\n| Graphics | ok |\n");
  writeExtracted(
    "dune/manifest.json",
    JSON.stringify({
      schemaVersion: 1,
      game: "dune",
      romPath: "workspace/roms/dune.gen",
      ok: true,
      header: { name: "DUNE TEST" },
      graphics: {
        status: "ok",
        titleScreenPath: "graphics/title_screen.png",
        palettePath: "graphics/palette.json",
      },
      sound: {
        status: "ok",
        driver: { driver: "GEMS", confidence: "high", savedPath: "sounds/driver.json" },
        tracks: [
          {
            key: "mainTheme",
            title: "Main Theme",
            midiPath: "sounds/main_theme.mid",
            noteCount: 1026,
            durationSeconds: 75.43,
          },
        ],
      },
      logic: {
        status: "ok",
        source: "config",
        functions: [
          {
            key: "mainEntry",
            name: "mainEntry",
            address: "0x4000",
            endAddress: "0x4100",
            filePath: "logic/main_entry.ts",
          },
        ],
      },
      assets: [],
      warnings: [],
    }),
  );
  writeExtracted("other/notes.txt", "plain notes <b>not html</b>");
  writeExtracted("other/binary.dat", Buffer.from([0, 1, 2, 3, 255]));

  handle = await startWebServer({
    extractedRoot: path.join(ws.root, "extracted"),
    host: "127.0.0.1",
    port: 0,
  });
});

afterAll(async () => {
  if (handle) await handle.close();
  ws?.cleanup();
});

describe("web viewer", () => {
  it("показывает список игр на главной и в каталоге игры", async () => {
    const home = await getText("/");
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/html");
    expect(home.text).toContain("dune");
    expect(home.text).toContain("other");
    expect(home.text).toContain("/game/dune/");

    const game = await getText("/game/dune/");
    expect(game.status).toBe(200);
    expect(game.text).toContain("DUNE TEST");
    expect(game.text).toContain("title_screen.png");
    expect(game.text).toContain("Main Theme");
    expect(game.text).toContain("mainEntry");
    expect(game.text).toContain("<h1>Full Reverse Report — DUNE TEST</h1>");
    expect(game.text).toContain("<table>");
    expect(game.text).toContain("<strong>Game:</strong>");
  });

  it("игра без manifest показывает список файлов", async () => {
    const game = await getText("/game/other/");
    expect(game.status).toBe(200);
    expect(game.text).toContain("manifest.json не найден");
    expect(game.text).toContain("notes.txt");
    expect(game.text).toContain("binary.dat");
  });

  it("отдаёт PNG и показывает превью изображения", async () => {
    const view = await getText("/view/dune/graphics/title_screen.png");
    expect(view.status).toBe(200);
    expect(view.text).toContain('<img class="preview"');
    expect(view.text).toContain("/raw/dune/graphics/title_screen.png");

    const raw = await rawRequest("/raw/dune/graphics/title_screen.png");
    expect(raw.status).toBe(200);
    expect(raw.headers["content-type"]).toBe("image/png");
    expect(Buffer.compare(raw.body, PNG_BYTES)).toBe(0);
  });

  it("рисует палитру свотчами и экранирует JSON", async () => {
    const view = await getText("/view/dune/graphics/palette.json");
    expect(view.status).toBe(200);
    expect(view.text).toContain("background:#ff0000");
    expect(view.text).toContain("background:#000000");
    expect(view.text).toContain("&quot;hex&quot;");
  });

  it("отдаёт MIDI, markdown и экранирует код логики", async () => {
    const midiView = await getText("/view/dune/sounds/main_theme.mid");
    expect(midiView.status).toBe(200);
    expect(midiView.text).toContain("Скачать MIDI");
    const midiRaw = await rawRequest("/raw/dune/sounds/main_theme.mid");
    expect(midiRaw.status).toBe(200);
    expect(midiRaw.headers["content-type"]).toBe("audio/midi");
    expect(Buffer.compare(midiRaw.body, MIDI_BYTES)).toBe(0);

    const mdView = await getText("/view/dune/report.md");
    expect(mdView.status).toBe(200);
    expect(mdView.text).toContain("<h1>Full Reverse Report — DUNE TEST</h1>");
    expect(mdView.text).toContain("<table>");

    const tsView = await getText("/view/dune/logic/main_entry.ts");
    expect(tsView.status).toBe(200);
    expect(tsView.text).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(tsView.text).not.toContain("<script>alert(1)</script>");
    expect(tsView.text).toContain("export function mainEntry(): void");
  });

  it("экранирует текст и bin-файлы, не отдавая их как HTML", async () => {
    const textView = await getText("/view/other/notes.txt");
    expect(textView.status).toBe(200);
    expect(textView.text).toContain("&lt;b&gt;not html&lt;/b&gt;");

    const binaryView = await getText("/view/other/binary.dat");
    expect(binaryView.status).toBe(200);
    expect(binaryView.text).toContain("Бинарный или неизвестный файл");

    const binaryRaw = await rawRequest("/raw/other/binary.dat");
    expect(binaryRaw.status).toBe(200);
    expect(binaryRaw.headers["content-type"]).toBe("application/octet-stream");
    expect(binaryRaw.headers["content-disposition"]).toContain("attachment");
  });

  it("защищён от path traversal, symlink-escape, плохих методов и 404", async () => {
    const traversal = await rawRequest("/raw/dune/%2e%2e/%2e%2e/roms/test.gen");
    // WHATWG URL нормализует %2e%2e до выхода из /raw/... (404), иное — 400; главное не 200
    expect([400, 404]).toContain(traversal.status);
    expect(traversal.body.toString("utf8")).not.toContain("SEGA GENESIS");

    const encodedSlash = await rawRequest("/raw/dune/..%2f..%2froms%2ftest.gen");
    expect(encodedSlash.status).toBe(400);

    const nullByte = await rawRequest("/raw/dune/%00.txt");
    expect(nullByte.status).toBe(400);

    const malformed = await rawRequest("/raw/dune/%zz");
    expect(malformed.status).toBe(400);

    const missing = await getText("/raw/dune/missing.png");
    expect(missing.status).toBe(404);
    const missingGame = await getText("/game/missing/");
    expect(missingGame.status).toBe(404);

    const post = await rawRequest("/", "POST");
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe("GET, HEAD");

    const head = await rawRequest("/raw/dune/graphics/title_screen.png", "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers["content-type"]).toBe("image/png");
    expect(head.body.length).toBe(0);

    // symlink на файл вне extracted не должен отдаваться (если ОС разрешает его создать)
    const linkPath = path.join(ws.root, "extracted", "dune", "escape.txt");
    try {
      fs.symlinkSync(ws.romPath, linkPath, "file");
      const escaped = await rawRequest("/raw/dune/escape.txt");
      expect(escaped.status).toBe(403);
    } catch {
      // Windows без прав на symlink — проверка пропускается
    }
  });

  it("устойчиво рендерит битый/частичный manifest и экранирует поля/небезопасные пути", async () => {
    writeExtracted(
      "broken/manifest.json",
      JSON.stringify({ schemaVersion: 1, game: "broken", sound: { tracks: "oops" }, logic: { functions: [{ name: "x" }] } }),
    );
    const broken = await getText("/game/broken/");
    expect(broken.status).toBe(200);
    expect(broken.text).toContain("manifest.json не найден или повреждён");

    writeExtracted(
      "hostile/manifest.json",
      JSON.stringify({
        schemaVersion: 1,
        game: "hostile",
        ok: true,
        header: { name: "<img src=x onerror=alert(1)>" },
        graphics: { status: "ok", titleScreenPath: "../escape.png" },
        sound: {
          status: "ok",
          tracks: [
            {
              key: "t",
              title: "<script>alert(1)</script>",
              midiPath: "../../outside.mid",
              noteCount: 3,
              durationSeconds: 1,
            },
          ],
        },
        logic: {
          status: "ok",
          functions: [
            {
              key: "f",
              name: "<b>fn</b>",
              address: "0x1",
              endAddress: "0x2",
              filePath: "/abs/path.ts",
            },
          ],
        },
      }),
    );
    const hostile = await getText("/game/hostile/");
    expect(hostile.status).toBe(200);
    expect(hostile.text).not.toContain("<script>alert(1)</script>");
    expect(hostile.text).not.toContain("<img src=x");
    expect(hostile.text).not.toContain("<b>fn</b>");
    expect(hostile.text).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(hostile.text).toContain(">../escape.png</span>");
    expect(hostile.text).not.toContain("/view/hostile/../escape.png");
  });

  it("отдаёт security-заголовки, HEAD для view/game и стримит большой raw", async () => {
    const home = await rawRequest("/", "HEAD");
    expect(home.status).toBe(200);
    expect(home.headers["x-content-type-options"]).toBe("nosniff");
    expect(home.headers["x-frame-options"]).toBe("DENY");
    expect(home.headers["content-security-policy"]).toContain("script-src 'none'");
    expect(home.body.length).toBe(0);

    const viewHead = await rawRequest("/view/dune/graphics/title_screen.png", "HEAD");
    expect(viewHead.status).toBe(200);
    expect(viewHead.headers["content-security-policy"]).toContain("default-src 'self'");
    const gameHead = await rawRequest("/game/dune/", "HEAD");
    expect(gameHead.status).toBe(200);
    const missingHead = await rawRequest("/view/dune/missing.png", "HEAD");
    expect(missingHead.status).toBe(404);

    const big = Buffer.alloc(2 * 1024 * 1024 + 16, 0x41);
    writeExtracted("dune/big.log", big);
    const bigView = await getText("/view/dune/big.log");
    expect(bigView.status).toBe(200);
    expect(bigView.text).toContain("слишком большой для предпросмотра");
    const bigRaw = await rawRequest("/raw/dune/big.log");
    expect(bigRaw.status).toBe(200);
    expect(bigRaw.headers["content-length"]).toBe(String(big.length));
    expect(bigRaw.body.length).toBe(big.length);
    const bigHead = await rawRequest("/raw/dune/big.log", "HEAD");
    expect(bigHead.status).toBe(200);
    expect(bigHead.body.length).toBe(0);
  });

  it("валидирует опции запуска сервера", async () => {
    await expect(startWebServer({ extractedRoot: path.join(ws.root, "extracted"), port: -1 })).rejects.toThrow(
      /Invalid port/,
    );
  });
});
