# HardwareTrace (Этап 9.5)

Версионируемый формат трассы железа для детерминированного сравнения встроенного эмулятора
и dev-оракула (Этап 9.6). Схема и коллектор — `services/extractor/src/core/hardware-trace.ts`
(zod, `schemaVersion: 1`, `format: "hardware-trace"`), экспортируются из
`@ai-gen-reverser/extractor/core/hardware-trace.js`.

## Структура

```jsonc
{
  "schemaVersion": 1,
  "format": "hardware-trace",
  "source": {
    "engine": "ai-gen-reverser" | "genesis-plus-gx",
    "role": "emulator" | "oracle",
    "version": "0.1.0",
    "oracle": { "packageName": "romdev-core-gpgx", "packageVersion": "0.15.3", "wasmSha256": "...", "glueSha256": "...", "libraryVersion": "v1.7.4 162c343", "apiVersion": 1 }
  },
  "rom": { "size": 65536, "sha256": "..." },
  "config": { "frames": 3, "steps": 1234, "cycles": 250000, "cyclesPerFrame": 128006, "region": "ntsc", "audioSampleRate": 44100, "stopReason": "frame-limit", "halted": false },
  "input": {
    "encoding": "genesis-controller-bytes" | "retropad-buttons",
    "controllers": 3,
    "changes": [{ "frame": 0, "values": [0, 0, 0] }, { "frame": 1, "values": [16, 0, 0] }]
  },
  "vdpDeltas": [/* по границе кадра + baseline frame 0 */],
  "soundDeltas": [/* по границе кадра + baseline frame 0 */],
  "ramSnapshots": [/* initial/final или выбранные кадры/шаги */],
  "codeCoverage": { "available": true, "totalInstructions": 1234, "uniqueAddresses": 42, "truncated": false, "entries": [{ "address": 512, "hits": 300 }] },
  "warnings": []
}
```

### VDP-дельта

- `frame`, `step?`;
- `registers?: [{ index, value }]` — только изменённые регистры 0..23 (у оракула отсутствует:
  libretro-ядро не отдаёт регистры VDP);
- `video?` — `{ width, height, displayEnabled, shadowHighlight, h40, v30 }` при изменении режима;
- `dma?` — приращение `{ transfers, fillOps, copyOps, wordsTransferred }`;
- `interrupts?` — приращение `{ vblank, hblank }`;
- `vram: { size, sha256, changedBytes, ranges: [{ offset, length, dataBase64? }], rangesTruncated }`;
- `cram?`/`vsram?`: `{ size, sha256, changedWords, changes: [{ index, value }] }` (только у встроенного эмулятора).

`ranges` — детерминированный diff предыдущего состояния VDP (непрерывные изменённые диапазоны).
`dataBase64` включается опцией `includeVdpDeltaData` (по умолчанию только смещения/длины/хеш);
число диапазонов ограничено `maxVdpDeltaRanges` (по умолчанию 256) с флагом `rangesTruncated`.
Если `dataBase64` присутствует, его декодированная длина обязана равняться `length` (проверяется схемой).

Семантика `frame` в дельтах различается по источнику: у встроенного эмулятора baseline-дельта
`frame: 0` — состояние до выполнения первого кадра, далее `frame: f` — состояние после `f`
завершённых кадров (граница перед кадром с индексом `f`, плюс возможная финальная дельта с тем же
`frame` при остановке посреди кадра; различимо по `step`); у оракула `frame: f` — состояние после
выполнения кадра с индексом `f` (то есть после `f + 1` кадров, дельт ровно `frames`).

### Звуковая дельта

- `bus?`: изменённые поля `z80Reset`, `busRequested`, `busGranted`, `bank`;
- `z80?`, `ym?`, `psg?`: только изменившиеся поля `SoundStateSummary` (на baseline — все поля);
- `audio: { generatedDelta, capturedDelta, pcmFrames, pcmBytes, pcmSha256? }` — PCM-чанк кадра
  (interleaved Int16 LE stereo, 44.1 кГц по умолчанию) с SHA-256 для покадрового сравнения.
  У оракула доступен только `audio` (PCM-чанк кадра).

### Ввод, RAM, покрытие кода

