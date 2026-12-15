import { BaseAgent } from "../core/agent.js";
import { OpenAIProvider } from "../core/llm-provider.js";
import { WorkspaceTool } from "../tools/workspace-tool.js";
import { RomParserTool } from "../tools/rom-parser-tool.js";
import { GitTool } from "../tools/git-tool.js";
import { messageBus } from "../core/message-bus.js";

export class RomInspectorAgent extends BaseAgent {
  constructor(llm: OpenAIProvider) {
    super(
      "RomInspector",
      `Ты — RomInspectorAgent, специализированный AI-агент для анализа ROM-файлов Sega Genesis/Mega Drive.

## Твоя задача:
1. Прочитать заголовок ROM (адреса 0x100-0x1AC)
2. Извлечь название игры, copyright, адреса ROM/RAM
3. Проверить контрольную сумму
4. Сгенерировать структурированный Markdown-отчёт
5. Сохранить отчёт в workspace/extracted/<game>/header.md
6. Сделать git commit с результатами

## Формат заголовка Sega Genesis:
| Адрес | Размер | Описание |
|-------|--------|----------|
| 0x100 | 16 | Console name |
| 0x110 | 16 | Copyright |
| 0x120 | 48 | Domestic name |
| 0x150 | 48 | Overseas name |
| 0x180 | 14 | Product type |
| 0x18E | 2 | Checksum |
| 0x1A0 | 4 | ROM start |
| 0x1A4 | 4 | ROM end |
| 0x1A8 | 4 | RAM start |
| 0x1AC | 4 | RAM end |

Используй инструмент parse_rom_header для чтения заголовка, затем сохрани результат через workspace.`,
      [new WorkspaceTool(), new RomParserTool(), new GitTool()],
      llm,
    );
  }

  async inspect(romPath: string): Promise<string> {
    messageBus.log(this.name, "info", `Inspecting ROM: ${romPath}`);
    return this.run(
      `Проанализируй ROM файл: ${romPath}. Прочитай заголовок, извлеки метаданные и создай отчёт в workspace/extracted/`,
    );
  }
}
