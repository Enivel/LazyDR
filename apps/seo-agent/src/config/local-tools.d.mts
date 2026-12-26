export function toolPath(env?: NodeJS.ProcessEnv, home?: string): string;
export function hasExecutable(name: string, path: string): boolean;
export function dataForSeoReadiness(config: { enabled: boolean; source: "cli" | "manual"; hasCredentials: boolean },
  env?: NodeJS.ProcessEnv, home?: string, path?: string): { enabled: boolean; source: "cli" | "manual"; state: string; message: string };
