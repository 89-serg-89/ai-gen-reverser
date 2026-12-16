# Sega Genesis Memory Map

## 68K Address Space

| Address Range       | Size   | Description                                      |
| ------------------- | ------ | ------------------------------------------------ |
| 0x000000 - 0x3FFFFF | 4 MB   | ROM (Cart)                                       |
| 0xA00000 - 0xA01FFF | 8 KB   | Z80 RAM (68k window, when Z80 bus is granted)    |
| 0xA04000 - 0xA04003 | 4 B    | YM2612 ports (68k window; port 0/1)              |
| 0xA06000 - 0xA06001 | 2 B    | Z80 bank register (68k window)                   |
| 0xA10000 - 0xA1001F | 32 B   | I/O ports (controllers, serial, etc.)            |
| 0xA11100            | 1 B    | Z80 bus request                                  |
| 0xA11200            | 1 B    | Z80 reset                                        |
| 0xC00000 - 0xC0001F | 32 B   | VDP ports (mirrored; data/control/status)        |
| 0xFF0000 - 0xFFFFFF | 64 KB  | Work RAM (68k); mirrored across 0xE00000-0xFFFFFF |

Notes:
- The 68k accesses Z80 RAM/YM2612/bank register through the Z80 window at `0xA00000-0xA0FFFF`; ROM/RAM bus access to the Z80 side requires requesting/stopping the Z80 via `0xA11100` (and reset via `0xA11200`).
- VDP ports are mirrored throughout `0xC00000-0xC0001F` (word-sized accesses):
  - `0xC00000` (and mirrors): VDP Data Port (write/read)
  - `0xC00004` (and mirrors): VDP Control Port (write) / VDP Status (read)

## VDP (Video Display Processor)

### VDP Ports

- `0xC00000`: VDP Data Port (write/read)
- `0xC00004`: VDP Control Port (write)
- `0xC00004`: VDP Status (read)

### Common VDP Commands

```
; Set VDP register
MOVE.W #$8004, $C00004 ; Set register 0 = 4

; Write to VRAM
MOVE.L #$40000000, $C00004 ; Set VRAM write address
MOVE.W #$1234, $C00000 ; Write data
```

## Z80 Address Space

| Address          | Description                                                   |
| ---------------- | ------------------------------------------------------------- |
| 0x0000 - 0x1FFF  | Z80 RAM (8 KB)                                                |
| 0x4000 - 0x4003  | YM2612 ports (0x4000 = port 0, 0x4002 = port 1)               |
| 0x6000 - 0x6001  | Z80 bank register (selects 32 KB ROM bank mapped at 0x8000)   |
| 0x7F11           | PSG (SN76489) write                                           |
| 0x8000 - 0xFFFF  | Banked 32 KB ROM window                                       |

### Sound Drivers

- **GEMS**: Used by many EA games (typically Z80 stack in `0x1B00-0x1BFF`)
- **SMPS**: Sega's standard driver (Sonic games; typically Z80 stack in `0x1F00-0x1FFF`)
- **Custom**: Game-specific implementations

In a static ROM the Z80 driver is a Z80 code image in 68k ROM space, copied to
Z80 RAM at runtime; see `knowledge/sound-drivers.md` for detection details,
signatures, and the `sounds.z80Driver` game-config section.

## Input (Controllers)

### Controller Ports (68k)

- 0xA10003: Controller 1 Data
- 0xA10005: Controller 2 Data
- 0xA10007: Expansion Port

### Reading Controller

```
; Read Controller 1
MOVE.B $A10003, D0
ANDI.B #$C0, D0 ; Filter button states
```

## Interrupts (68000 Autovectors)

| Vector | Address  | Description              |
| ------ | -------- | ------------------------ |
| 0      | 0x000000 | Initial SSP              |
| 1      | 0x000004 | Initial PC               |
| 24     | 0x000060 | Spurious interrupt       |
| 28     | 0x000070 | HBlank (Level 4)         |
| 30     | 0x000078 | VBlank (Level 6)         |
| 31     | 0x00007C | Level 7 interrupt        |

Sources: Sega Genesis hardware documentation / common emulator memory maps
(https://plutiedev.com/memory-map, https://segaretro.org/Sega_Mega_Drive/Memory_map).
