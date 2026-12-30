// Этап 17.4: открытые функции движения/приказов, боя, экономики/постройки и
// ИИ противника поверх `game-model`. Модуль браузерно-безопасен и детерминирован:
// чистые функции без DOM/Node API, все шаги ограничены лимитами контракта.

import type {
  GameModel,
  GameModelBuildingType,
  GameModelFaction,
  GameModelUnitType,
} from "@ai-gen-reverser/contracts/game-model.js";
import {
  OPEN_LOGIC_MAX_COOLDOWN_MS,
  type OpenLogicOrder,
} from "@ai-gen-reverser/contracts/open-logic.js";

export const OPEN_LOGIC_FRAME_MS = 1000 / 60;
export const OPEN_LOGIC_AI_INTERVAL_FRAMES = 30;
export const OPEN_LOGIC_MAX_PATH_EXPANSIONS = 8192;

/** Единицы накопления дохода: 1/600000 ресурса (точность 0.000001/с). */
export const OPEN_LOGIC_INCOME_SCALE = 600000;
const INCOME_PER_FRAME_FACTOR = 10000;
const EPSILON = 0.001;

export interface OpenLogicEntity {
  id: string;
  type: string;
  kind: "unit" | "building";
  name?: string;
  faction: GameModelFaction;
  x: number;
  y: number;
  width: number;
  height: number;
  alive: boolean;
  hp: number;
  maxHp?: number;
  built?: boolean;
  order?: OpenLogicOrder | null;
  cooldownMs?: number;
}

export interface OpenLogicPathResult {
  /** Клетки пути без стартовой (включая целевую). */
  cells: Array<{ x: number; y: number }>;
  cost: number;
}

export interface OpenMovementResult {
  x: number;
  y: number;
  arrived: boolean;
}

export interface OpenProductionCheck {
  ok: boolean;
  reason?: string;
  kind?: "unit" | "building";
  cost?: Record<string, number>;
  buildTimeMs?: number;
}

export interface OpenCombatTickResult {
  attacker: OpenLogicEntity;
  target: OpenLogicEntity;
  attacked: boolean;
  damage: number;
  killed: boolean;
}

