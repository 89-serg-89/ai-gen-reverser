# Sega Genesis Sound Drivers (GEMS / SMPS / custom)

This document is the reference used by `SoundDriverDetectorTool` and by future
sound-extraction steps (Stage 4). It describes how a Z80 sound driver is stored
in a Genesis ROM, how to locate it statically, and how to distinguish drivers.

## 1. Static ROM vs. runtime Z80 RAM

A `.gen` ROM file does **not** contain a dump of Z80 RAM. At boot, the 68000
copies a Z80 program image from ROM into Z80 RAM (`0xA00000`-`0xA01FFF`,
8 KB, 68k window) and then releases the Z80 from reset.

Therefore "analyzing Z80 RAM `0xA00000`-`0xA02000`" in a static ROM means:

1. Find the Z80 driver image in the 68k ROM address space (`0x000000`-`0x3FFFFF`).
2. Extract `size` bytes (at most `0x2000`, the size of Z80 RAM).
3. Analyze that image as Z80 code / data.

The exact location and size are game-specific and belong in
`workspace/games-configs/<game>.json`.

Uncompressed driver (Dune):

```json
{
  "soundDriver": "GEMS",
  "sounds": {
    "z80Driver": { "address": "0x002952", "size": 6282 }
  }
}
```

Kosinski-compressed driver (Sonic 1 SMPS 68k DAC driver):

```json
{
  "soundDriver": "SMPS",
  "sounds": {
    "z80Driver": { "address": "0x072E7C", "compression": "kosinski" }
  }
}
```

`address` is a file offset in the ROM, **not** the Z80 RAM address `0xA00000`.
`size` is the size of the **Z80 image after decompression** (`0x20..0x2000`, must fit
into 8 KB Z80 RAM). For a compressed driver the stream occupies fewer bytes in ROM
(`romSize` in `driver.json`), and `size` additionally bounds the compressed input
window and the decompressed output: if the stream or image does not fit into `size`,
the compressed attempt is rejected. `compression: "kosinski"` makes decoding strict;
without `compression`, heuristic Kosinski probing runs only when `size` is omitted
(an explicit `size` without `compression` means a raw image).

## 2. Z80 memory map (runtime)

| Z80 address    | Description                                              |
| -------------- | -------------------------------------------------------- |
| `0x0000-0x1FFF`| Z80 RAM (8 KB); driver code, variables, stack            |
| `0x4000`       | YM2612 port 0 address register                           |
| `0x4001`       | YM2612 port 0 data register                              |
| `0x4002`       | YM2612 port 1 address register (usually DAC / ch6 FM)   |
| `0x4003`       | YM2612 port 1 data register                              |
| `0x6000`       | Z80 bank register (9-битный сдвиговый: каждая запись сдвигает бит 0 данных в bit 8; 32 KB ROM window at `0x8000`) |
| `0x7F11`       | SN76489 PSG write (3 square channels + noise)            |
| `0x8000-0xFFFF`| Banked 32 KB window into 68k ROM                         |

68k-side control registers:

| 68k address  | Description                                                        |
| ------------ | ------------------------------------------------------------------ |
| `0xA00000`   | Z80 RAM window (8 KB)                                              |
| `0xA04000`   | YM2612 ports when Z80 is stopped/bus is granted                   |
| `0xA11100`   | Z80 bus request: write `0x0100` to request, poll until bit 8 set; write `0x0000` to release |
| `0xA11200`   | Z80 reset: `0x0000` holds Z80 in reset, `0x0100` releases it      |

A typical 68k load sequence is:

```asm
; 68k: request Z80 bus, release reset, copy driver bytes to 0xA00000, release bus
MOVE.W  #$0100, $A11100
WAIT:   BTST    #8, $A11100
        BEQ     WAIT
MOVE.W  #$0100, $A11200
LEA     driver_start(PC), A0
LEA     $A00000, A1
MOVE.W  #driver_size-1, D0
COPY:   MOVE.B  (A0)+, (A1)+
        DBF     D0, COPY
MOVE.W  #$0000, $A11100
```

