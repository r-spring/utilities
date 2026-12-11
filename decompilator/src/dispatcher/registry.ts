import type { FormatId, Handler } from './types.js';

export class HandlerRegistry {
  private byFormat = new Map<FormatId, Handler[]>();
  private byId = new Map<string, Handler>();

  register(handler: Handler): void {
    if (this.byId.has(handler.id)) {
      throw new Error(`Handler id "${handler.id}" already registered`);
    }
    this.byId.set(handler.id, handler);
    for (const fmt of handler.formats) {
      const list = this.byFormat.get(fmt) ?? [];
      list.push(handler);
      list.sort((a, b) => b.priority - a.priority);
      this.byFormat.set(fmt, list);
    }
  }

  get(id: string): Handler | undefined {
    return this.byId.get(id);
  }

  candidatesFor(format: FormatId): Handler[] {
    return this.byFormat.get(format) ?? [];
  }

  all(): Handler[] {
    return [...this.byId.values()];
  }

  formats(): FormatId[] {
    return [...this.byFormat.keys()];
  }
}
