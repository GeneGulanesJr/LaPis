// Minimal type stubs for Pi's packages, enough for `tsc --noEmit`. Pi provides the real modules at runtime;
// signatures follow @earendil-works/pi-coding-agent 0.84 (messages are loosely typed here).
declare module '@earendil-works/pi-coding-agent' {
  export interface ExtensionAPI {
    on(event: string, handler: (...args: any[]) => any): void;
    registerTool?(options: any): void;
    tool?(options: any): void;
    [key: string]: any;
  }
  export interface CompactionDetails {
    readFiles: string[];
    modifiedFiles: string[];
  }
  export interface FileOperations {
    read: Set<string>;
    written: Set<string>;
    edited: Set<string>;
  }
  export function serializeConversation(messages: any[]): string;
  export function convertToLlm(messages: any[]): any[];
  export function isBashToolResult(e: any): boolean;
}

declare module '@earendil-works/pi-agent-core' {
  export type AgentMessage = any;
}

declare module '@earendil-works/pi-tui' {
  export const Key: Record<string, any>;
  export function matchesKey(data: string, key: any): boolean;
  export function truncateToWidth(text: string, width: number, ellipsis?: string): string;
}
