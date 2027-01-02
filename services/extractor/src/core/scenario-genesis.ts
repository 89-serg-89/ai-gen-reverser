// Декодер бинарного формата сценариев Dune II для Sega Genesis (`SCEN*.INI`).
// Формат `genesis-scenario-v1`: big-endian записи (тег, ключ, значение) и
// списки структур/юнитов/подкреплений; игровые id и фракции задаются конфигом.

export interface GenesisScenarioBasic {
  pictures: string[];
  fields: Record<number, number>;
}

export interface GenesisScenarioHouse {
  id: number;
  quota: number;
  credits: number;
  brain: string | null;
  maxUnits: number;
}

export interface GenesisScenarioChoam {
  unitType: number;
  count: number;
}

export interface GenesisScenarioTeam {
  index: number;
  house: number;
  actionCode: number;
  movementCode: number;
  minMembers: number;
  maxMembers: number;
}

export interface GenesisScenarioUnit {
  index: number;
  house: number;
  unitType: number;
  hitpoints: number;
  position: number;
  orientation: number;
  action: number;
}

export interface GenesisScenarioReinforcement {
  index: number;
  house: number;
  unitType: number;
  location: number;
  time: number;
  repeat: boolean;
}

export interface GenesisScenarioStructure {
  id: number;
  house: number;
  structureType: number;
  hitpoints: number;
  position: number;
}

export interface GenesisScenarioMapPart {
  position: number;
  house: number;
  structureType: number;
}

export interface GenesisScenarioData {
  basic: GenesisScenarioBasic;
  scenarioNumber: number | null;
  blooms: number[];
  houses: GenesisScenarioHouse[];
  choam: GenesisScenarioChoam[];
  teams: GenesisScenarioTeam[];
  units: GenesisScenarioUnit[];
  structures: GenesisScenarioStructure[];
  mapParts: GenesisScenarioMapPart[];
  reinforcements: GenesisScenarioReinforcement[];
  warnings: string[];
}

const MAX_STRING_BYTES = 256;
const MAX_LIST_COUNT = 4096;
const MAX_RECORDS = 8192;

class ScenarioReader {
  private offset = 0;
  constructor(private readonly data: Uint8Array) {}

  get position(): number {
    return this.offset;
  }

  get remaining(): number {
    return this.data.length - this.offset;
  }

  readU8(): number {
    if (this.offset + 1 > this.data.length) {
      throw new Error(`unexpected end of data at offset ${this.offset}`);
    }
    return this.data[this.offset++]!;
  }

  readU16(): number {
    if (this.offset + 2 > this.data.length) {
      throw new Error(`unexpected end of data at offset ${this.offset}`);
    }
    const value = (this.data[this.offset]! << 8) | this.data[this.offset + 1]!;
    this.offset += 2;
    return value;
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.data.length) {
      throw new Error(`unexpected end of data at offset ${this.offset}`);
    }
    const slice = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  peekU8(): number | null {
    return this.offset < this.data.length ? this.data[this.offset]! : null;
  }
}