export function roundOpenCoordinate(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function entityMaxHp(entity: OpenLogicEntity): number {
  return entity.maxHp ?? Math.max(1, entity.hp);
}

export function entityCooldownMs(entity: OpenLogicEntity): number {
  return entity.cooldownMs ?? 0;
}

export function entityOrder(entity: OpenLogicEntity): OpenLogicOrder | null {
  return entity.order ?? null;
}

export function entityBuilt(entity: OpenLogicEntity): boolean {
  return entity.built === true;
}

export function entityCenter(entity: OpenLogicEntity): { x: number; y: number } {
  return { x: entity.x + entity.width / 2, y: entity.y + entity.height / 2 };
}

export function getOpenUnitDefinition(model: GameModel, typeId: string): GameModelUnitType | undefined {
  return Object.hasOwn(model.units, typeId) ? model.units[typeId] : undefined;
}

export function getOpenBuildingDefinition(
  model: GameModel,
  typeId: string,
): GameModelBuildingType | undefined {
  return Object.hasOwn(model.buildings, typeId) ? model.buildings[typeId] : undefined;
}

export function isOpenHostile(a: OpenLogicEntity, b: OpenLogicEntity): boolean {
  if (a.faction === b.faction) return false;
  return a.faction !== "neutral" && b.faction !== "neutral";
}

function terrainAt(
  map: GameModel["maps"][string],
  cellX: number,
  cellY: number,
): GameModel["maps"][string]["terrain"][string] | undefined {
  if (cellX < 0 || cellY < 0 || cellX >= map.width || cellY >= map.height) return undefined;
  const terrainId = map.cells[cellY * map.width + cellX];
  if (terrainId === undefined || !Object.hasOwn(map.terrain, terrainId)) return undefined;
  return map.terrain[terrainId];
}

/** Детерминированный кратчайший путь по проходимым клеткам (Dijkstra, 4 соседа). */
export function planOpenPath(
  map: GameModel["maps"][string] | undefined,
  from: { x: number; y: number },
  to: { x: number; y: number },
  maxExpansions: number = OPEN_LOGIC_MAX_PATH_EXPANSIONS,
): OpenLogicPathResult | null {
  if (!map) return null;
  const start = { x: Math.trunc(from.x), y: Math.trunc(from.y) };
  const goal = { x: Math.trunc(to.x), y: Math.trunc(to.y) };
  if (
    start.x < 0 ||
    start.y < 0 ||
    start.x >= map.width ||
    start.y >= map.height ||
    goal.x < 0 ||
    goal.y < 0 ||
    goal.x >= map.width ||
    goal.y >= map.height
  ) {
    return null;
  }
  if (start.x === goal.x && start.y === goal.y) return { cells: [], cost: 0 };
  const goalTerrain = terrainAt(map, goal.x, goal.y);
  if (!goalTerrain?.passable) return null;

  const width = map.width;
  const total = map.width * map.height;
  const startIndex = start.y * width + start.x;
  const goalIndex = goal.y * width + goal.x;
  const limit = Math.max(1, Math.min(Math.trunc(maxExpansions), total));
  const dist = new Float64Array(total);
  dist.fill(Number.POSITIVE_INFINITY);
  const prev = new Int32Array(total);
  prev.fill(-1);
  const heap: Array<{ index: number; cost: number }> = [];
  const push = (entry: { index: number; cost: number }) => {
    heap.push(entry);
    let child = heap.length - 1;
    while (child > 0) {
      const parent = (child - 1) >> 1;
      const a = heap[parent]!;
      const b = heap[child]!;
      if (a.cost < b.cost || (a.cost === b.cost && a.index <= b.index)) break;
      heap[parent] = b;
      heap[child] = a;
      child = parent;
    }
  };
  const pop = (): { index: number; cost: number } | undefined => {
    if (heap.length === 0) return undefined;
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let parent = 0;
      for (;;) {
        const left = parent * 2 + 1;
        const right = left + 1;
        let smallest = parent;
        const compare = (a: number, b: number) => {
          const ea = heap[a]!;
          const eb = heap[b]!;
          return ea.cost < eb.cost || (ea.cost === eb.cost && ea.index < eb.index);
        };
        if (left < heap.length && compare(left, smallest)) smallest = left;
        if (right < heap.length && compare(right, smallest)) smallest = right;
        if (smallest === parent) break;
        const tmp = heap[parent]!;
        heap[parent] = heap[smallest]!;
        heap[smallest] = tmp;
        parent = smallest;
      }
    }
    return top;
  };

  dist[startIndex] = 0;
  push({ index: startIndex, cost: 0 });
  let expansions = 0;
  let found = false;
  while (heap.length > 0) {
    const current = pop()!;
    if (current.cost > dist[current.index]!) continue;
    expansions++;
    if (expansions > limit) return null;
    if (current.index === goalIndex) {
      found = true;
      break;
    }
    const cx = current.index % width;
    const cy = Math.floor(current.index / width);
    const neighbors: Array<[number, number]> = [
      [cx, cy - 1],
      [cx + 1, cy],
      [cx, cy + 1],
      [cx - 1, cy],
    ];
    for (const [nx, ny] of neighbors) {
      if (nx < 0 || ny < 0 || nx >= map.width || ny >= map.height) continue;
      const terrain = terrainAt(map, nx, ny);
      if (!terrain?.passable) continue;
      const neighborIndex = ny * width + nx;
      const nextCost = current.cost + terrain.movementCost;
      const known = dist[neighborIndex]!;
      if (nextCost + EPSILON < known || (Math.abs(nextCost - known) <= EPSILON && prev[neighborIndex] === -1)) {
        dist[neighborIndex] = nextCost;
        prev[neighborIndex] = current.index;
        push({ index: neighborIndex, cost: nextCost });
      }
    }
  }
  if (!found) return null;
  const cells: Array<{ x: number; y: number }> = [];
  let cursor = goalIndex;
  while (cursor !== startIndex && cursor >= 0) {
    cells.push({ x: cursor % width, y: Math.floor(cursor / width) });
    cursor = prev[cursor]!;
  }
  cells.reverse();
  return { cells, cost: Math.round(dist[goalIndex]! * 1000) / 1000 };
}

