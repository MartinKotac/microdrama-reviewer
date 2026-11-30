interface OpenRouterUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  cost?: number;
}

export interface StageUsage {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  models: string[];
}

export class Usage {
  readonly stages = new Map<string, StageUsage>();

  add(stage: string, model: string, usage: OpenRouterUsage | undefined) {
    const entry = this.stages.get(stage) ?? { calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, models: [] };
    entry.calls += 1;
    entry.promptTokens += usage?.prompt_tokens ?? 0;
    entry.completionTokens += usage?.completion_tokens ?? 0;
    entry.costUsd += usage?.cost ?? 0;
    if (!entry.models.includes(model)) entry.models.push(model);
    this.stages.set(stage, entry);
  }

  merge(stage: string, other: StageUsage) {
    const entry = this.stages.get(stage) ?? { calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, models: [] };
    entry.calls += other.calls;
    entry.promptTokens += other.promptTokens;
    entry.completionTokens += other.completionTokens;
    entry.costUsd += other.costUsd;
    for (const model of other.models) if (!entry.models.includes(model)) entry.models.push(model);
    this.stages.set(stage, entry);
  }

  get totalUsd(): number {
    let total = 0;
    for (const entry of this.stages.values()) total += entry.costUsd;
    return total;
  }

  toJSON(): Record<string, StageUsage> {
    return Object.fromEntries(this.stages);
  }
}