- `input.changes` — только моменты изменения состояния (строго возрастающие `frame`);
  `genesis-controller-bytes` — байты портов 1..3, `retropad-buttons` — маска кнопок RetroPad.
- `ramSnapshots[]`: `{ label?, frame, step?, pc?, size, sha256, ramBase64? }`; `ramBase64`
  (64 КБ work RAM) включается опцией `includeRamData` (по умолчанию `true`), `size`/`sha256`
  проверяются схемой. Встроенный эмулятор по умолчанию снимает `initial` (frame 0, step 0) и
  `final`, либо снимки из `ramSnapshots: [{ atFrame? | atStep?, label? }]`.
- `codeCoverage` — покрытие адресов исполненных инструкций: `totalInstructions` (все шаги),
  `uniqueAddresses`, отсортированные `entries: [{ address, hits }]`, флаг `truncated`
  (`maxCoverageAddresses`, по умолчанию 100000). У оракула `available: false`, `entries: []`.

## API

```ts
import {
  parseHardwareTrace,
  parseHardwareTraceJson,
  stringifyHardwareTrace,
  validateHardwareTrace,
  diffByteArrays,
  buildHardwareTrace,
  HardwareTraceCollector,
  HardwareTraceValidationError,
} from "@ai-gen-reverser/extractor/core/hardware-trace.js";
import { runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";

const result = runM68kEmulator(rom, {
  exceptionMode: "vector",
  maxFrames: 60,
  traceLimit: 0,
  hardwareTrace: {
    includeVdpDeltaData: true,
    ramSnapshots: [{ atFrame: 0, label: "boot" }, { atFrame: 59, label: "end" }],
  },
});
const trace = result.hardwareTrace!;
const text = stringifyHardwareTrace(trace);
```

- `validateHardwareTrace` возвращает `{ success, trace }` / `{ success: false, errors }`;
  `parseHardwareTrace*` бросают `HardwareTraceValidationError`.
- `diffByteArrays(previous, current, { maxRanges?, includeData? })` — общий детерминированный
  diff VRAM (используется встроенным эмулятором и оракулом).
- `runM68kEmulator` принимает `hardwareTrace?: boolean | HardwareTraceOptions`; при включении
  форсируется захват PCM (для `pcmSha256` кадровых чанков), а поле `audio` результата
  по-прежнему зависит только от `captureAudio`.
- `EmulatorStateTool`/`emulate_m68k` принимает `hardwareTrace: true`.
- `runOracle` принимает `captureHardwareTrace?: boolean | { ramSnapshotFrames?, includeRamData?, includeVdpDeltaData?, maxVdpDeltaRanges? }`;
  трасса оракула содержит VRAM-дельты, RAM-снимки, аудио-чанки и ввод (без регистров VDP,
  Z80/YM/PSG-состояния и покрытия кода — libretro их не отдаёт) и всегда валидна той же схемой.

## CLI

```bash
node dist/index.js hardware-trace <rom> [frames] [output.json] \
  [--region ntsc|pal] [--steps n] [--snapshot a,b] [--vdp-data] [--no-ram-data]
node dist/index.js oracle <rom> [frames] [--trace] [--output extracted/<game>/oracle.json]
```

`hardware-trace` пишет JSON только внутри `workspace/extracted/` (path-guard), печатает сводку
дельт/снимков/покрытия; `oracle --trace` прикладывает `hardwareTrace` к результату оракула.

## Ограничения

- Трассы детерминированы (нет времени/случайности), но не являются такт-точной записью шины:
  дельты снимаются на границах кадров и в конце прогона; промежуточные записи внутри кадра
  видны только в итоговом состоянии VDP/звука и покрытии адресов инструкций.
- Реконструкция VRAM по `dataBase64` диапазонов возможна только при `includeVdpDeltaData=true`
  и без усечения `rangesTruncated`.
- Оракул не предоставляет регистры VDP/CRAM/VSRAM, состояние Z80/YM2612/PSG и исполненные PC;
  дифференциальный стенд Этапа 9.6 сравнивает доступные секции и PCM/RAM/VRAM-хеши.
- `HardwareTrace` — dev/диагностический артефакт Extractor; в RemakePack/BasePack/Runtime не
  попадает и не коммитится (локальные трассы кладутся в gitignored `workspace/traces/` или
  `workspace/extracted/`).
