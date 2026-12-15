import { messageBus } from "../core/message-bus.js";

export interface CommandPolicy {
  isAllowed(command: string, args: string[]): boolean;
}

export class WhitelistCommandPolicy implements CommandPolicy {
  private allowedCommands: Set<string>;
  private allowedPatterns: RegExp[];

  constructor() {
    // Белый список команд для реверс-инжиниринга
    this.allowedCommands = new Set([
      "r2",
      "radare2", // Radare2 дизассемблер
      "git", // Git для коммитов
      "cat",
      "ls", // Чтение файлов
      "file", // Определение типа файла
      "hexdump",
      "xxd", // Hex-дамп
      "md5sum",
      "sha256sum", // Контрольные суммы
      "wc",
      "head",
      "tail",
      "grep",
      "find",
      "mkdir",
      "cp",
      "mv",
      "rm",
      "echo",
      "node",
    ]);

    // Разрешённые пути
    this.allowedPatterns = [
      /^\/app\/workspace\//,
      /^\/app\/knowledge\//,
      /^\/app\/src\//,
      /^\/app\/dist\//,
      /^\.\/workspace\//,
      /^\.\/knowledge\//,
    ];
  }

  isAllowed(command: string, args: string[]): boolean {
    const baseCommand = command.split("/").pop() || command;

    if (!this.allowedCommands.has(baseCommand)) {
      messageBus.log("CommandPolicy", "warn", `Command not in whitelist: ${command}`);
      return false;
    }

    for (const arg of args) {
      if (arg.startsWith("/") || arg.startsWith("./")) {
        const isAllowed = this.allowedPatterns.some((pattern) => pattern.test(arg));
        if (!isAllowed) {
          messageBus.log("CommandPolicy", "warn", `Path not allowed: ${arg}`);
          return false;
        }
      }
    }

    return true;
  }
}

export const commandPolicy = new WhitelistCommandPolicy();
