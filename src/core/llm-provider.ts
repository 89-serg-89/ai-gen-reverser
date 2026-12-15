import OpenAI from "openai";
import { zodResponseFormat } from "openai/helpers/zod";
import type { ZodTypeAny } from "zod";
import { LLMConfig, Message } from "../types/index.js";
import { ModelCapabilitiesStore } from "./model-capabilities.js";
import { LLMError } from "./llm-errors.js";

export interface CallOptions {
  maxTokens?: number;
}
export interface JsonSpec {
  schema: ZodTypeAny;
  name: string;
}
export interface LLMProvider {
  chat(messages: Message[], opts?: CallOptions): Promise<string>;
  chatJSON(messages: Message[], spec: JsonSpec, opts?: CallOptions): Promise<string>;
}

type Mode = "json_schema" | "json_object" | "text";
const modeByModel = new Map<string, Mode>();
const warned = new Set<string>();
const warnOnce = (m: string) => {
  if (!warned.has(m)) {
    warned.add(m);
    console.warn(`⚠️ ${m}`);
  }
};

export class LLMProviderFactory {
  private static stores = new Map<string, ModelCapabilitiesStore>();
  static create(config: LLMConfig): LLMProvider {
    const baseURL = config.additionalConfig?.baseURL ?? "https://api.polza.ai/v1";
    let store = this.stores.get(baseURL);
    if (!store) {
      store = new ModelCapabilitiesStore(baseURL);
      this.stores.set(baseURL, store);
    }
    return new PolzaProvider(config, store);
  }
}

type Attempt =
  | { ok: true; text: string }
  | {
      ok: false;
      code: "budget" | "refusal" | "api";
      message: string;
      finishReason?: string | null;
      usage?: unknown;
      status?: number;
    };

class PolzaProvider implements LLMProvider {
  private client: OpenAI;
  constructor(
    private config: LLMConfig,
    private caps: ModelCapabilitiesStore,
  ) {
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.additionalConfig?.baseURL,
      timeout: Number(process.env.LLM_TIMEOUT_MS ?? 120_000),
      maxRetries: Number(process.env.LLM_MAX_RETRIES ?? 2),
    });
  }

  chat(messages: Message[], opts: CallOptions = {}): Promise<string> {
    return this.send(messages, opts, undefined);
  }

  async chatJSON(messages: Message[], spec: JsonSpec, opts: CallOptions = {}): Promise<string> {
    if (process.env.LLM_STRUCTURED === "off") return this.send(messages, opts, undefined);

    const caps = await this.caps.get(this.config.modelName);
    let mode = modeByModel.get(this.config.modelName);
    if (!mode) {
      mode = this.caps.supports(caps, "structured_outputs")
        ? "json_schema"
        : this.caps.supports(caps, "response_format")
          ? "json_object"
          : "text";
      modeByModel.set(this.config.modelName, mode);
      console.log(
        `🧩 [LLM] ${this.config.modelName}: режим ${mode}${caps.known ? "" : " (каталог недоступен, проверяю на живом запросе)"}`,
      );
    }

    for (;;) {
      let format: unknown;
      if (mode === "json_schema") {
        try {
          format = zodResponseFormat(spec.schema, spec.name);
        } catch (e) {
          warnOnce(
            `${this.config.modelName}: не собрал json_schema (${e instanceof Error ? e.message : e}) → json_object`,
          );
          modeByModel.set(this.config.modelName, (mode = "json_object"));
          continue;
        }
      } else if (mode === "json_object") {
        format = { type: "json_object" };
      }

      try {
        return await this.send(messages, opts, format);
      } catch (e) {
        const downgradeable =
          e instanceof LLMError &&
          e.code === "api" &&
          mode !== "text" &&
          (e.details?.status === 400 || e.details?.status === 422) &&
          /response_format|json_schema|structured|schema/i.test(e.message);
        if (!downgradeable) throw e;

        const next: Mode = mode === "json_schema" ? "json_object" : "text";
        warnOnce(`${this.config.modelName}: ${mode} не принят → ${next}. ${e instanceof Error ? e.message : e}`);
        modeByModel.set(this.config.modelName, (mode = next));
      }
    }
  }

  private async send(messages: Message[], opts: CallOptions, responseFormat: unknown): Promise<string> {
    const maxTokens = opts.maxTokens ?? this.config.maxTokens; // лимит не правим

    try {
      const caps = await this.caps.get(this.config.modelName);
      if (caps.known && caps.maxOutputTokens && maxTokens > caps.maxOutputTokens) {
        warnOnce(
          `${this.config.modelName}: max_tokens=${maxTokens} выше лимита модели (${caps.maxOutputTokens}) — ответ может обрезаться`,
        );
      }
    } catch {}

    const params: Record<string, unknown> = {
      model: this.config.modelName,
      messages,
      temperature: this.config.temperature,
      max_tokens: maxTokens,
    };
    if (this.config.reasoning) params.reasoning = { effort: this.config.reasoning.effort };
    if (responseFormat) params.response_format = responseFormat;

    const r = await this.request(params);
    if (r.ok) return r.text;
    throw new LLMError(r.message, r.code, {
      model: this.config.modelName,
      finishReason: r.finishReason,
      maxTokens,
      usage: r.usage,
      status: r.status,
    });
  }

  private async request(params: Record<string, unknown>): Promise<Attempt> {
    let c: any;
    try {
      c = await this.client.chat.completions.create(params as any);
    } catch (e: any) {
      return { ok: false, code: "api", message: e?.message ?? String(e), status: e?.status };
    }
    const ch = c.choices?.[0];
    const text: string = ch?.message?.content ?? "";
    const finishReason = ch?.finish_reason ?? null;

    if (ch?.message?.refusal)
      return { ok: false, code: "refusal", message: `Модель отказалась: ${ch.message.refusal}`, finishReason };
    if (finishReason === "content_filter")
      return { ok: false, code: "refusal", message: "Ответ остановлен контент-фильтром", finishReason };
    if (finishReason === "length")
      return {
        ok: false,
        code: "budget",
        message: `ответ обрезан по лимиту токенов (max_tokens=${params.max_tokens})`,
        finishReason,
        usage: c.usage,
      };
    if (!text.trim())
      return {
        ok: false,
        code: "budget",
        message: "модель вернула пустой content (бюджет вывода исчерпан рассуждениями?)",
        finishReason,
        usage: c.usage,
      };
    return { ok: true, text };
  }
}
