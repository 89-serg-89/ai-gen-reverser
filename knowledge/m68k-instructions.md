# Motorola 68000 Instruction Reference

## Data Movement

| Instruction | Description            | Example                    |
| ----------- | ---------------------- | -------------------------- |
| MOVE        | Move data              | MOVE.W D0, D1              |
| MOVEA       | Move address           | MOVEA.L A0, A1             |
| MOVEM       | Move multiple          | MOVEM.L D0-D7/A0-A6, -(SP) |
| LEA         | Load effective address | LEA $FF0000, A0            |

## Arithmetic

| Instruction | Description     | Example        |
| ----------- | --------------- | -------------- |
| ADD         | Add             | ADD.W #$10, D0 |
| SUB         | Subtract        | SUB.L D1, D0   |
| MULS        | Signed multiply | MULS.W D1, D0  |
| DIVU        | Unsigned divide | DIVU.W D1, D0  |

## Logic

| Instruction | Description | Example         |
| ----------- | ----------- | --------------- |
| AND         | Bitwise AND | ANDI.B #$C0, D0 |
| OR          | Bitwise OR  | ORI.W #$FF, D0  |
| XOR         | Bitwise XOR | EOR.B D1, D0    |
| NOT         | Bitwise NOT | NOT.W D0        |

## Control Flow

| Instruction | Description            | Example         |
| ----------- | ---------------------- | --------------- |
| JMP         | Jump                   | JMP $4000       |
| JSR         | Jump to subroutine     | JSR $4000       |
| RTS         | Return from subroutine | RTS             |
| Bcc         | Branch conditional     | BEQ $4000       |
| CMP         | Compare                | CMP.W #$100, D0 |

## Common Patterns in Genesis Games

### Reading Controller

\`\`\`
ReadJoystick1:
MOVE.B $A10003, D0    ; Read controller port 1
    ANDI.B  #$C0, D0 ; Mask for button states
RTS
\`\`\`

### VDP DMA Transfer

\`\`\`
SetupDMA:
MOVE.L #$94009300, $C00004 ; Set DMA length
MOVE.L #$96009500, $C00004 ; Set source address
MOVE.W #$9700, $C00004 ; Source bank
MOVE.L #$40000080, $C00004 ; VRAM destination + DMA
RTS
\`\`\`

### Wait for VBlank

\`\`\`
WaitVBlank:
MOVE.W SR, -(SP) ; Save status
ORI.W #$0700, SR ; Disable interrupts
WaitLoop:
BTST #7, $C00004 ; Check VBlank flag
BEQ WaitLoop
MOVE.W (SP)+, SR ; Restore status
RTS
\`\`\`