Dune (USA) example: the 68k copy routine around `0x1524` copies the Z80 image
`0x2952..0x41DC` (`LEA $2952,A0; LEA $41DC,A1; ... LEA $A00000,A1`) — that is
`0x188A` = 6282 bytes, loaded at Z80 RAM `0x0000`.

## 3. Z80 driver entry signatures

Most Genesis Z80 sound drivers begin with the same prologue:

```
F3          DI
ED 56       IM 1
31 lo hi    LD SP,nn       ; stack pointer near the top of Z80 RAM
C3 lo hi    JP entry       ; jump over the vector/reserved area
```

Dune image at `0x2952`:

```
F3 ED 56 31 20 1B C3 C3 08
DI; IM 1; LD SP,0x1B20; JP 0x08C3
```

Some SMPS drivers (notably the Sonic 1 68k DAC driver stored Kosinski-compressed)
start with several `DI` bytes and `LD SP,nn` without `IM 1` or `JP`. Such a
minimal prologue is accepted **only** for decompressed Kosinski images and only
when there is additional driver evidence (YM2612/PSG port references or an ASCII
`GEMS`/`SMPS` tag); it is never accepted for raw ROM images. Raw images keep the
classic signature requiring `IM 1` or `JP`. The SMPS structural branch also
requires `IM 1` for raw images, allowing a missing `IM 1` only for compressed
images.

Useful hints (heuristics, **not** a guarantee):

- `LD SP` in `0x1B00-0x1BFF` + `IM 1` is typical of **GEMS** drivers
  (Dune uses `SP = 0x1B20`).
- `LD SP` in `0x1F00-0x1FFF` is common in **SMPS** drivers (top-of-RAM stack).
- Some drivers/images contain ASCII tags `GEMS` or `SMPS`; if present, that is
  a strong signature.
- Presence of code references to YM2612 (`0x4000-0x4003`) and PSG (`0x7F11`)
  confirms a sound driver but does not by itself distinguish GEMS from SMPS.

The detector also looks for 68k copy routines referencing `0xA00000`
(`LEA src.l,An ... LEA $A00000,Am`) and derives the image size from the source
and end pointers. For compressed drivers the decoder's `consumedBytes` is the
exact stream length. Heuristic Kosinski probing is bounded by `MAX_DRIVER_SIZE`
(8 KB) of input/output and cached per address during a detection call.
**Limitation:** auto-discovery of a compressed driver requires a 68k
`LEA/MOVEA` reference to the compressed source within ±64 bytes of a `0xA00000`
reference; compressed drivers not referenced that way must be specified via
`sounds.z80Driver.address` (and optionally `compression: "kosinski"`).

## 4. Driver families

### GEMS (Electronic Arts)

- Full-featured music/sound engine used by many EA-published and licensed
  Genesis games (including Dune: The Battle for Arrakis).
- Z80 driver interprets a command/event stream prepared by 68k code; driver
  state lives in Z80 RAM (variables/stack near the top of RAM, e.g. `0x1B20` in
  Dune).
- Music data is split between 68k-side song/track tables and Z80 commands;
  instruments map to YM2612 FM patches (4-operator voices, registers
  `0xB0-0xB6` etc.) and PSG noise/tones.
- Playback/format details are game- and version-specific; the Stage 4 pipeline
  will extract note events from a configured driver image and convert them to
  MIDI (`MidiConverterTool`, implemented in Stage 4.2 for the Dune bank
  format — see section 7).

### SMPS (Sega Music Programming System)

- Sega's standard sound driver used in Sonic and many other first-party games.
- 68k ROM contains headers/sequences and instrument tables; the Z80 driver is
  copied to Z80 RAM and reads data through the banked `0x8000-0xFFFF` window
  (bank register `0x6000`).
- Typical pieces: song header (channel pointers, tempo/speed), channel
  sequences (notes, durations, modulation, jumps/loops), FM/PSG/DAC instrument
  definitions.
- Exact header layout differs between SMPS versions (SMPS 68k, SMPS Z80, Sonic
  variants); always validate against the specific ROM and record addresses in
  the game config.

### Custom

Any driver whose signatures do not match GEMS/SMPS, or whose game config
explicitly says `"soundDriver": "custom"`. Structural Z80 entry + YM2612/PSG
access is reported as `custom` with medium/low confidence; MIDI conversion for
custom drivers requires a dedicated parser.