export function parseGenesisScenario(data: Uint8Array): GenesisScenarioData {
  if (!(data instanceof Uint8Array) || data.length < 36) {
    throw new Error("scenario data is too small");
  }
  const reader = new ScenarioReader(data);
  const warnings: string[] = [];

  const pictures: string[] = [];
  const basicFields: Record<number, number> = {};
  for (let expectedKey = 0; expectedKey <= 8; expectedKey++) {
    const group = reader.readU8();
    const key = reader.readU8();
    const value = reader.readU16();
    if (group !== 0 || key !== expectedKey) {
      throw new Error(
        `basic header: expected key ${expectedKey}, got group ${group} key ${key}`,
      );
    }
    if (expectedKey <= 2) {
      if (value > MAX_STRING_BYTES || value > reader.remaining) {
        throw new Error(`basic header: invalid string length ${value} for key ${key}`);
      }
      const raw = reader.readBytes(value);
      let end = raw.indexOf(0);
      if (end < 0) end = raw.length;
      const text = Buffer.from(raw.subarray(0, end)).toString("latin1");
      pictures.push(text);
    } else {
      basicFields[key] = value;
    }
  }

  let scenarioNumber: number | null = null;
  const blooms: number[] = [];
  const houses: GenesisScenarioHouse[] = [];
  const getHouse = (id: number): GenesisScenarioHouse => {
    let house = houses.find((entry) => entry.id === id);
    if (!house) {
      house = { id, quota: 0, credits: 0, brain: null, maxUnits: 0 };
      houses.push(house);
    }
    return house;
  };
  const choam: GenesisScenarioChoam[] = [];
  const teams: GenesisScenarioTeam[] = [];
  const units: GenesisScenarioUnit[] = [];
  const structures: GenesisScenarioStructure[] = [];
  const mapParts: GenesisScenarioMapPart[] = [];
  const reinforcements: GenesisScenarioReinforcement[] = [];
  let records = 0;

  while (reader.remaining > 0) {
    if (++records > MAX_RECORDS) {
      throw new Error("scenario contains too many records");
    }
    const marker = reader.readU8();
    if (marker === 0xff) {
      const terminator = reader.readU8();
      if (terminator !== 0xff) {
        throw new Error(`invalid terminator at offset ${reader.position - 1}`);
      }
      if (reader.remaining !== 0) {
        throw new Error(`unexpected trailing bytes after terminator (${reader.remaining})`);
      }
      break;
    }
    if (marker === 1) {
      const key = reader.readU8();
      if (key === 0x53) {
        scenarioNumber = reader.readU16();
      } else if (key === 0x42) {
        const count = reader.readU16();
        if (count > MAX_LIST_COUNT) {
          throw new Error(`bloom list length ${count} exceeds limit`);
        }
        for (let index = 0; index < count; index++) blooms.push(reader.readU16());
      } else {
        throw new Error(`unknown section 1 key 0x${key.toString(16)}`);
      }
      continue;
    }
    if (marker >= 2 && marker <= 5) {
      const houseId = marker - 2;
      const key = reader.readU8();
      const value = reader.readU16();
      const house = getHouse(houseId);
      if (key === 0x51) house.quota = value;
      else if (key === 0x43) house.credits = value;
      else if (key === 0x4d) house.maxUnits = value;
      else if (key === 0x42) {
        house.brain = value >= 0x20 && value <= 0x7e ? String.fromCharCode(value) : null;
      } else {
        throw new Error(`unknown house field 0x${key.toString(16)}`);
      }
      continue;
    }
    if (marker === 6) {
      const unitType = reader.readU8();
      const count = reader.readU16();
      choam.push({ unitType, count });
      continue;
    }
    if (marker === 7) {
      const index = reader.readU8();
      teams.push({
        index,
        house: reader.readU16(),
        actionCode: reader.readU16(),
        movementCode: reader.readU16(),
        minMembers: reader.readU16(),
        maxMembers: reader.readU16(),
      });
      continue;
    }
    if (marker === 8) {
      const index = reader.readU8();
      units.push({
        index,
        house: reader.readU16(),
        unitType: reader.readU16(),
        hitpoints: reader.readU16(),
        position: reader.readU16(),
        orientation: reader.readU16(),
        action: reader.readU16(),
      });
      continue;
    }
    if (marker === 10) {
      const index = reader.readU8();
      const house = reader.readU16();
      const unitType = reader.readU16();
      const location = reader.readU16();
      const time = reader.readU8();
      const repeatFlag = reader.readU8();
      if (repeatFlag !== 0 && repeatFlag !== 0x2b) {
        warnings.push(
          `reinforcement ${index}: unknown repeat flag 0x${repeatFlag.toString(16)}`,
        );
      }
      reinforcements.push({
        index,
        house,
        unitType,
        location,
        time,
        repeat: repeatFlag === 0x2b,
      });
      continue;
    }
    if (marker === 9) {
      const subtype = reader.readU8();
      if (subtype === 0x49) {
        const id = reader.readU16();
        structures.push({
          id,
          house: reader.readU16(),
          structureType: reader.readU16(),
          hitpoints: reader.readU16(),
          position: reader.readU16(),
        });
      } else if (subtype === 0x47) {
        mapParts.push({
          position: reader.readU16(),
          house: reader.readU16(),
          structureType: reader.readU16(),
        });
      } else {
        throw new Error(`unknown section 9 subtype 0x${subtype.toString(16)}`);
      }
      continue;
    }
    throw new Error(`unknown record marker 0x${marker.toString(16)} at offset ${reader.position - 1}`);
  }
  if (records === 0 || data[data.length - 2] !== 0xff || data[data.length - 1] !== 0xff) {
    throw new Error("scenario terminator 0xffff is missing");
  }
  houses.sort((a, b) => a.id - b.id);
  return {
    basic: { pictures, fields: basicFields },
    scenarioNumber,
    blooms,
    houses,
    choam,
    teams,
    units,
    structures,
    mapParts,
    reinforcements,
    warnings,
  };
}
