import type { AppContext } from "../app.js";

export interface ModelsInput {
  filter?: string;
}

export async function modelsTool(
  ctx: AppContext,
  input: ModelsInput
): Promise<{ models: string[]; total: number }> {
  const models = await ctx.cli.models();
  const filter = input.filter?.trim().toLowerCase();
  const filtered = filter ? models.filter((model) => model.toLowerCase().includes(filter)) : models;
  return { models: filtered, total: filtered.length };
}