## 5. YM2612 / PSG quick reference

- YM2612: 6 FM channels + 1 DAC channel (channel 6), 4 operators per channel.
  It has two register ports: port 0 (`0x4000` address / `0x4001` data) is used
  for channels 1-3 and global registers (including key-on/off `0x28` at
  `0x4000`); port 1 (`0x4002` address / `0x4003` data) is used for channels 4-6
  registers and DAC data (channel 6). Always write the address byte first, then
  the data byte, to the matching port.
- SN76489 PSG: writes to `0x7F11`; tone/noise attenuation registers, 4-bit
  volume per channel.
- FM patch format (GEMS/SMPS) is a sequence of YM2612 register writes; keep
  original register values when converting or re-synthesizing.

## 6. Tool behavior (`SoundDriverDetectorTool`, Stage 4.1)

`detect_sound_driver` accepts:

- `romPath` — ROM inside `workspace/`
- `address` (optional, string/number) — explicit image offset in ROM
- `size` (optional) — explicit Z80 image size (`0x20..0x2000`; for compressed
  drivers it bounds both the decompressed image and the compressed input stream)
- `compression` (optional, `"kosinski"`) — explicit compression format of the
  ROM image; without it heuristic Kosinski probing runs only when `size` is omitted
- `driverHint` (optional) — `GEMS` / `SMPS` / `custom` from game config
- `outputPath` (optional) — JSON report inside `workspace/extracted/`

Without `address`, the tool auto-discovers candidates via Z80 entry signatures
and 68k copy references next to `0xA00000`, scores them, and reports:

```json
{
  "driver": "GEMS",
  "confidence": "high",
  "mode": "explicit-address",
  "image": {
    "romAddress": "0x002952",
    "size": 6282,
    "romSize": 6282,
    "compression": null,
    "decompressedSize": null,
    "sizeSource": "explicit",
    "entryOffset": "0x08C3",
    "stackPointer": "0x1B20"
  },
  "hint": "GEMS",
  "hintConflict": false,
  "evidence": ["..."],
  "candidates": [
    {
      "romAddress": "0x002952",
      "size": 6282,
      "romSize": 6282,
      "sizeSource": "explicit",
      "sizeInferred": false,
      "family": "GEMS",
      "confidence": "medium",
      "discoveredBy": ["z80-entry-signature", "m68k-copy-routine"]
    }
  ]
}
```

For a Kosinski-compressed driver `image.size` (and `decompressedSize`) is the
size of the decompressed Z80 image, `image.romSize` is the size of the compressed
stream in ROM, `image.compression` is `"kosinski"`, and `image.sizeSource` is one
of `explicit`, `decoder`, `copy-routine`, `heuristic`, `none`. `sizeInferred` and
the `driver size inferred heuristically` warning are only emitted for
`copy-routine`/`heuristic` sizes, not for the decoder's exact `consumedBytes`.

Confidence levels:

- `high` — ASCII signature or config hint confirmed by ROM structure
- `medium` — structural heuristic (stack layout, YM/PSG access) or config hint
  without conflicting signature
- `low` — weak/custom match or config/ROM conflict

If `driverHint` conflicts with a structurally recognized ROM family
(`GEMS`/`SMPS`), the report returns the structural family in `driver` with
`confidence: "low"`, `hintConflict: true`, and keeps the hint in `hint`; the
hint never overrides the ROM signature. During auto-discovery the hint also
participates in candidate ranking (bonus for a matching family, penalty for a
conflicting one). Driver size inferred from 68k code is marked `sizeInferred`
and noted in `evidence`; an explicit `sounds.z80Driver.size` has priority.

Stage 4.1 scope: detection and JSON report only. MIDI conversion is covered by
Stage 4.2 below.

## 7. Dune GEMS-like music banks and tracks (Stage 4.2)

Dune stores music in self-contained "banks" referenced by the 68k-side sound
init (`0x2DCA0` / `0x2DCF0` in Dune USA). The Z80 driver receives four 24-bit
pointers via command `0x0B`; the third pointer (`[0x0AAB]` in Z80 RAM) is the
song bank used by command `0x10` (load/play song). For the title/menu bank the
pointer is `0x0CF970`; the in-game mission bank is `0x0F6363`.

