import { Message } from "@ai-gen-reverser/contracts/types.js";

export interface LogEntry {
  timestamp: Date;
  agent: string;
  level: "debug" | "info" | "warn" | "error";
  message: string;
  data?: unknown;
}

export class MessageBus {
  private logs: LogEntry[] = [];
  private listeners: Map<string, ((msg: Message) => void)[]> = new Map();

  log(agent: string, level: LogEntry["level"], message: string, data?: unknown): void {
    const entry: LogEntry = {
      timestamp: new Date(),
      agent,
      level,
      message,
      data,
    };

    this.logs.push(entry);

    const logLine = `[${entry.timestamp.toISOString()}] [${agent}] [${level.toUpperCase()}] ${message}`;

    switch (level) {
      case "error":
        console.error(logLine, data || "");
        break;
      case "warn":
        console.warn(logLine, data || "");
        break;
      case "debug":
        console.debug(logLine, data || "");
        break;
      default:
        console.log(logLine, data || "");
    }
  }

  subscribe(channel: string, listener: (msg: Message) => void): void {
    if (!this.listeners.has(channel)) {
      this.listeners.set(channel, []);
    }
    this.listeners.get(channel)!.push(listener);
  }

  publish(channel: string, message: Message): void {
    const channelListeners = this.listeners.get(channel);
    if (channelListeners) {
      channelListeners.forEach((listener) => listener(message));
    }
  }

  getLogs(): LogEntry[] {
    return [...this.logs];
  }

  clear(): void {
    this.logs = [];
  }
}

export const messageBus = new MessageBus();