/** Сдвигает сущность к точке назначения за dtMs с учётом скорости и местности. */
export function advanceOpenMovement(
  entity: OpenLogicEntity,
  destination: { x: number; y: number },
  map: GameModel["maps"][string] | undefined,
  dtMs: number,
  model: GameModel,
): OpenMovementResult {
  if (!map || !(dtMs > 0) || !entity.alive) {
    return { x: entity.x, y: entity.y, arrived: entity.x === destination.x && entity.y === destination.y };
  }
  const unit = entity.kind === "unit" ? getOpenUnitDefinition(model, entity.type) : undefined;
  const speed = unit?.speed ?? 0;
  const distance = Math.hypot(destination.x - entity.x, destination.y - entity.y);
  if (!(speed > 0) || distance <= EPSILON) {
    return {
      x: roundOpenCoordinate(entity.x),
      y: roundOpenCoordinate(entity.y),
      arrived: distance <= EPSILON,
    };
  }
  let movementCost = 1;
  if (unit && unit.movement !== "air") {
    const cellX = Math.floor(entity.x / map.cellWidth);
    const cellY = Math.floor(entity.y / map.cellHeight);
    const terrain = terrainAt(map, cellX, cellY);
    if (!terrain?.passable) {
      return { x: roundOpenCoordinate(entity.x), y: roundOpenCoordinate(entity.y), arrived: false };
    }
    movementCost = Math.max(0.01, terrain.movementCost);
  }
  const step = (speed * (dtMs / 1000)) / movementCost;
  if (step >= distance - EPSILON) {
    return {
      x: roundOpenCoordinate(destination.x),
      y: roundOpenCoordinate(destination.y),
      arrived: true,
    };
  }
  const ratio = step / distance;
  // Ограничиваем координаты пиксельными границами карты.
  const maxX = map.width * map.cellWidth;
  const maxY = map.height * map.cellHeight;
  const nx = Math.min(maxX, Math.max(0, entity.x + (destination.x - entity.x) * ratio));
  const ny = Math.min(maxY, Math.max(0, entity.y + (destination.y - entity.y) * ratio));
  return { x: roundOpenCoordinate(nx), y: roundOpenCoordinate(ny), arrived: false };
}

/** Проверяет и нормализует приказ сущности; null — приказ недопустим. */
export function issueOpenOrder(
  order: OpenLogicOrder,
  entity: OpenLogicEntity,
  entities: readonly OpenLogicEntity[],
  map: GameModel["maps"][string] | undefined,
  model?: GameModel,
): OpenLogicOrder | null {
  if (!entity.alive) return null;
  if (order.kind === "hold" || order.kind === "stop") return { kind: order.kind };
  if (order.kind === "move") {
    if (!map || order.x === undefined || order.y === undefined) return null;
    const maxX = map.width * map.cellWidth;
    const maxY = map.height * map.cellHeight;
    const x = roundOpenCoordinate(Math.min(maxX, Math.max(0, order.x)));
    const y = roundOpenCoordinate(Math.min(maxY, Math.max(0, order.y)));
    if (entity.kind !== "unit") return null;
    const unit = model ? getOpenUnitDefinition(model, entity.type) : undefined;
    if (unit && (unit.speed <= 0 || unit.movement === "static")) return null;
    if (unit?.movement === "air") return { kind: "move", x, y };
    const fromCell = {
      x: Math.min(map.width - 1, Math.max(0, Math.floor(entity.x / map.cellWidth))),
      y: Math.min(map.height - 1, Math.max(0, Math.floor(entity.y / map.cellHeight))),
    };
    const toCell = {
      x: Math.min(map.width - 1, Math.max(0, Math.floor(x / map.cellWidth))),
      y: Math.min(map.height - 1, Math.max(0, Math.floor(y / map.cellHeight))),
    };
    const path = planOpenPath(map, fromCell, toCell);
    if (!path) return null;
    return { kind: "move", x, y };
  }
  // attack
  if (order.targetId === undefined || order.targetId === entity.id) return null;
  const target = entities.find((candidate) => candidate.id === order.targetId);
  if (!target || !target.alive) return null;
  if (target.faction === entity.faction) return null;
  return { kind: "attack", targetId: order.targetId };
}

