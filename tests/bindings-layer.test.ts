// Этап 13.2: слой bindings — подмена отображения и звука при сохранении оригинальной логики.
// Проверяет контракт RemakePack.bindings, резолвер представления, сборку Base+Project,
// headless-рантайм (логика/снимки/события неизменны, картинка/звук подменены) и
// замещение палитры VDP точной копии без изменения состояния/CRAM.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  buildBasePackFromRemakePack,
  parseBasePack,
  validateBasePack,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  createProjectForBase,
  parseProject,
  projectBindingsLayerSchema,
  sealProject,
  type Project,
} from "@ai-gen-reverser/contracts/project.js";
import {
  parseRemakePack,
  REMAKE_BINDING_KINDS,
  remakeBindingSchema,
  validateRemakePack,
  type RemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { parseSoundBankJson } from "@ai-gen-reverser/contracts/sound-bank.js";
import {
  RemakeAssemblyError,
  assembleRemakePack,
} from "@ai-gen-reverser/builder/remake-assemble.js";
import {
  PresentationBindings,
  createPresentationBindings,
  resolveLevelPaletteOverride,
} from "@ai-gen-reverser/runtime/remake/presentation-bindings.js";
import { renderLevelFrame } from "@ai-gen-reverser/runtime/remake/level-renderer.js";
import { renderVdpFrame } from "@ai-gen-reverser/runtime/core/vdp.js";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { loadNativeCoreWasm } from "@ai-gen-reverser/runtime/core/native-core-wasm.js";
import { NativeCoreSession } from "@ai-gen-reverser/runtime/core/native-core-session.js";
import { runNativeHeadless } from "@ai-gen-reverser/runtime/remake/native-headless.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { startHeadlessRemake } from "./helpers/headless-remake.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

function withBindings(fixture: ReturnType<typeof buildSyntheticRemakeFixture>, bindings: unknown[]): RemakePack {
  return parseRemakePack({ ...fixture.pack, bindings });
}

function layer(id: string, kind: string, changes: unknown[], extra: Record<string, unknown> = {}) {
  return {
    id,
    kind,
    name: `Layer ${id}`,
    version: "1.0.0",
    provenance: { source: "manual", tool: "test" },
    changes,
    ...extra,
  };
}

function makeProject(base: BasePack, layers: unknown[]): Project {
  return sealProject(
    createProjectForBase(base, {
      id: "project-13-2",
      name: "Bindings Project",
      provenance: { source: "manual", tool: "test", baseContentHash: base.contentHash },
      layers,
    }),
  );
}

describe("Этап 13.2: контракт bindings в Remake Pack и Project", () => {
  it("принимает поддерживаемые виды привязок и сериализует round-trip", () => {
    expect([...REMAKE_BINDING_KINDS]).toEqual(["entity", "sprite", "scene", "palette", "sound"]);
    const fixture = buildSyntheticRemakeFixture();
    const bindings = [
      { id: "binding:player-sprite", kind: "entity", targetId: "entity:missile", sourceId: "sprite:explosion" },
      { id: "binding:sprite-swap", kind: "sprite", targetId: "sprite:missile", sourceId: "sprite:explosion" },
      { id: "binding:title-scene", kind: "scene", targetId: "scene:title", sourceId: "scene:mission" },
      { id: "binding:title-palette", kind: "palette", targetId: "palette:title", sourceId: "palette:title" },
      { id: "binding:vdp-palette", kind: "palette", targetId: "palette:vdp", sourceId: "palette:title" },
      { id: "binding:music", kind: "sound", targetId: "track:mainTheme", sourceId: "track:mainTheme" },
      { id: "binding:sfx", kind: "sound", targetId: "sfx:titleCue", sourceId: "sfx:missionSelect" },
    ];
    const pack = withBindings(fixture, bindings);
    expect(pack.bindings).toHaveLength(bindings.length);
    expect(parseRemakePack(JSON.parse(JSON.stringify(pack))).bindings).toEqual(pack.bindings);
    for (const binding of bindings) {
      expect(remakeBindingSchema.safeParse(binding).success).toBe(true);
    }
    // Пакет без bindings не получает лишнего поля (обратная совместимость JSON).
    expect("bindings" in fixture.pack).toBe(false);
  });

  it("отклоняет неизвестные ссылки, дубли ID и неверные префиксы", () => {
    const fixture = buildSyntheticRemakeFixture();
    const bad = [
      [{ id: "binding:bad", kind: "entity", targetId: "entity:missile", sourceId: "sprite:nope" }, /sprite 'nope'/],
      [{ id: "binding:bad", kind: "sprite", targetId: "sprite:nope", sourceId: "sprite:missile" }, /sprite 'nope'/],
      [{ id: "binding:bad", kind: "scene", targetId: "scene:title", sourceId: "scene:nope" }, /scene 'nope'/],
      [{ id: "binding:bad", kind: "palette", targetId: "palette:title", sourceId: "palette:nope" }, /palette 'nope'/],
      [{ id: "binding:bad", kind: "palette", targetId: "palette:nope", sourceId: "palette:title" }, /palette 'nope'/],
      [{ id: "binding:bad", kind: "sound", targetId: "track:mainTheme", sourceId: "track:nope" }, /sound binding/],
      [{ id: "binding:bad", kind: "sound", targetId: "sfx:titleCue", sourceId: "sfx:nope" }, /sound binding/],
      [{ id: "binding:bad", kind: "sound", targetId: "track:mainTheme", sourceId: "sfx:titleCue" }, /sound binding/],
      [{ id: "binding:bad", kind: "entity", targetId: "scene:title", sourceId: "sprite:missile" }, /entity binding/],
    ] as const;
    for (const [binding, pattern] of bad) {
      const result = validateRemakePack({ ...fixture.pack, bindings: [binding] });
      expect(result.success, String(pattern)).toBe(false);
      if (!result.success) expect(result.errors.join("\n")).toMatch(pattern);
    }
    const duplicate = validateRemakePack({
      ...fixture.pack,
      bindings: [
        { id: "binding:dup", kind: "sprite", targetId: "sprite:missile", sourceId: "sprite:explosion" },
        { id: "binding:dup", kind: "sprite", targetId: "sprite:explosion", sourceId: "sprite:missile" },
      ],
    });
    expect(duplicate.success).toBe(false);
    if (!duplicate.success) expect(duplicate.errors.join("\n")).toMatch(/duplicate binding id/);
  });

  it("Project bindings layer принимает palette и допустимые виды", () => {
    const parsed = projectBindingsLayerSchema.parse({
      ...layer("layer:bindings", "bindings", [
        {
          id: "change:palette",
          op: "set",
          targetId: "binding:arena-palette",
          binding: { kind: "palette", targetId: "palette:level_arena", sourceId: "palette:title" },
        },
      ]),
      contentHash: "a".repeat(64),
    });
    expect(parsed.kind).toBe("bindings");
    expect(parsed.changes[0]).toMatchObject({ binding: { kind: "palette" } });
  });
});

describe("Этап 13.2: резолвер PresentationBindings", () => {
  const baseFixture = buildSyntheticRemakeFixture();
  const fixture = {
    ...baseFixture,
    pack: parseRemakePack({
      ...baseFixture.pack,
      palettes: [
        ...baseFixture.pack.palettes,
        { id: "level_arena", lines: baseFixture.level.paletteLines },
      ],
      audio: {
        ...baseFixture.pack.audio,
        tracks: [
          ...baseFixture.pack.audio.tracks,
          {
            id: "altTheme",
            title: "Alt Theme",
            asset: "assets/sounds/main_theme.mid",
            format: "midi",
            durationSeconds: 1,
          },
        ],
      },
    }),
  };
  const bindings = withBindings(fixture, [
    { id: "binding:type", kind: "entity", targetId: "entity:missile", sourceId: "sprite:explosion" },
    { id: "binding:instance", kind: "entity", targetId: "entity:player", sourceId: "sprite:missile" },
    { id: "binding:sprite-chain", kind: "sprite", targetId: "sprite:explosion", sourceId: "sprite:missile" },
    { id: "binding:scene", kind: "scene", targetId: "scene:title", sourceId: "scene:mission" },
    { id: "binding:palette", kind: "palette", targetId: "palette:level_arena", sourceId: "palette:title" },
    { id: "binding:vdp", kind: "palette", targetId: "palette:vdp", sourceId: "palette:level_arena" },
    { id: "binding:track", kind: "sound", targetId: "track:mainTheme", sourceId: "track:altTheme" },
    { id: "binding:sfx", kind: "sound", targetId: "sfx:titleCue", sourceId: "sfx:missionSelect" },
  ]).bindings;

  it("резолвит entity по instance id раньше type и применяет sprite-цепочку", () => {
    const presentation = createPresentationBindings(bindings);
    expect(presentation.resolveEntitySprite({ id: "player", type: "missile", sprite: "missile" })).toBe("missile");
    expect(presentation.resolveEntitySprite({ id: "raider-1", type: "missile", sprite: "missile" })).toBe("missile");
    expect(presentation.resolveEntitySprite({ id: "enemy", type: "raider", sprite: "explosion" })).toBe("missile");
    expect(presentation.resolveEntitySprite({ id: "nobody", sprite: "explosion" })).toBe("missile");
    expect(presentation.summary()).toEqual({ entity: 2, sprite: 1, scene: 1, palette: 2, sound: 2 });
  });

  it("цепочки scene/palette/track/sfx, целевая палитра уровня и VDP", () => {
    const presentation = new PresentationBindings(bindings);
    expect(presentation.resolveSceneId("title")).toBe("mission");
    expect(presentation.resolveSceneId("mission")).toBe("mission");
    expect(presentation.resolveTrackId("mainTheme")).toBe("altTheme");
    expect(presentation.resolveSfxId("titleCue")).toBe("missionSelect");
    const paletteLines = presentation.resolvePaletteLines(fixture.pack, "level_arena");
    expect(paletteLines).toEqual(fixture.pack.palettes.find((palette) => palette.id === "title")!.lines);
    // palette:vdp -> palette:level_arena -> palette:title
    expect(presentation.resolveVdpPaletteLines(fixture.pack)).toEqual(
      fixture.pack.palettes.find((palette) => palette.id === "title")!.lines,
    );
    expect(
      resolveLevelPaletteOverride(presentation, fixture.pack, {
        sceneId: "mission",
        scenePaletteId: "title",
        levelId: "arena",
      }),
    ).toEqual(fixture.pack.palettes.find((palette) => palette.id === "title")!.lines);
    expect(presentation.warningsList()).toEqual([]);
  });

  it("обходит циклы с предупреждением и игнорирует некорректные привязки", () => {
    const presentation = new PresentationBindings([
      { id: "binding:a", kind: "sprite", targetId: "sprite:a", sourceId: "sprite:b" },
      { id: "binding:b", kind: "sprite", targetId: "sprite:b", sourceId: "sprite:a" },
      { id: "binding:bad", kind: "entity", targetId: "entity:x", sourceId: "palette:title" },
    ]);
    expect(presentation.resolveSpriteId("a")).toBe("a");
    expect(presentation.resolveSpriteId("other")).toBe("other");
    const warnings = presentation.warningsList();
    expect(warnings.some((warning) => warning.includes("entity binding requires"))).toBe(true);
    expect(warnings.some((warning) => warning.includes("cycle"))).toBe(true);
  });

  it("renderLevelFrame с paletteLines меняет цвета, не меняя геометрию/тайлы", () => {
    const original = renderLevelFrame(fixture.level, {
      viewport: { width: 320, height: 224 },
      camera: { x: 0, y: 0 },
    });
    const altPalette = fixture.level.paletteLines.map((line) => [...line].reverse());
    const recolored = renderLevelFrame(fixture.level, {
      viewport: { width: 320, height: 224 },
      camera: { x: 0, y: 0 },
      paletteLines: altPalette,
    });
    expect(recolored.width).toBe(original.width);
    expect(recolored.height).toBe(original.height);
    expect(Buffer.from(recolored.data).equals(Buffer.from(original.data))).toBe(false);
  });
});

describe("Этап 13.2: сборка Base + Project и проекция bindings в Remake Pack", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;

  function writeBase(): { base: BasePack; baseDir: string } {
    const rawFixture = buildSyntheticRemakeFixture();
    const fixture = {
      ...rawFixture,
      pack: parseRemakePack({
        ...rawFixture.pack,
        palettes: [
          ...rawFixture.pack.palettes,
          { id: "level_arena", lines: rawFixture.level.paletteLines },
        ],
      }),
    };
    const baseDir = path.join(ws.root, "base-bindings");
    for (const [relPath, bytes] of fixture.assets) {
      const abs = path.join(baseDir, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, bytes);
    }
    const base = buildBasePackFromRemakePack(fixture.pack);
    return { base, baseDir };
  }

  beforeEach(() => {
    ws = makeTmpWorkspace();
  });

  afterEach(() => {
    ws.cleanup();
  });

  it("переносит действующие bindings из Project в pack.bindings, metadata-only остаётся в markup", () => {
    const { base, baseDir } = writeBase();
    const project = makeProject(base, [
      layer("layer:bindings", "bindings", [
        {
          id: "change:player",
          op: "set",
          targetId: "binding:player-sprite",
          binding: {
            kind: "entity",
            targetId: "entity:missile",
            sourceId: "sprite:explosion",
            description: "player uses explosion",
          },
        },
        {
          id: "change:palette",
          op: "set",
          targetId: "binding:arena-palette",
          binding: { kind: "palette", targetId: "palette:level_arena", sourceId: "palette:title" },
        },
        {
          id: "change:sfx",
          op: "set",
          targetId: "binding:sfx",
          binding: { kind: "sound", targetId: "sfx:titleCue", sourceId: "sfx:missionSelect" },
        },
        {
          id: "change:memory",
          op: "set",
          targetId: "binding:memory",
          binding: { kind: "memory", targetId: "entity:missile", address: "0xFF0010" },
        },
        {
          id: "change:scene-meta",
          op: "set",
          targetId: "binding:scene-meta",
          binding: { kind: "scene", targetId: "scene:title" },
        },
      ]),
    ]);
    const assembled = assembleRemakePack({ base, project, baseDirAbs: baseDir });
    expect(assembled.pack.bindings).toEqual([
      {
        id: "binding:player-sprite",
        kind: "entity",
        targetId: "entity:missile",
        sourceId: "sprite:explosion",
        description: "player uses explosion",
      },
      { id: "binding:arena-palette", kind: "palette", targetId: "palette:level_arena", sourceId: "palette:title" },
      { id: "binding:sfx", kind: "sound", targetId: "sfx:titleCue", sourceId: "sfx:missionSelect" },
    ]);
    expect(assembled.report.markup.bindings.map((binding) => binding.id)).toEqual([
      "binding:player-sprite",
      "binding:arena-palette",
      "binding:sfx",
      "binding:memory",
      "binding:scene-meta",
    ]);
    // Base Pack неизменяем: его remake.bindings пуст, markup не содержит проектных привязок.
    expect(base.remake.bindings).toBeUndefined();
    expect(base.markup.bindings).toHaveLength(0);
    expect(parseRemakePack(JSON.parse(JSON.stringify(assembled.pack))).bindings).toEqual(assembled.pack.bindings);
  });

  it("удаление привязки слоем и отклонение неизвестных ссылок", () => {
    const { base, baseDir } = writeBase();
    const project = makeProject(base, [
      layer("layer:bindings", "bindings", [
        {
          id: "change:set",
          op: "set",
          targetId: "binding:temp",
          binding: { kind: "sprite", targetId: "sprite:missile", sourceId: "sprite:explosion" },
        },
        { id: "change:remove", op: "remove", targetId: "binding:temp" },
      ]),
    ]);
    const assembled = assembleRemakePack({ base, project, baseDirAbs: baseDir });
    expect(assembled.pack.bindings).toBeUndefined();
    expect(assembled.report.markup.bindings).toEqual([]);

    for (const binding of [
      { kind: "entity", targetId: "entity:missile", sourceId: "sprite:nope" },
      { kind: "sprite", targetId: "sprite:missile", sourceId: "sprite:nope" },
      { kind: "scene", targetId: "scene:title", sourceId: "scene:nope" },
      { kind: "palette", targetId: "palette:level_arena", sourceId: "palette:nope" },
      { kind: "sound", targetId: "track:mainTheme", sourceId: "track:nope" },
      { kind: "sound", targetId: "sfx:titleCue", sourceId: "track:mainTheme" },
    ]) {
      const badProject = makeProject(base, [
        layer("layer:bindings", "bindings", [
          { id: "change:bad", op: "set", targetId: "binding:bad", binding },
        ]),
      ]);
      expect(() => assembleRemakePack({ base, project: badProject, baseDirAbs: baseDir })).toThrow(
        RemakeAssemblyError,
      );
    }
  });

  it("Base Pack из Remake Pack с bindings переносит их в markup.bindings (с валидацией)", () => {
    const fixture = buildSyntheticRemakeFixture();
    const pack = withBindings(fixture, [
      { id: "binding:player-sprite", kind: "entity", targetId: "entity:missile", sourceId: "sprite:explosion" },
      { id: "binding:vdp", kind: "palette", targetId: "palette:vdp", sourceId: "palette:title" },
    ]);
    const base = buildBasePackFromRemakePack(pack, {
      markupExtras: { entities: [{ id: "entity:missile", name: "Missile", kind: "player" }] },
    });
    expect(base.markup.bindings.map((binding) => binding.id)).toEqual(["binding:player-sprite", "binding:vdp"]);
    expect(base.markup.bindings[1]!.targetId).toBe("palette:vdp");
    expect(validateBasePack(JSON.parse(JSON.stringify(base))).success).toBe(true);
    const parsed = parseBasePack(JSON.parse(JSON.stringify(base)));
    expect(parsed.remake.bindings).toEqual(pack.bindings);
    // Явный options.markup не смешивается с remake.bindings.
    const explicit = buildBasePackFromRemakePack(pack, {
      markup: { entities: [], functions: [], bindings: [], hooks: [], events: [] },
    });
    expect(explicit.markup.bindings).toEqual([]);
  });

  it("Project с bindings проходит parseProject и сохраняет слой", () => {
    const { base } = writeBase();
    const project = makeProject(base, [
      layer("layer:bindings", "bindings", [
        {
          id: "change:sprite",
          op: "set",
          targetId: "binding:sprite",
          binding: { kind: "sprite", targetId: "sprite:missile", sourceId: "sprite:explosion" },
        },
      ]),
    ]);
    const roundTrip = parseProject(JSON.parse(JSON.stringify(project)));
    expect(roundTrip.layers[0]!.kind).toBe("bindings");
    expect((roundTrip.layers[0] as { changes: unknown[] }).changes).toHaveLength(1);
  });
});