Bank layout (all offsets are relative to `bankAddress`, little-endian):

```
bankAddress:
  u16 offsetToSongHeader[0]
  u16 offsetToSongHeader[1]
  ...
songHeader (at bankAddress + offsetToSongHeader[songId]):
  u8  trackCount            ; 0 = empty/unused song, max 16
  u16 trackOffset[trackCount]
track stream (at bankAddress + trackOffset[i]):
  bytes ...                 ; event stream (see below)
```

Example for Dune main theme (`bankAddress=0x0CF970`, `songId=0`):
header at `0x0CF98A` has 6 tracks; offsets are `0x39, 0x23A, 0x357, 0x447,
0x655, 0x75B`.

### Track event stream

The driver keeps per-track state: current gate, current event delay, current
instrument, channel volume, a loop stack (the parser does not impose a fixed
depth limit), and the shared 256-byte table state. Tracks are processed tick by
tick in track index order (`track 0, track 1, ...`), so `0x70` writes and `0x71`
reads of the shared table are evaluated in chronological tick order. Parsing rules:

| Byte/range | Meaning |
| --- | --- |
| `0x00..0x5F` | Note event (`driverNote`). Played with the current gate/delay/instrument; MIDI pitch = `driverNote + 12` (driver `0x30` = C4 / MIDI 60). |
| `0x60..0x7F` | Command `0x60 + index` (see table below). |
| `0x80..0xBF` | Base64-VLQ **gate length** in driver ticks. Start and continuation bytes are both `0x80..0xBF`; value = digits of low 6 bits (big-endian base 64), e.g. `86` = 6, `81 80` = 64. The terminating byte is not consumed and must be outside `0x80..0xBF` (typically the following delay token/note). |
| `0xC0..0xFF` | Base64-VLQ **event delay** (ticks until next event). Start and continuation bytes are both `0xC0..0xFF`; e.g. `C6` = 6, `C1 C6` = 70. |

The first 3 bytes of each track often start with a zero-delay token (`c0`)
followed by commands; commands consume the **current delay** unless noted as
immediate.

Commands (`0x60 + index`):

| Index | Byte | Arguments | Meaning |
| --- | --- | --- | --- |
| 0 | `0x60` | — | Stop track (clear active flags; immediate). |
| 1 | `0x61` | `instrument` (u8) | Load instrument record from the patch table (`[0x0AA5]`, 0x27-byte records) and copy into the track voice slot. MIDI: program change. |
| 2 | `0x62` | u8 | SFX/effect trigger. Ignored by MIDI converter. |
| 3 | `0x63` | — | Wait current delay (no other side effect). |
| 4 | `0x64` | `count` (u8) | Loop start; saves stream pointer after the count byte. `0x7F` = infinite loop. Immediate. |
| 5 | `0x65` | — | Loop end: if top count is `0x7F`, jump back forever; else decrement and jump back while non-zero, otherwise drop entry and continue. Immediate. |
| 6 | `0x66` | u8 | Set/clear track flag bit 6 (sustain/effect flag). |
| 7 | `0x67` | u8 | Set/clear track flag bit 7. |
| 8 | `0x68` | `tempoValue` (u8) | Set **global music tempo**. `inc = floor((value + 0x28) * 436 / 256)`; ticks/sec at 60 Hz vblank = `60 * inc / 256`. |
| 9 | `0x69` | u8 | Channel mute/unmute group (ignored by MIDI converter). |
| 10 | `0x6A` | u8 | Channel control/pan byte. Ignored by MIDI converter. |
| 11 | `0x6B` | `songId` (u8) | Trigger song load/change (`0x0BDF`). Ignored by MIDI converter. |
| 12 | `0x6C` | u8, u8 | Pitch/envelope effect parameters (channel effect array `0x0F78`). |
| 13 | `0x6D` | — | Enable 60 Hz effect-clock for this track (`flags bit3`). Used by single-track jingles/SFX, **not supported** by MIDI export (rejected with a clear error). |
| 14 | `0x6E` | u8 | Instrument-specific byte (for slot type 1). |
| 15 | `0x6F` | `lo`, `hi` (i16 LE) | Relative jump: stream pointer += signed 16-bit offset. Immediate. |
| 16 | `0x70` | `index`, `value` | Write `table[index] = value` (`0x1B22 + index` in Z80 RAM). |
| 17 | `0x71` | `index`, `op`, `value`, `jump` (u8) | Conditional forward jump: compare `table[index]` with `value` using `op` (1 `==`, 2 `>=`, 3 `>`, 4 `<=`, 5 `<`, 6 `!=`); if true, pointer += `jump`; otherwise consume the byte. Total 4 argument bytes. Immediate. |
| 18 | `0x72` | `selector`, `value` | Sub-commands: `selector 0..3` = stop/mute/control channels; `selector 4` = global volume `0x15D1`; `selector 5` = current track volume offset `[channel+0x1E]`. MIDI velocity = clamp(global + channel, 1, 127). |