export function entityHasDamage(model: GameModel, entity: OpenLogicEntity): boolean {
  const def =
    entity.kind === "unit"
      ? getOpenUnitDefinition(model, entity.type)
      : getOpenBuildingDefinition(model, entity.type);
  const damage = def?.stats.damage;
  return damage !== undefined && Number.isFinite(damage) && damage > 0;
}

/** Урон: damage атакующего минус armor цели, минимум 1 при ненулевом уроне. */
export function computeOpenDamage(
  attacker: OpenLogicEntity,
  target: OpenLogicEntity,
  model: GameModel,
): number {
  const attackerDef =
    attacker.kind === "unit"
      ? getOpenUnitDefinition(model, attacker.type)
      : getOpenBuildingDefinition(model, attacker.type);
  const targetDef =
    target.kind === "unit"
      ? getOpenUnitDefinition(model, target.type)
      : getOpenBuildingDefinition(model, target.type);
  const rawDamage = attackerDef?.stats.damage;
  if (rawDamage === undefined || !Number.isFinite(rawDamage) || rawDamage <= 0) return 0;
  const armorRaw = targetDef?.stats.armor;
  const armor = armorRaw !== undefined && Number.isFinite(armorRaw) && armorRaw > 0 ? armorRaw : 0;
  return Math.max(1, Math.round(rawDamage - armor));
}

/** Радиус атаки в пикселях: attackRange юнита/здания в клетках × cellWidth. */
export function entityAttackRangePx(
  model: GameModel,
  entity: OpenLogicEntity,
  map: GameModel["maps"][string] | undefined,
): number {
  const cellWidth = map?.cellWidth ?? 8;
  if (entity.kind === "unit") {
    const unit = getOpenUnitDefinition(model, entity.type);
    const range = unit?.attackRange ?? 0;
    return Number.isFinite(range) && range > 0 ? range * cellWidth : 0;
  }
  const building = getOpenBuildingDefinition(model, entity.type);
  const statRange = building?.stats.range;
  const range = statRange !== undefined && Number.isFinite(statRange) && statRange >= 0 ? statRange : 1;
  return range * cellWidth;
}

/** Задержка атаки: reloadTicks из stats в кадрах 60 Гц → миллисекунды. */
export function entityReloadMs(model: GameModel, entity: OpenLogicEntity): number {
  const def =
    entity.kind === "unit"
      ? getOpenUnitDefinition(model, entity.type)
      : getOpenBuildingDefinition(model, entity.type);
  const ticks = def?.stats.reloadTicks;
  if (ticks === undefined || !Number.isFinite(ticks) || ticks <= 0) return 0;
  return Math.min(
    OPEN_LOGIC_MAX_COOLDOWN_MS,
    Math.max(1, Math.round(ticks * OPEN_LOGIC_FRAME_MS)),
  );
}

