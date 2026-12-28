// Этап 8.4: Studio владеет игрой и правками.
// Сессия проекта работает только с неизменяемой Base Pack и слоями Project:
// Studio не импортирует ROM/r2/эмулятор и не меняет базу — каждое изменение
// создаёт новый запечатанный (contentHash) слой/проект.

import {
  parseBasePack,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  checkProjectBase,
  createProjectForBase,
  parseProject,
  parseProjectJson,
  resolveProjectPlan,
  sealProject,
  type CreateProjectOptions,
  type Project,
  type ProjectConflictPolicy,
  type ProjectLayer,
  type ProjectPlan,
  type ProjectProvenance,
} from "@ai-gen-reverser/contracts/project.js";
import {
  rebaseProjectToBase,
  type RebaseProjectOptions,
} from "./project-rebase.js";

export {
  ProjectRebaseError,
  rebaseProjectToBase,
  rebaseProjectToBaseDetailed,
} from "./project-rebase.js";
export type {
  ProjectRebaseConflict,
  ProjectRebaseConflictCode,
  ProjectRebasePatchOutcome,
  ProjectRebaseRemap,
  ProjectRebaseReport,
  ProjectRebaseResult,
  RebaseProjectOptions,
} from "./project-rebase.js";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Черновик слоя: contentHash/enabled/order/version/provenance можно не задавать — Studio их нормализует. */
export type StudioLayerDraft = DistributiveOmit<
  ProjectLayer,
  "contentHash" | "enabled" | "order" | "version" | "provenance"
> & {
  version?: string;
  enabled?: boolean;
  order?: number;
  provenance?: ProjectProvenance;
};

export interface StudioLayerUpdate {
  name?: string;
  description?: string;
  version?: string;
  enabled?: boolean;
  order?: number;
  provenance?: ProjectProvenance;
  changes?: ProjectLayer["changes"];
}

export interface StudioProjectCheck {
  compatible: boolean;
  gameMatches: boolean;
  baseHashMatches: boolean;
  errors: string[];
}

export class StudioProjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioProjectError";
  }
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function freezeJson<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) freezeJson(entry);
    Object.freeze(value);
  }
  return value;
}

const STUDIO_PROVENANCE: ProjectProvenance = {
  source: "manual",
  tool: "studio",
  toolVersion: "0.1.0",
};

/**
 * Редактируемая сессия Studio поверх Base Pack.
 * База неизменяема (deep-freeze); правки существуют только как слои Project.
 */
export class StudioProjectSession {
  private baseValue: BasePack;
  private current: Project;

  private constructor(base: BasePack, project: Project) {
    this.baseValue = freezeJson(base);
    this.current = project;
  }

  /** Создать проект для Base Pack. */
  static create(base: BasePack, options: CreateProjectOptions): StudioProjectSession {
    const parsedBase = freezeJson(parseBasePack(base));
    const project = createProjectForBase(parsedBase, options);
    return new StudioProjectSession(parsedBase, project);
  }

  /** Открыть существующий проект и проверить его привязку к Base Pack. */
  static open(base: BasePack, project: Project | string | unknown): StudioProjectSession {
    const parsedBase = freezeJson(parseBasePack(base));
    const parsedProject = typeof project === "string" ? parseProjectJson(project) : parseProject(project);
    const check = checkProjectBase(parsedProject, parsedBase);
    if (!check.compatible) {
      throw new StudioProjectError(`Project cannot be opened on this base: ${check.errors.join("; ")}`);
    }
    return new StudioProjectSession(parsedBase, parsedProject);
  }

  /** Неизменяемая Base Pack (deep-freeze); попытка мутации бросит TypeError в strict mode. */
  get base(): BasePack {
    return this.baseValue;
  }

  /** Текущий проект (копия, чтобы внешний код не мог обойти seal/contentHash). */
  get project(): Project {
    return cloneJson(this.current);
  }

  get conflictPolicy(): ProjectConflictPolicy {
    return cloneJson(this.current.conflictPolicy);
  }

  layer(layerId: string): ProjectLayer | undefined {
    const layer = this.current.layers.find((entry) => entry.id === layerId);
    return layer ? cloneJson(layer) : undefined;
  }

