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
`workspace/games-configs/<game>.json`:

```json
{
  "soundDriver": "GEMS",
  "sounds": {
    "z80Driver": { "address": "0x002952", "size": 6282 }
  }
}
```

`address` is a file offset in the ROM, **not** the Z80 RAM address `0xA00000`.
`size` is in bytes and must fit into the 8 KB Z80 RAM.

## 2. Z80 memory map (runtime)

| Z80 address    | Description                                              |
| -------------- | -------------------------------------------------------- |
| `0x0000-0x1FFF`| Z80 RAM (8 KB); driver code, variables, stack            |
| `0x4000`       | YM2612 port 0 address register                           |
| `0x4001`       | YM2612 port 0 data register                              |
| `0x4002`       | YM2612 port 1 address register (usually DAC / ch6 FM)   |
| `0x4003`       | YM2612 port 1 data register                              |
| `0x6000`       | Z80 bank register (32 KB ROM window at `0x8000`)         |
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
and end pointers.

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
  MIDI (`MidiConverterTool`, planned).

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
- `size` (optional) — explicit image size (`0x20..0x2000`)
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
    "entryOffset": "0x08C3",
    "stackPointer": "0x1B20"
  },
  "evidence": ["..."],
  "candidates": ["..."]
}
```

Confidence levels:

- `high` — ASCII signature or config hint confirmed by ROM structure
- `medium` — structural heuristic (stack layout, YM/PSG access) or config hint
  without conflicting signature
- `low` — weak/custom match or config/ROM conflict

Stage 4.1 scope: detection and JSON report only. MIDI conversion and track
extraction (`workspace/extracted/<game>/sounds/main_theme.mid`) are planned for
the next Stage 4 steps.
