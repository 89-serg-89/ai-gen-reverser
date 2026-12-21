/**
 * Independent golden vectors for Kosinski/Nemesis/Enigma decompression.
 *
 * Compressed streams are unmodified real Sega Genesis assets from `sonicretro/s1disasm`
 * (commit b98f6637dd691cabcd18de1126a7b13425f32219). Expected decoded lengths/SHA-256 were
 * produced by the independent reference implementations listed per vector (not by `src/core/gfx.ts`):
 *  - Kosinski: Clownacy/accurate-kosinski `lib/kosinski-decompress.c`
 *  - Nemesis: Clownacy/clownnemesis `decompress.c`
 *  - Enigma: flamewing/mdcomp `src/lib/enigma.cc`
 *
 * These fixtures close the self-consistency gap of encoder round-trip tests: a decoder bug in
 * descriptor ordering, XOR mode, bitstream bit order or dictionary modes fails the golden hash.
 */

export interface CompressionGoldenVector {
  name: string;
  sourcePath: string;
  sourceCommit: string;
  referenceDecoder: string;
  compressed: Buffer;
  expectedLength: number;
  expectedSha256: string;
}

export const KOSINSKI_GOLDEN: CompressionGoldenVector = {
  name: "kosinski_sonic1_flowers_at_ending",
  sourcePath: "artkos/Flowers at Ending.kos",
  sourceCommit: "b98f6637dd691cabcd18de1126a7b13425f32219",
  referenceDecoder: "Clownacy/accurate-kosinski lib/kosinski-decompress.c @45abe26a5882ef27a18f3f0052b6ef063bbbc3a8",
  compressed: Buffer.from(
    "73Hd3czM/PgLzMb9+vb9GEb8v2b83//qE8L8/t/83Pzt/4fP++32Zvtmb//7u//8ACPu+/zu2/yNMeDu7/zm/PaGIfxv/Ob//L9+" +
    "APxvvt3Wvt3cEBvq/PgKrNb8/fYxDvzQzPzPbwcc+8b/9qChuZn+8P2YiPuYh2a5/Xi5hm8EaIiYdoj8/Gf88cMQ/Px4/NmH/LmG" +
    "A/2I/dGI/9n7BDhq2cT7vbvuAAE4lPw4SiOK/P5U371+1Tn8+/z++vH/vPz2wDCDHpmdvoiJ/AP7d4iZ34h4iZumYAnznZn8+BXk" +
    "HwL8iZnbmce//cSFvts+/73e8fyASO6g/Ayg8Pzx/PyC8A383d9sH4LM32+8zG93zMxkvGj4CVxm8vzcv/ztAICu8T0u/wMg/Lu/" +
    "HZ+gQCTg/P6s/DDCE/z9/vy/3RRU6w7r3oLwDX71APALaYhw+A78tmb/yymGlMyL2/ztjsOG7e3L/O7NDPJr/Ahj1vhO7ubkb4hR" +
    "/NbUu/+U+BGNjQHx7vgOy6DGkPHGIQBcxg/dxAcmDMC8vPy7t9oguZlvAPAJdwD3BPAOAPAPvwDxwhjmAPFt+71p/2MI/Lz0y6y+" +
    "NmD8TunWzfHbflzMwgCC/G/8AgDjh/F7ePy2DTm9RfG9PPH9LfG2No6RAPA0/gDxvoG+z3EY/Mz8vO+svO4gVvyB3/zdHvEA8A7B" +
    "WILwEPyB8Wu8vDTpXMC9vd2C8fzD7yjfze7e37rxv/38IunEseT+/P/d/P2SYYDygvARoADwKHf812eMIfx4/Ij82A4w+NiY5h7d" +
    "7TxF/O3oiIf87gfREvz4C+H8+A3Y/P3IAiD8jvOKSYf8gvgSYHd43YkBYod4iaOXv4gHASPymJn8m/TnhoH8d3f8dmf3iOT89Oz/" +
    "+Cu1wMaZ/2AA+BKc/BiGjHmXeZ2XpEaAjanpnXn8eZaUjbn4Comh+Bbo/P7o7uAwjTKJmYf9mH28av133ZiH8vEA+BR+4BNg8A/t" +
    "CK1gzcONAPGYuvFojPz4DKz8/of8jhX+/H4A8DX8+BNH3cdn3e3H4R947fyI7e7IeO7oiDShlW3x9el2/BDKQm7x//gR/en82OvX" +
    "ib0F+O0A+Cp3eHjo6Ydv8ZkVIDvy6Oyf8ub8ZhJZivz0//gjiQDxsqH4APgrnOzph32cqiDs6mXp7O6R+CT47fz/6YbBhof9d336" +
    "APA5tgDcAPHdAPGNPPE7I4n8iY34/F7iHXH8ifz9mZf8Gph+LLbojuzp1H0A8B3XJUb8+ArY5v34/PIhrQDh/O387s005mht/P+s" +
    "/PgP6Pz4CgDAEteY2XZ7oaTZd0TxeIhnC+H6iRFU0PGY+Pyh8xziJ/FVCwHB/PgJF/KW6BT/+CHYcuEaI1YA4f/ZjX55/ECo7/yJ" +
    "rMwg8YpFDOAP2doI4vyJAOa+1Vj8+BcU4vz+AeOO9X4B4YD3+PzuiZl4bPF93bBqmPndeADgOgD2oMAfANAfAMMY//gZd/0HZ/x4" +
    "Qxz8iPwI+AiYgM/8LvwIiIcoKPwe/Pgc3Pz8yP4iCfOk/In4FzDImImHeIkA0GDGaGD/+BKQ/IB5ANGQGwH06YD06ZB5/NpreYAA" +
    "0EJwANEAmIf78Bz/+CCAFbn8/W/x/PgYndxwDpqY+Drs6CAIiJVt8fXpdpSt/ADQF/3p/Oztifjtq1WF+Ct4eOjpANBPfvgrkOzp" +
    "4Nns67VKZens7gDQN3DC4f/4QCDyEVA7ifdq/F7i7Ij8ifz9mZf8JbLfmPvp4I3w6B4HJVX8+AoI7P34/P5A5vz4J8T4C60FkfgT" +
    "rOl2sOkA0GkIcuFmtaoA4XPpwPJ5vPYg8AoM4ApN6lgBCOL8iQDmANArzArq9XAB4fhz8QDRbPFwERUAmA79//iAAPAAAAAAAAA=",
    "base64",
  ),
  expectedLength: 4096,
  expectedSha256: "57d4e74b9efb1cb2c1bfdfa1fbba6100ecded7e824a07206867850d7e89c71f1",
};

