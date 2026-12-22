// Этап 7.7: golden-метаданные синтетического вертикального среза (только хэши/длины,
// без байтов реальных ROM/ассетов). Изменение поведения рантайма/рендера требует
// осознанного обновления этих значений.

export const SYNTHETIC_REMAKE_GOLDEN = {
  traceHash: "a7f6175c175a4929",
  steps: 58,
  packJsonBytes: 3313,
  totalAssetBytes: 29303,
  eventSummary: {
    "defeated:raider-1:enemy": 1,
    "defeated:raider-2:enemy": 1,
    "music:mainTheme": 3,
    "phase:boot>title": 1,
    "phase:level>victory": 1,
    "phase:menu>level": 1,
    "phase:title>menu": 1,
    "sfx:missionSelect": 1,
    "sfx:titleCue": 1,
    "shot:player": 5,
    "victory:defeatEnemies": 1,
  },
  screenshots: [
    { tick: 1, phase: "title", hash: "76df83094da6eb90" },
    { tick: 3, phase: "menu", hash: "4b1e954409a92717" },
    { tick: 5, phase: "level", hash: "0b8c23cb9762b708" },
    { tick: 58, phase: "victory", hash: "750ebf2d471ab6a3" },
  ],
} as const;