All other commands (`0x73..0x7F`) are no-ops that fall through to the next
event immediately.

### Timing, tempo map, loops and MIDI mapping

- The driver main loop advances track event counters on **music ticks**, not
  vblank frames (unless a track sets the `0x6D` frame-clock flag). Each vblank
  adds `inc` to a 16-bit accumulator and consumes one music tick per 256
  accumulator units. Hence:
  `driverTickSeconds = 256 / (60 * inc)`.
- Tempo (`0x68`) and global volume (`0x72 04`) are global across all tracks;
  the last processed track at the same tick wins. Channel volume (`0x72 05`)
  is per track.
- Gate VLQ sets note duration in ticks; delay VLQ sets time to next event.
  If gate is zero, the driver leaves the note held; converter falls back to
  the current delay (or 1 tick). Note durations are capped to extraction end;
  track stream ends at command `0x60`.
- Infinite loops are expanded until `durationTicks` (default 3072 ticks for
  Dune main theme). The parser has a `maxSteps` safety limit against
  zero-delay loops.

MIDI conversion (`services/extractor/src/core/midi.ts`, `MidiConverterTool`):

- SMF format 1, PPQ = 480, **20 MIDI ticks per driver tick**.
- Tempo meta event `FF 51 03 tt tt tt` with
  `microsecondsPerQuarter = round(102400000 / inc)` at each tempo change.
  (For `value=0x50`: `inc=204`, 501961 µs/quarter ≈ 119.53 BPM, because of
  integer rounding of the driver's 60 Hz accumulator; real-time timing matches
  the driver.)
- One conductor track (title, 4/4, tempo map, EOT at extraction end) + one
  MIDI track per song track. MIDI channels are unique: for up to 15 tracks,
  channel index 9 (10th MIDI channel, percussion) is skipped; a 16-track song
  occupies all 16 MIDI channels so tracks 14 and 15 do not collide.
- Notes: `NoteOn 0x90|ch pitch velocity`, `NoteOff 0x80|ch pitch 0`;
  pitch = `driverNote + 12`; velocity = clamp(global volume + channel volume,
  1, 127).
- Program changes from command `0x61` are emitted as `0xC0|ch instrument`
  (instrument index is kept as-is; YM2612 patch registers are not converted
  to GM instruments or SysEx).
- Polyphonic overlap: each song track is a separate MIDI channel. Notes keep
  their gate length (if gate > delay, notes on the same channel can overlap;
  MIDI channel events are sorted by tick with note-offs before note-ons at the
  same tick). Gate=0 falls back to delay (or 1 tick); notes are capped at the
  extraction end.
- Not supported: `0x6D` 60 Hz frame-clock tracks (single-track jingles/SFX),
  cross-track conditional/table side effects beyond the shared byte table,
  FM patch synthesis/SysEx, PCM/DAC sample extraction.

### Config and CLI (Dune)

```json
{
  "sounds": {
    "music": {
      "mainTheme": {
        "title": "Dune Main Theme",
        "bankAddress": "0x0CF970",
        "songId": 0,
        "durationTicks": 3072
      }
    }
  }
}
```