export const NEMESIS_GOLDEN: CompressionGoldenVector = {
  name: "nemesis_sonic1_sega_logo_rev00_xor",
  sourcePath: "artnem/Sega Logo (REV00).nem",
  sourceCommit: "b98f6637dd691cabcd18de1126a7b13425f32219",
  referenceDecoder: "Clownacy/clownnemesis decompress.c @7abcddc7e220f33c1e03ccaecb46a0c0323182c8",
  compressed: Buffer.from(
    "gHuABAoVGyY6NRxFGVQJZAdyAIEFGBUaJ3c3dkd4WPh3eYIFFoMECIQEBRd6hQQGhgQEF3uHBRf/AADx+iAAPyf6LSAAHv8v+mwA" +
    "Af8gAD/8AAf8gAD/sAAf8gAD9/+9AAP2X7YAA/bfsgAD9l++AAP337IAA/ZftgAD9t+yAAP2XYAA/Z/sgAM/o/4Wvx7/jgAP3/74" +
    "AAAAHV1A5Zb4qLXhkplhOWSb/4Qsy37QrIBzyHkA8gD2mzSyTfAdWW+qXEMm7tKD+Q+ADfwBVsriOrXblmTLJN/ALf4ZAJ8hoAnQ" +
    "BlsxdeMqcayZa/cNr+X1+Xw3vfsH8hdZRsXaUW8SitKW/w3A5253KZ2nAHfeN9+sPp8ZwBnE4nWdTjeNrjKtlYzaEz7zaJ9zGdIA" +
    "dMvG9N0yNUbZLV620aZApljtCtblqZb91urJ0yAT5PIeGeJsk3fDwOnXYA6SUWfyc3e2ARrePUZir+KwmWdc6D4N/Abw3NVE2Sbv" +
    "h4HQApGt3pPUdIsVfv+TrCdXps2w3gNE6CdABmHw99xfuu1TLJmLT7mzoAAG0bTdMu16jsACOztbxSK6M9o6xv29olMPfrs2AfAB" +
    "nAPgAzb4pHh0AJxS6br8rSt1ivyfL1dOWqHQdM6QAfwddrugB5Fa2Va1dgADtvQAAmdIAZ0ToAPJ5nQB8G9Tq/jaAAZ0AHwc7c7A" +
    "GidTrkXnCTeYtOEm8xacJvTVfa7Sl2u4labKUuYlabKUuYZ0eJalytI8S1LlaScWS2uJh7vaJTD3e0SmpikeHR7I8P7m0cxZ71dO" +
    "Yr8nz8rStzFqVk2yWr10yNUcb00soAySt1ZOrUy3xCx3utNxGi7oAM6/4bRMK0pZZRldleFlItKQAB50ABOp1vsABztv4AA1PkAA" +
    "1tu/UWnCTeYtOEm8xbOLIcV0eJV0eJWm10uFpnUlnUCtS1LlaR4lqXK0jxLUuVx6ezoAHmHw93tEph7vaM4vFr9+rQkrDqzqzqHk" +
    "BHskssJmLXhkrCt+SW+KZYxdWyjKAGoVurVZvTVF1imRqRvVWTpGWrZZX/Jylx4dGfD/lXw93trlnR4dLOjw6G+wA8Ph74jwtXmL" +
    "ThJu9nQOWxMStNlKXMStNlKXMPoA9z6n8nldrxahZiWpcrSPEs6hgAV0eHxUeN3e0SmHu9olMPfrswT4ALMqcsy37HkAdHQdHiUv" +
    "P5PLLWum0BVnu+J/KytaAMo8OjxvVknCTd7TCTh0n8nxq98SlzErTZSlzErTZSlzbG7atyNx0rr2AHV/TqAP3A8HXgO4dI3xdXt/" +
    "hgOkbUUjeqsi3WKZPytWb01MsK3SsEs7Eo8T7ykWzC5Zdp3bvHSdI9uofD3eyPHO7AG9Aah7zGJxE3TP5KbpNs6SWdTjWbOIXKPE" +
    "rzVLrbUuVpOu9QLvwoABSf4bh5HTiNF2WMXW1K1gzq65Sy8hWzaACfEVjMStNlKXMddt6DxDxLPd467BzVnu9olMPfndg4A=",
    "base64",
  ),
  expectedLength: 3936,
  expectedSha256: "e996d8ee5dee5c9f6f32079050c067e2761b7d06fd77f2f2e6c2169eeffd1d80",
};

