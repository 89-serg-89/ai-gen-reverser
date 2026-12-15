export interface ModelCapabilities {
  id: string;
  known: boolean; // false = каталог не ответил, ничего не предполагаем
  contextLength?: number;
  maxOutputTokens?: number;
  supportedParameters: string[];
  topProvider?: string;
}

const mem = new Map<string, ModelCapabilities>();

export class ModelCapabilitiesStore {
  constructor(private baseURL: string) {}

  async get(id: string): Promise<ModelCapabilities> {
    const hit = mem.get(id);
    if (hit) return hit;
    const caps = await this.fetchCatalog(id);
    mem.set(id, caps);
    return caps;
  }

  /** для будущего (б): поддержка параметра; если не знаем — не блокируем */
  supports(c: ModelCapabilities, param: string): boolean {
    return !c.known || c.supportedParameters.includes(param);
  }

  private async fetchCatalog(id: string): Promise<ModelCapabilities> {
    try {
      const url = `${this.baseURL.replace(/\/+$/, "")}/models/${id}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d: any = await r.json();
      const tp = d.top_provider ?? {};
      return {
        id,
        known: true,
        contextLength: d.context_length,
        maxOutputTokens: d.max_completion_tokens,
        supportedParameters: tp.supported_parameters ?? [],
        topProvider: tp.name,
      };
    } catch (e) {
      console.warn(`⚠️ Каталог недоступен для ${id}: ${e instanceof Error ? e.message : e}`);
      return { id, known: false, supportedParameters: [] };
    }
  }
}