```bash
node dist/index.js extract-midi "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
# -> workspace/extracted/dune/sounds/main_theme.mid
```

Dune main theme (`0x0CF970`, song 0) yields 6 tracks, 1026 notes, 9 tempo
events, and ~75.43 seconds at default 3072 ticks (NTSC 60 Hz nominal). The
in-game mission bank is at `0x0F6363` (18 multi-track songs + single-track
cues) and can be configured the same way after verifying a song's track
count/duration.

### `MidiConverterTool` (`convert_to_midi`, Stage 4.2)

Arguments: `romPath` (inside workspace), `bankAddress` (hex/number),
`songId`, optional `durationTicks`, optional `title`, optional `outputPath`
(inside `workspace/extracted/`, symlink-checked). Returns
`{ savedPath, midiSize, bankAddress, songId, headerAddress, trackCount,
noteCount, tempoEventCount, durationTicks, durationSeconds, tracks[] }`.

## 8. `SoundHunterAgent` — music discovery and batch extraction (Stage 4.3)

`services/extractor/src/agents/sound-hunter-agent.ts` implements `SoundHunterAgent` (and
`AssetHunterAgent.huntSounds` delegates to it). It turns the Stage 4.2
converter into an agent pipeline:

1. Run `RomInspectorAgent` (unless the same ROM is already in shared context).
2. Resolve the matching `workspace/games-configs/<game>.json` (ignore stale
   configs belonging to another ROM).
3. **Config path (deterministic, no LLM):** if `sounds.music` is present,
   convert every entry through `MidiConverterTool` to
   `extracted/<game>/sounds/<snake_case(key)>.mid`. An optional `trackKey`
   restricts extraction to one track. Register each MIDI as a `sound` /
   `midi` asset in shared context.
4. **LLM fallback:** if `sounds.music` is absent and an LLM provider is
   configured, run `BaseAgent` with `SOUND_HUNTER_SYSTEM_PROMPT` and tools
   `r2` disassembler, raw bytes, `SoundDriverDetectorTool`, `MidiConverterTool`
   and workspace access. The LLM must return only:

   ```json
   {
     "tracks": {
       "mainTheme": {
         "title": "Game Main Theme",
         "bankAddress": "0x0CF970",
         "songId": 0,
         "durationTicks": 3072
       }
     }
   }
   ```

   The answer is validated by `musicTracksConfigSchema` (zod) and every track
   is verified by actually parsing/converting the song with
   `convertGemsSongToMidi` plus a content check (`noteCount > 0`, valid note
   durations/pitch/velocity, and a track that stops cleanly or reaches the
   extraction end); invalid or contentless garbage banks are retried up to 2
   times with feedback. Configured `sounds.music` is validated by the same zod
   schema before conversion. If neither `sounds.music` nor an LLM is available,
   the agent raises an error mentioning `sounds.music` and `OPENAI_API_KEY`.
   Batch extraction converts all tracks in memory before writing files and
   registering assets, so a failure on a later track leaves no partial MIDI
   files behind.

CLI:

```bash
node dist/index.js extract-music "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
node dist/index.js extract-music "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" mainTheme
```

Result shape:
`{ game, source: "config" | "llm", tracks: [{ key, title?, bankAddress,
songId, durationTicks, midiPath, midiSize, trackCount, noteCount,
tempoEventCount, durationSeconds }] }`.

Stage 4.3 limits: only GEMS-like Dune banks are converted; SFX/PCM samples,
YM2612 patch dumps and 60 Hz effect-clock tracks remain unsupported.

## 9. Этап 7.4: FM/PSG/PCM-патчи, SFX и SoundBank

### GEMS-таблицы патчей (Dune)

Четыре 24-битных указателя передаются драйверу командой `0x0B` и сохраняются в
Z80 RAM: `[0xAA5]` — таблица инструментов, `[0xAA8]` — таблица PSG-инструментов,
`[0xAAB]` — банк песен, `[0xAAE]` — таблица DAC/PCM. Для Dune:

