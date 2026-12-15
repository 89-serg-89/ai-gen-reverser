# Sega Genesis Memory Map

## Address Space Overview

| Address Range       | Size  | Description       |
| ------------------- | ----- | ----------------- |
| 0x000000 - 0x3FFFFF | 4 MB  | ROM (Cart)        |
| 0xA00000 - 0xA0FFFF | 64 KB | Z80 RAM (Sound)   |
| 0xA10000 - 0xA10FFF | 4 KB  | I/O (Controllers) |
| 0xA11000 - 0xA11FFF | 4 KB  | Expansion         |
| 0xC00000 - 0xC0000F | 16 B  | VDP Registers     |
| 0xC00010 - 0xC00017 | 8 B   | VDP Data Port     |
| 0xC00018 - 0xC0001F | 8 B   | VDP Control Port  |
| 0xFF0000 - 0xFFFFFF | 64 KB | Work RAM (68K)    |

## VDP (Video Display Processor)

### VDP Registers (0xC00000 - 0xC0001F)

- 0xC00000: VDP Data Port (write)
- 0xC00004: VDP Control Port (write)
- 0xC00004: VDP Status (read)

### Common VDP Commands

\`\`\`
; Set VDP register
MOVE.W #$8004, $C00004 ; Set register 0 = 4

; Write to VRAM
MOVE.L #$40000000, $C00004 ; Set VRAM write address
MOVE.W #$1234, $C00000 ; Write data
\`\`\`

## Z80 Sound CPU

### Memory Map

| Address  | Description      |
| -------- | ---------------- |
| 0xA00000 | Z80 RAM Start    |
| 0xA01FFF | Z80 RAM End      |
| 0xA04000 | YM2612 Registers |
| 0xA06000 | Bank Register    |
| 0xA11100 | Z80 Bus Request  |
| 0xA11200 | Z80 Reset        |

### Sound Drivers

- **GEMS**: Used by many EA games
- **SMPS**: Sega's standard driver (Sonic games)
- **Custom**: Game-specific implementations

## Input (Controllers)

### Controller Ports

- 0xA10003: Controller 1 Data
- 0xA10005: Controller 2 Data
- 0xA10007: Expansion Port

### Reading Controller

\`\`\`
; Read Controller 1
MOVE.B $A10003, D0
ANDI.B #$C0, D0 ; Filter button states
\`\`\`

## Interrupts

| Vector | Address  | Description      |
| ------ | -------- | ---------------- |
| 0      | 0x000000 | Initial SSP      |
| 1      | 0x000004 | Initial PC       |
| 24     | 0x000060 | VBlank (Level 6) |
| 25     | 0x000064 | HBlank (Level 4) |