describe("Этап 13.2: Runtime — подмена отображения/звука без изменения логики", () => {
  function buildBoundBundle() {
    const fixture = buildSyntheticRemakeFixture();
    // Второй музыкальный трек в SoundBank (тот же MIDI-ассет) для проверки подмены звука.
    const bankUrl = fixture.assetDataUrls["assets/sounds/sound_bank.json"]!;
    const bankBase64 = bankUrl.slice(bankUrl.indexOf(",") + 1);
    const bank = JSON.parse(Buffer.from(bankBase64, "base64").toString("utf-8")) as {
      songs: Array<Record<string, unknown>>;
    };
    const mainSong = bank.songs.find((song) => song.id === "mainTheme")!;
    bank.songs.push({ ...mainSong, id: "altTheme", title: "Alt Theme" });
    parseSoundBankJson(JSON.stringify(bank));
    const assets = {
      ...fixture.assetDataUrls,
      "assets/sounds/sound_bank.json": `data:application/json;base64,${Buffer.from(
        JSON.stringify(bank),
      ).toString("base64")}`,
    };
    const levelPalette = fixture.level.paletteLines.map((line) => line.slice());
    const altPalette = levelPalette.map((line) => [...line].reverse());
    const pack = parseRemakePack({
      ...fixture.pack,
      palettes: [
        ...fixture.pack.palettes,
        { id: "level_arena", lines: levelPalette },
        { id: "alt_arena", lines: altPalette },
      ],
      audio: {
        ...fixture.pack.audio,
        tracks: [
          ...fixture.pack.audio.tracks,
          {
            id: "altTheme",
            title: "Alt Theme",
            asset: "assets/sounds/main_theme.mid",
            format: "midi",
            durationSeconds: 1,
          },
        ],
      },
      bindings: [
        { id: "binding:player", kind: "entity", targetId: "entity:missile", sourceId: "sprite:explosion" },
        { id: "binding:arena-palette", kind: "palette", targetId: "palette:level_arena", sourceId: "palette:alt_arena" },
        { id: "binding:music", kind: "sound", targetId: "track:mainTheme", sourceId: "track:altTheme" },
        { id: "binding:sfx", kind: "sound", targetId: "sfx:titleCue", sourceId: "sfx:missionSelect" },
      ],
    });
    return { pack, assets };
  }

  it("headless: снимки/события/шаги совпадают с базой, скриншоты уровня/победы и музыка подменены", async () => {
    const fixture = buildSyntheticRemakeFixture();
    const baseline = await startHeadlessRemake({
      bundle: { pack: fixture.pack, assets: fixture.assetDataUrls },
      search: "?demo=1",
    });
    const boundBundle = buildBoundBundle();
    const bound = await startHeadlessRemake({
      bundle: boundBundle,
      search: "?demo=1",
    });
    expect(baseline.getError()).toBe("");
    expect(bound.getError()).toBe("");

    const baseRun = baseline.runUntilTerminal();
    const boundRun = bound.runUntilTerminal();
    expect(boundRun.reachedTerminal).toBe(baseRun.reachedTerminal);
    expect(boundRun.fixedSteps).toBe(baseRun.fixedSteps);
    expect(boundRun.finalSnapshot).toEqual(baseRun.finalSnapshot);
    expect(boundRun.events).toEqual(baseRun.events);
    expect(boundRun.traceFrames).toEqual(baseRun.traceFrames);
    expect(boundRun.frames.map((item) => item.snapshot)).toEqual(baseRun.frames.map((item) => item.snapshot));

    // Заголовочный фон/меню (без сущностей и палитровых переопределений) совпадают.
    const shot = (run: typeof baseRun, phase: string) =>
      run.screenshots.find((entry) => entry.phase === phase)!.hash;
    expect(shot(boundRun, "title")).toBe(shot(baseRun, "title"));
    expect(shot(boundRun, "menu")).toBe(shot(baseRun, "menu"));
    // Уровень/победа: спрайт игрока заменён + палитра уровня заменена.
    expect(shot(boundRun, "level")).not.toBe(shot(baseRun, "level"));
    expect(shot(boundRun, "victory")).not.toBe(shot(baseRun, "victory"));

    // Звук подменён: события логики по-прежнему mainTheme/titleCue, но движок играет altTheme/missionSelect.
    const baseAudio = baseline.debug().getAudioState() as { musicSongId: string | null; activeSfx?: string[] };
    const boundAudio = bound.debug().getAudioState() as { musicSongId: string | null; activeSfx?: string[] };
    expect(baseAudio.musicSongId).toBe("mainTheme");
    expect(boundAudio.musicSongId).toBe("altTheme");
    expect((bound.debug().getBindingsState?.() as { summary: Record<string, number> }).summary).toEqual({
      entity: 1,
      sprite: 0,
      scene: 0,
      palette: 1,
      sound: 2,
    });
    expect((baseline.debug().getBindingsState?.() as { summary: Record<string, number> }).summary).toEqual({
      entity: 0,
      sprite: 0,
      scene: 0,
      palette: 0,
      sound: 0,
    });
    expect((bound.debug().getBindingsState?.() as { warnings: string[] }).warnings).toEqual([]);
    baseline.dispose();
    bound.dispose();
  }, 30_000);

  it("scene binding подменяет отображаемую сцену без изменения фазы/состояния", async () => {
    const fixture = buildSyntheticRemakeFixture();
    const pack = parseRemakePack({
      ...fixture.pack,
      bindings: [{ id: "binding:title", kind: "scene", targetId: "scene:title", sourceId: "scene:mission" }],
    });
    const bound = await startHeadlessRemake({
      bundle: { pack, assets: fixture.assetDataUrls },
      search: "?demo=1",
    });
    bound.tick();
    expect(bound.getSnapshot().phase).toBe("title");
    const status = bound.getStatus();
    expect(status).toContain("Phase: title");
    // Сцена mission без background — экран чёрный, а не заголовочный PNG.
    const titleHash = bound.screenshotHash();
    expect(titleHash).not.toBe("76df83094da6eb90");
    bound.dispose();
  }, 30_000);
});