export const ENIGMA_GOLDEN: CompressionGoldenVector = {
  name: "enigma_sonic1_sega_logo_rev00",
  sourcePath: "tilemaps/Sega Logo (REV00).eni",
  sourceCommit: "b98f6637dd691cabcd18de1126a7b13425f32219",
  referenceDecoder: "flamewing/mdcomp src/lib/enigma.cc @72c6df405a75d322c5b3722da46c3abb864d3793",
  compressed: Buffer.from(
    "Bw8AEwATroBrwBr4JroBrwBr4JroBrwBr4JroBrwBr4JroBrwBr4JroBrwBr4JroBrwBr4JqoB4oRQRWgDwglXwSA+++++++++++" +
    "++++++++++++++sHAAuDCAuFCAuAgK+HABOFBBOFCBOO+HAIuHAB6BAAADBB6DAAAE+iJRB0BBCWBxAALsCAEsd9AXgDuEUvqUwA" +
    "AuymlLF2M+gBAAuH5B2TwnpPSfAAJ+UAAAuwIAAAqIRH0AIAJw6JKYIJ+gKyWEtBOCcGAFECCCcCiFR/iWMi4VEjEIi9IjUMi4MM" +
    "i4D7777777777777777777777776/8A=",
    "base64",
  ),
  expectedLength: 2624,
  expectedSha256: "66fe58bf7aada73b6fcd5e557f73f699e47e3f604e9bb2dd5b3f3ce6d770fb09",
};
