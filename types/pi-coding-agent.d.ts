// Minimal type stubs for Pi's packages, enough for `tsc --noEmit`. Pi provides the real modules at runtime;
// signatures follow @earendil-works/pi-coding-agent 0.84.
declare module '@earendil-works/pi-coding-agent' {
  export interface ExtensionAPI {
    on(event: string, handler: (...args: any[]) => any): void;
    registerTool?(options: any): void;
    tool?(options: any): void;
    [key: string]: any;
  }
  export function isBashToolResult(e: any): boolean;
}

declare module '@earendil-works/pi-tui' {
  export const Key: Record<string, any>;
  export function matchesKey(data: string, key: any): boolean;
  export function truncateToWidth(text: string, width: number, ellipsis?: string): string;
}