describe("Этап 13.2: точная копия — палитра VDP на рендере без изменения логики", () => {
  function buildScreenRom(): Buffer {
    const rom = Buffer.alloc(0x1000);
    rom.writeUInt32BE(0x00fffffc, 0);
    rom.writeUInt32BE(0x00000200, 4);
    const words = [
      0x46fc, 0x2000,
      0x33fc, 0x8004, 0x00c0, 0x0004,
      0x33fc, 0x8104, 0x00c0, 0x0004,
      0x33fc, 0x8c81, 0x00c0, 0x0004,
      0x33fc, 0x8700, 0x00c0, 0x0004,
      0x33fc, 0x8407, 0x00c0, 0x0004,
      0x33fc, 0x8f02, 0x00c0, 0x0004,
      0x23fc, 0xc000, 0x0000, 0x00c0, 0x0004,
      0x33fc, 0x000e, 0x00c0, 0x0000,
      0x33fc, 0x8144, 0x00c0, 0x0004,
      0x60fe,
    ];
    for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i]! & 0xffff, 0x200 + i * 2);
    return rom;
  }

  it("paletteOverride меняет пиксели кадра, но не PC/SR/такты/CRAM", () => {
    const rom = new Uint8Array(buildScreenRom());
    const compiled = compileLinkedCore(rom, { discoverRamCode: false });
    const wasm = compiled.wasm;
    const baseline = new NativeCoreSession(rom, loadNativeCoreWasm(wasm));
    const recolored = new NativeCoreSession(rom, loadNativeCoreWasm(wasm), {
      paletteOverride: [["#00ff00"]],
    });
    const baseFrame = baseline.runFrame(0);
    const altFrame = recolored.runFrame(0);
    expect(altFrame.halted).toBe(baseFrame.halted);
    expect(recolored.stateSnapshot()).toEqual(baseline.stateSnapshot());
    expect(Array.from(recolored.machine.vdp.cram)).toEqual(Array.from(baseline.machine.vdp.cram));
    const basePixels = Buffer.from(baseFrame.rendered.rgba);
    const altPixels = Buffer.from(altFrame.rendered.rgba);
    expect(altPixels.equals(basePixels)).toBe(false);
    // Backdrop был красным (CRAM[0] = 0x000E), с override — зелёный.
    const baseCenter = (112 * baseFrame.rendered.width + 160) * 4;
    const altCenter = (112 * altFrame.rendered.width + 160) * 4;
    expect(basePixels[baseCenter]).toBeGreaterThan(basePixels[baseCenter + 1]!);
    expect(altPixels[altCenter + 1]).toBeGreaterThan(altPixels[altCenter]!);
    // Исходный VDP-рендер с paletteOverride (без сессии) также поддерживает опцию.
    const direct = renderVdpFrame(baseline.machine.vdp, undefined, {
      colorSpace: "rgb565",
      paletteOverride: [[0]],
    });
    expect(Buffer.from(direct.rgba).equals(basePixels)).toBe(false);
  });

  it("валидирует paletteOverride и поддерживает headless-переопределение палитры", () => {
    const rom = new Uint8Array(buildScreenRom());
    const compiled = compileLinkedCore(rom, { discoverRamCode: false });
    const core = loadNativeCoreWasm(compiled.wasm);
    for (const invalid of [
      [],
      [["#000"]],
      [["#000000"], ["#000000"], ["#000000"], ["#000000"], ["#000000"]],
      [Array.from({ length: 17 }, () => "#000000")],
    ]) {
      expect(() => new NativeCoreSession(rom, core, { paletteOverride: invalid })).toThrow();
    }
    const base = runNativeHeadless({ rom, wasm: compiled.wasm, frames: 2, digest: "all" });
    const alt = runNativeHeadless({
      rom,
      wasm: compiled.wasm,
      frames: 2,
      digest: "all",
      paletteOverride: [["#00ff00"]],
    });
    expect(alt.final!.sha256).not.toBe(base.final!.sha256);
    expect(alt.framesRun).toBe(base.framesRun);
    expect(alt.stopReason).toBe(base.stopReason);
  });
});