  checkBase(base: Pick<BasePack, "game" | "contentHash">): StudioProjectCheck {
    return checkProjectBase(this.current, base);
  }

  plan(): ProjectPlan {
    return resolveProjectPlan(this.current);
  }

  /** Добавить слой; id должен быть уникальным, contentHash пересчитывается. */
  addLayer(draft: StudioLayerDraft): Project {
    if (this.current.layers.some((layer) => layer.id === draft.id)) {
      throw new StudioProjectError(`Layer '${draft.id}' already exists in project '${this.current.id}'`);
    }
    const order =
      draft.order ??
      this.current.layers
        .filter((layer) => layer.kind === draft.kind)
        .reduce((max, layer) => Math.max(max, layer.order), -1) + 1;
    const layer = {
      ...draft,
      version: draft.version ?? "1.0.0",
      enabled: draft.enabled ?? true,
      order,
      provenance: draft.provenance ?? {
        ...STUDIO_PROVENANCE,
        baseContentHash: this.current.base.contentHash,
      },
    };
    return this.commitProject({
      ...this.current,
      layers: [...this.current.layers, layer],
    });
  }

  /** Изменить слой (id/kind неизменяемы); contentHash пересчитывается. */
  updateLayer(layerId: string, patch: StudioLayerUpdate): Project {
    const index = this.current.layers.findIndex((layer) => layer.id === layerId);
    if (index < 0) throw new StudioProjectError(`Layer '${layerId}' not found in project '${this.current.id}'`);
    const existing = this.current.layers[index];
    const updated: Record<string, unknown> = { ...existing };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) updated[key] = value;
    }
    updated.id = existing.id;
    updated.kind = existing.kind;
    const layers = this.current.layers.map((layer, layerIndex) =>
      layerIndex === index ? (updated as unknown as ProjectLayer) : layer,
    );
    return this.commitProject({ ...this.current, layers });
  }

  /** Удалить слой и явные разрешения, ссылающиеся на него. */
  removeLayer(layerId: string): Project {
    if (!this.current.layers.some((layer) => layer.id === layerId)) {
      throw new StudioProjectError(`Layer '${layerId}' not found in project '${this.current.id}'`);
    }
    const resolutions = this.current.conflictPolicy.resolutions.filter(
      (resolution) => resolution.layerId !== layerId,
    );
    return this.commitProject({
      ...this.current,
      layers: this.current.layers.filter((layer) => layer.id !== layerId),
      conflictPolicy: { ...this.current.conflictPolicy, resolutions },
    });
  }

  setConflictPolicy(policy: ProjectConflictPolicy): Project {
    return this.commitProject({
      ...this.current,
      conflictPolicy: {
        onConflict: policy.onConflict,
        resolutions: policy.resolutions,
      },
    });
  }

  /**
   * Перебазировать проект на новую версию Base Pack (та же игра).
   * Слои сохраняются и переносятся на новые цели/открытую логику; конфликты
   * возвращаются в ProjectRebaseError (или в warnings при onConflict: "keep").
   */
  rebase(newBase: BasePack, options: RebaseProjectOptions = {}): Project {
    const parsedBase = freezeJson(parseBasePack(newBase));
    const previousBase =
      options.previousBase ??
      (this.baseValue.contentHash === this.current.base.contentHash ? this.baseValue : undefined);
    const next = rebaseProjectToBase(this.current, parsedBase, {
      ...options,
      ...(previousBase !== undefined ? { previousBase } : {}),
    });
    this.current = next;
    this.baseValue = parsedBase;
    return cloneJson(next);
  }

  serialize(): string {
    return `${JSON.stringify(this.current, null, 2)}\n`;
  }

  private commitProject(input: unknown): Project {
    const sealed = sealProject(input);
    this.current = sealed;
    return cloneJson(sealed);
  }
}

/** Создать Studio-сессию для Base Pack. */
export function createStudioProject(
  base: BasePack,
  options: CreateProjectOptions,
): StudioProjectSession {
  return StudioProjectSession.create(base, options);
}

/** Открыть проект в Studio (с проверкой совместимости с Base Pack). */
export function openStudioProject(
  base: BasePack,
  project: Project | string | unknown,
): StudioProjectSession {
  return StudioProjectSession.open(base, project);
}