| Набор | FM/инструменты | PSG-таблица | DAC/PCM | Банк песен |
| --- | --- | --- | --- | --- |
| `title` | `0x0D02AE` | `0x0D0251` | `0x0C8160` | `0x0CF970` |
| `mission` | `0x0FE2B6` | `0x0FE185` | `0x0D06BF` | `0x0F6363` |

Таблица инструментов: `u16 offset[0]` равен длине таблицы смещений,
`count = offset[0] / 2`, запись `i` лежит по `base + u16(base + i*2)`.
Записи **переменной длины** (длина определяется типом и/или разницей со
следующим offset'ом; смещения проверяются на монотонность и границы ROM):

- байт 0 — тип: `0` FM (`0x27` = 39 байт), `1` DAC/PCM-инструмент (2 байта),
  `2` PSG tone (7 байт), `3` PSG noise (7 байт); неизвестный тип (у Dune `0x63`,
  запись 1 байт) пропускается с warning и не попадает в `patches[]`;
- FM (`0`): байт 1 — LFO (регистр `0x22`: bit3 enable, bits2..0 rate),
  байт 2 — флаги (бит 6 — `specialMode` канала 3/6; байты 29..36 тогда
  используются как частотные параметры спецрежима, не моделируются — warning),
  байт 3 — `0xB0` (`feedback = (b>>3)&7`, `algorithm = b&7`),
  байт 4 — `0xB4` (bit7 L, bit6 R, bits5..4 AMS, bits2..0 FMS), байты
  5..10 / 11..16 / 17..22 / 23..28 —
  четыре оператора (1..4) по 6 байт: `DT/MUL (0x30)`, `TL (0x40)`,
  `KS/AR (0x50)`, `AM/D1R (0x60)`, `D2R (0x70)`, `D1L/RR (0x80)`; `SSG-EG (0x90)` не моделируется;
- DAC (`1`): байт 1 — режим (`0x04` у Dune); нота `driverNote` выбирает сэмпл
  `(driverNote - 0x30) mod 96` (в SoundBank `pitch` = MIDI, поэтому `pitch - 60`);
  отсутствие сэмпла даёт warning в `buildSoundBankFromConfig`;
- PSG (`2`/`3`): 6 параметров (байты 1..6): для noise `params[0]` — SN76489
  noise control (bit2 white/periodic, bits1..0 rate); `params[2]` — скорость
  атаки/спада, `params[3]` — sustain-аттенюация (4 бита), `params[4]` — release,
  `params[0]` также индексирует PSG-таблицу огибающих (см. ниже).

PSG-таблица: `u16 offset[0]` + offset'ы, записи переменной длины (не 0x20 байт):
`i16 LE initial offset`, затем шаги `[u8 durationTicks, i16 LE delta]` до
терминатора `0x00`. У Dune title смещения `0x0C,0x21,0x30,0x33,0x48,0x51`,
длины записей 21/15/3/21/9/12. В SoundBank это `psgInstruments[]`:
`{ index, offset, envelope[{ durationTicks, delta }] }`; синтезатор применяет
последовательность как смещение высоты PSG-голоса.

DAC-таблица: `count = start(record 0) / 12` (конец таблицы = начало данных).
Каждая 12-байтная запись: `byte0 != 0` (у Dune `0x45`/`0x47`/`0x48`/`0x4A`,
сохраняется как `flags`), `u32 LE start` в байтах 1..4 (относительно базы
таблицы), `u32 LE length` в байтах 6..9; данные — 8-bit unsigned PCM (центр
128; у Dune 5 непустых сэмплов в title-банке и 25 в mission; запись с `byte0=0`
— пустой слот). В SoundBank у сэмпла есть `rate` (по умолчанию 22050 Гц) и
`loop`; байт `flags` сохраняется, но его биты драйвером не документированы и
синтезатор использует `loop` из схемы.

### SFX и 60Hz effect-clock

Треки с командой `0x6D` (включая однодорожечные SFX mission-банка, songId
20..44, 64..83 и title-банка 10..12) считают время в кадрах 60Hz (1 тик =
1/60 с), а не в музыкальных тиках. `parseGemsSongDetailed` сохраняет pan
(`0x6A`), SFX-триггеры (`0x62`), управляющие/выразительные команды
(`0x66/0x67/0x69/0x6B/0x6C/0x6E` и `0x72` selector `0..3`) в `effects[]`,
velocity ноты из CVOL **на момент ноты** + глобальная громкость, а также
loop-регион бесконечного цикла `0x64 0x7F ... 0x65` (`loopStartTick`/`loopEndTick`;
у Dune mainTheme — 1920..2688). Время нот/событий в SoundBank переводится в
секунды (для музыкальных треков — через карту темпов `gemsTickToSeconds`);
`buildSoundBankSong` обрезает повтор после `loopEndTick`, пишет
`loopStartSeconds/loopEndSeconds`, `sfxTriggers[]` и `events[]`, а для раннего
`STOP` всех треков считает длительность по последнему событию (без хвоста
тишины). MIDI-экспорт (`parseGemsSong`/`buildMidiFromGemsSong`) по-прежнему
отклоняет `0x6D`-треки.

### Конфиг и CLI

```json
{
  "sounds": {
    "patches": {
      "title": { "fmTableAddress": "0x0D02AE", "psgTableAddress": "0x0D0251", "pcmTableAddress": "0x0C8160" },
      "mission": { "fmTableAddress": "0x0FE2B6", "psgTableAddress": "0x0FE185", "pcmTableAddress": "0x0D06BF" }
    },
    "music": {
      "mainTheme": { "bankAddress": "0x0CF970", "songId": 0, "durationTicks": 3072, "patches": "title" }
    },
    "sfx": {
      "titleCue": { "bankAddress": "0x0CF970", "songId": 10, "durationTicks": 120, "patches": "title" },
      "missionSelect": { "bankAddress": "0x0F6363", "songId": 20, "durationTicks": 120, "patches": "mission" }
    }
  }
}
```

`extract-audio <rom> [track-or-sfx]` собирает единый `SoundBank` JSON
(`packages/contracts/src/sound-bank.ts`, `schemaVersion: 2`): `patchSets[]` (`patches[]`,
`psgInstruments?`, `dacSamples?`, `warnings[]`), `songs[]` (`id`, `kind: music|sfx`,
`patchSet`, `frameClock`, `durationSeconds`, `loop`,
`loopStartSeconds?`/`loopEndSeconds?`, `tempoEvents[]`, `notes[]` с
`startSeconds/endSeconds/pitch/velocity/instrument/pan`, `sfxTriggers[]`,
`events[]`, `warnings[]`), `warnings[]`. Результат пишется в
`extracted/<game>/sounds/sound_bank.json`, WAV-рендер (PCM 16-bit stereo,
44100 Hz, `packages/runtime/src/core/audio-synth.ts`) — в `extracted/<game>/sounds/rendered/*.wav`.
`SoundHunterAgent` при наличии `sounds.patches` также пишет `sound_bank.json`
и возвращает `soundBankPath`/`sfx`/`patchSets`. `extract-midi`/`extract-music`
продолжают сохранять MIDI.

Ограничения синтезатора (`packages/runtime/src/core/audio-synth.ts`): это детерминированная
приближённая модель. Моделируются FM-алгоритмы 0..7 (alg 6: `(O1→O2)+O3+O4`),
feedback, DT/MUL, TL (0.75 дБ/ед.), дБ-огибающие AR/D1R/D2R/D1L/RR (D1R=0 и
D2R=0 удерживают уровень, D1L до −93 дБ, release-хвост не обрезается через
0.35 с), KS, LFO enable/rate, AMS/FMS, стерео-биты `panFms`; PSG tone/noise с
4-битным аттенюатором (2 дБ/шаг), 15-битным LFSR, огибающей патча и
pitch-последовательностями `psgInstruments`; DAC 8-bit PCM с `rate`/`loop`.
Таблица EG-скоростей, LFO-частоты, PSG ADSR-параметры и DAC-частота 22050 Гц
являются калибровочными константами/аппроксимацией, а не точными таблицами
чипа; special mode и SSG-EG не моделируются (warning). `SongSynthesizer.render()`
возвращает сырой микс, `renderSongToPcm`/`AudioEngine` применяют один мягкий
лимитер; `resetToLoop()` возвращает в `loopStartSample` с микрофейдом.