/** Ближайшая живая враждебная сущность (детерминированный порядок при равенстве). */
export function findOpenAttackTarget(
  entities: readonly OpenLogicEntity[],
  attacker: OpenLogicEntity,
  model: GameModel,
  map: GameModel["maps"][string] | undefined,
  maxRangePx?: number,
): string | null {
  if (!attacker.alive) return null;
  const origin = entityCenter(attacker);
  const range = maxRangePx ?? entityAttackRangePx(model, attacker, map);
  let best: { id: string; distance: number } | null = null;
  for (const candidate of entities) {
    if (!candidate.alive || candidate.id === attacker.id) continue;
    if (!isOpenHostile(attacker, candidate)) continue;
    const center = entityCenter(candidate);
    const distance = Math.hypot(center.x - origin.x, center.y - origin.y);
    if (maxRangePx !== undefined && distance > range + EPSILON) continue;
    if (
      best === null ||
      distance + EPSILON < best.distance ||
      (Math.abs(distance - best.distance) <= EPSILON && candidate.id < best.id)
    ) {
      best = { id: candidate.id, distance };
    }
  }
  return best?.id ?? null;
}

/** Один детерминированный тик боя: кулдаун, проверка дистанции, урон. */
export function resolveOpenCombatTick(
  attacker: OpenLogicEntity,
  target: OpenLogicEntity,
  model: GameModel,
  map: GameModel["maps"][string] | undefined,
  dtMs: number,
): OpenCombatTickResult {
  const nextAttacker: OpenLogicEntity = { ...attacker };
  const nextTarget: OpenLogicEntity = { ...target };
  const cooldown = Math.max(0, Math.round(entityCooldownMs(attacker) - Math.max(0, dtMs)));
  nextAttacker.cooldownMs = cooldown;
  if (!attacker.alive || !target.alive || cooldown > 0) {
    return { attacker: nextAttacker, target: nextTarget, attacked: false, damage: 0, killed: false };
  }
  const damage = computeOpenDamage(attacker, target, model);
  if (damage <= 0) {
    return { attacker: nextAttacker, target: nextTarget, attacked: false, damage: 0, killed: false };
  }
  const range = entityAttackRangePx(model, attacker, map);
  const aCenter = entityCenter(attacker);
  const tCenter = entityCenter(target);
  const distance = Math.hypot(tCenter.x - aCenter.x, tCenter.y - aCenter.y);
  if (distance > range + EPSILON) {
    return { attacker: nextAttacker, target: nextTarget, attacked: false, damage: 0, killed: false };
  }
  const hp = Math.max(0, target.hp - damage);
  const killed = hp === 0;
  nextTarget.hp = hp;
  nextTarget.alive = hp > 0;
  if (killed) nextTarget.order = null;
  nextAttacker.cooldownMs = entityReloadMs(model, attacker);
  return { attacker: nextAttacker, target: nextTarget, attacked: true, damage, killed };
}

/** Пассивный доход в секунду от живых зданий игрока. */
export function computeOpenPassiveIncome(
  model: GameModel,
  entities: readonly OpenLogicEntity[],
): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const entity of entities) {
    if (!entity.alive || entity.kind !== "building" || entity.faction !== "player") continue;
    const def = getOpenBuildingDefinition(model, entity.type);
    if (!def?.incomePerSecond) continue;
    for (const [resource, rate] of Object.entries(def.incomePerSecond)) {
      if (!Object.hasOwn(model.resources, resource)) continue;
      if (!Number.isFinite(rate) || rate <= 0) continue;
      const previous = Object.hasOwn(totals, resource) ? totals[resource]! : 0;
      totals[resource] = previous + rate;
    }
  }
  return totals;
}

/** Прибавка к пределу хранения ресурса от живых зданий игрока. */
export function computeOpenStorageBonus(
  model: GameModel,
  entities: readonly OpenLogicEntity[],
): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const entity of entities) {
    if (!entity.alive || entity.kind !== "building" || entity.faction !== "player") continue;
    const def = getOpenBuildingDefinition(model, entity.type);
    if (!def?.storage) continue;
    for (const [resource, amount] of Object.entries(def.storage)) {
      if (!Object.hasOwn(model.resources, resource)) continue;
      if (!Number.isFinite(amount) || amount <= 0) continue;
      const previous = Object.hasOwn(totals, resource) ? totals[resource]! : 0;
      totals[resource] = previous + amount;
    }
  }
  return totals;
}

