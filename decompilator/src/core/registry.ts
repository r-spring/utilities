import type { FormatId, Handler } from './types.js';

export function priorityFor(handler: Handler, format: FormatId): number {
  return handler.formatPriority?.[format] ?? handler.priority;
}

export class HandlerRegistry {
  private readonly byId = new Map<string, Handler>();

  register(handler: Handler): void {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(handler.id)) throw new Error(`Invalid handler id "${handler.id}"`);
    if (this.byId.has(handler.id)) throw new Error(`Handler id "${handler.id}" is already registered`);
    this.byId.set(handler.id, handler);
  }

  get(id: string): Handler | undefined {
    return this.byId.get(id);
  }

  /** Handlers for a format, best first. */
  candidatesFor(format: FormatId): Handler[] {
    return this.all()
      .filter((h) => h.formats.includes(format))
      .sort((a, b) => priorityFor(b, format) - priorityFor(a, format));
  }

  all(): Handler[] {
    return [...this.byId.values()];
  }

  hasHandlerFor(format: FormatId): boolean {
    return this.all().some((h) => h.formats.includes(format));
  }
}
