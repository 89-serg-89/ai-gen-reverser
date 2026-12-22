import { describe, it, expect, vi } from "vitest";
import { SharedContextManager } from "@ai-gen-reverser/extractor/core/shared-context.js";
import { MessageBus } from "@ai-gen-reverser/extractor/core/message-bus.js";

describe("SharedContextManager", () => {
  it("сохраняет RomInfo, игру, конфиг и извлечённые ассеты", () => {
    const ctx = new SharedContextManager();
    const info = {
      name: "X",
      copyright: "",
      consoleName: "SEGA",
      domesticName: "X",
      overseasName: "X",
      productType: "",
      region: "U",
      romStart: 0,
      romEnd: 1,
      ramStart: 0,
      ramEnd: 0,
      checksum: 0,
      calculatedChecksum: 0,
      isValid: true,
      fileSize: 2,
      entryPoint: 0,
      initialStackPointer: 0,
      warnings: [],
    };
    ctx.setRomPath("roms/x.gen");
    ctx.setRomInfo(info);
    ctx.setCurrentGame("x");
    ctx.setGameConfig({
      id: "x",
      name: "X",
      romFile: "x.gen",
      soundDriver: "custom",
      knownCompression: [],
    });
    ctx.addExtractedAsset({ type: "graphic", format: "png", path: "a.png", metadata: {} });

    const snapshot = ctx.getContext();
    expect(snapshot.romPath).toBe("roms/x.gen");
    expect(snapshot.romInfo).toEqual(info);
    expect(snapshot.currentGame).toBe("x");
    expect(snapshot.gameConfig?.id).toBe("x");
    expect(snapshot.extractedAssets).toHaveLength(1);

    snapshot.extractedAssets.push({ type: "sound", format: "mid", path: "b.mid", metadata: {} });
    expect(ctx.getExtractedAssets()).toHaveLength(1);

    ctx.reset();
    expect(ctx.getContext().extractedAssets).toEqual([]);
    expect(ctx.getRomInfo()).toBeUndefined();
  });
});

describe("MessageBus", () => {
  it("пишет логи и доставляет сообщения подписчикам", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bus = new MessageBus();
    bus.log("Agent", "info", "hello", { a: 1 });
    bus.log("Agent", "warn", "careful");
    expect(bus.getLogs()).toHaveLength(2);
    expect(bus.getLogs()[0].message).toBe("hello");

    const received: string[] = [];
    const listener = (msg: { content: string }) => received.push(msg.content);
    bus.subscribe("test", listener);
    bus.publish("test", { role: "user", content: "ping" });
    bus.publish("other", { role: "user", content: "ignored" });
    expect(received).toEqual(["ping"]);

    bus.clear();
    expect(bus.getLogs()).toHaveLength(0);
    vi.restoreAllMocks();
  });
});