/** Проверяет возможность запуска производства/постройки в очередь. */
export function canOpenStartProduction(
  producer: OpenLogicEntity,
  typeId: string,
  entities: readonly OpenLogicEntity[],
  model: GameModel,
  resources: Record<string, number>,
  queueCount: number,
): OpenProductionCheck {
  if (!producer.alive || producer.faction !== "player") {
    return { ok: false, reason: "producer is not an alive player entity" };
  }
  const producerDef =
    producer.kind === "unit"
      ? getOpenUnitDefinition(model, producer.type)
      : getOpenBuildingDefinition(model, producer.type);
  if (!producerDef) return { ok: false, reason: "unknown producer type" };
  const unit = getOpenUnitDefinition(model, typeId);
  const building = unit ? undefined : getOpenBuildingDefinition(model, typeId);
  if (!unit && !building) return { ok: false, reason: "unknown production type" };
  const kind: "unit" | "building" = unit ? "unit" : "building";
  const definition = (unit ?? building)!;
  const produces = producerDef.produces;
  if (produces !== undefined) {
    if (!produces.includes(typeId)) return { ok: false, reason: "producer cannot build this type" };
  } else if (producer.kind !== "building") {
    return { ok: false, reason: "producer has no production list" };
  }
  for (const required of definition.requires ?? []) {
    if (
      !entities.some(
        (candidate) =>
          candidate.alive &&
          candidate.faction === producer.faction &&
          candidate.type === required,
      )
    ) {
      return { ok: false, reason: `missing required type '${required}'` };
    }
  }
  if (queueCount >= model.economy.buildQueueMax) {
    return { ok: false, reason: "build queue is full" };
  }
  const cost: Record<string, number> = {};
  for (const [resource, amount] of Object.entries(definition.cost)) {
    const available = Object.hasOwn(resources, resource) ? resources[resource]! : 0;
    if (available < amount) {
      return { ok: false, reason: `insufficient resource '${resource}'` };
    }
    if (amount > 0) cost[resource] = amount;
  }
  return { ok: true, kind, cost, buildTimeMs: definition.buildTimeMs };
}

export interface OpenPlacementSearchOptions {
  /** Требовать terrain.buildable (для зданий). */
  buildable?: boolean;
}

/** Ищет ближайшую свободную клетку для размещения сущности (детерминированно). */
export function findOpenPlacementCell(
  map: GameModel["maps"][string] | undefined,
  entities: readonly OpenLogicEntity[],
  widthCells: number,
  heightCells: number,
  originCell: { x: number; y: number },
  options: OpenPlacementSearchOptions = {},
): { x: number; y: number } | null {
  if (!map) return null;
  const w = Math.max(1, Math.trunc(widthCells));
  const h = Math.max(1, Math.trunc(heightCells));
  if (w > map.width || h > map.height) return null;
  // Сетка занятости: O(сущности + клетки), чтобы поиск не был O(клетки × сущности).
  const blocked = new Uint8Array(map.width * map.height);
  for (const entity of entities) {
    if (!entity.alive) continue;
    const fromX = Math.max(0, Math.floor(entity.x / map.cellWidth));
    const fromY = Math.max(0, Math.floor(entity.y / map.cellHeight));
    const toX = Math.min(
      map.width - 1,
      Math.ceil((entity.x + entity.width) / map.cellWidth) - 1,
    );
    const toY = Math.min(
      map.height - 1,
      Math.ceil((entity.y + entity.height) / map.cellHeight) - 1,
    );
    for (let y = fromY; y <= toY; y++) {
      for (let x = fromX; x <= toX; x++) blocked[y * map.width + x] = 1;
    }
  }
  let best: { x: number; y: number; distance: number } | null = null;
  const ox = originCell.x + w / 2;
  const oy = originCell.y + h / 2;
  for (let cy = 0; cy <= map.height - h; cy++) {
    for (let cx = 0; cx <= map.width - w; cx++) {
      let valid = true;
      for (let dy = 0; dy < h && valid; dy++) {
        for (let dx = 0; dx < w; dx++) {
          const cellX = cx + dx;
          const cellY = cy + dy;
          if (blocked[cellY * map.width + cellX]) {
            valid = false;
            break;
          }
          const terrain = terrainAt(map, cellX, cellY);
          if (!terrain?.passable || (options.buildable && !terrain.buildable)) {
            valid = false;
            break;
          }
        }
      }
      if (!valid) continue;
      const dx = cx + w / 2 - ox;
      const dy = cy + h / 2 - oy;
      const distance = dx * dx + dy * dy;
      if (best === null || distance + 1e-9 < best.distance) {
        best = { x: cx, y: cy, distance };
      }
    }
  }
  return best ? { x: best.x, y: best.y } : null;
}

/** Решение ИИ противника: атаковать ближайшую сущность игрока или удерживать позицию. */
export function planOpenEnemyAi(
  entity: OpenLogicEntity,
  entities: readonly OpenLogicEntity[],
  model: GameModel,
): OpenLogicOrder {
  if (!entity.alive || entity.faction !== "enemy") return { kind: "hold" };
  if (entity.kind !== "unit") return { kind: "hold" };
  const unit = getOpenUnitDefinition(model, entity.type);
  if (!unit || unit.speed <= 0) return { kind: "hold" };
  const origin = entityCenter(entity);
  let best: { id: string; distance: number } | null = null;
  for (const candidate of entities) {
    if (!candidate.alive || candidate.id === entity.id) continue;
    if (candidate.faction !== "player") continue;
    const center = entityCenter(candidate);
    const distance = Math.hypot(center.x - origin.x, center.y - origin.y);
    if (
      best === null ||
      distance + EPSILON < best.distance ||
      (Math.abs(distance - best.distance) <= EPSILON && candidate.id < best.id)
    ) {
      best = { id: candidate.id, distance };
    }
  }
  return best ? { kind: "attack", targetId: best.id } : { kind: "hold" };
}

/** Начисляет доход за кадр в накопитель и возвращает целую прибавку по ресурсам. */
export function accrueOpenIncome(
  model: GameModel,
  incomePerSecond: Record<string, number>,
  accumulators: Map<string, number>,
  resources: Record<string, number>,
  storageBonus: Record<string, number> = {},
): void {
  for (const [resource, rate] of Object.entries(incomePerSecond)) {
    if (!Object.hasOwn(model.resources, resource)) continue;
    if (!Number.isFinite(rate) || rate <= 0) continue;
    const increment = Math.round(rate * INCOME_PER_FRAME_FACTOR);
    const total = (accumulators.get(resource) ?? 0) + increment;
    const whole = Math.floor(total / OPEN_LOGIC_INCOME_SCALE);
    accumulators.set(resource, total - whole * OPEN_LOGIC_INCOME_SCALE);
    if (whole <= 0) continue;
    const baseMax = model.resources[resource]?.max;
    const storage = Object.hasOwn(storageBonus, resource) ? storageBonus[resource]! : 0;
    const max =
      baseMax !== undefined ? Math.min(1_000_000_000, baseMax + Math.max(0, storage)) : undefined;
    const current = Object.hasOwn(resources, resource)
      ? resources[resource]!
      : (model.resources[resource]?.initial ?? 0);
    const next = Math.min(1_000_000_000, Math.max(-1_000_000_000, current + whole));
    resources[resource] = max !== undefined ? Math.min(max, next) : next;
  }
}
