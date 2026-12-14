/**
 * Self-contained structural TypeScript types matching Pi 1.9.1's extension API.
 * Keeps the extension free of runtime dependencies so `node --test` runs directly.
 */

export type ExtensionMode = "tui" | "rpc" | "json" | "print";
export type InputSource = "interactive" | "rpc" | "extension";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface AutocompleteItem {
  value: string;
  label: string;
  description?: string;
}

export interface UsageCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  totalFromProvider?: boolean;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  reasoning?: number;
  imageOutput?: number;
  totalTokens: number;
  cost: UsageCost;
}

export interface TextContent {
  type: "text";
  text: string;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface UserMessage {
  role: "user";
  content: string | Array<TextContent | ImageContent>;
  timestamp?: number;
}

export interface AssistantMessage {
  role: "assistant";
  provider: string;
  model: string;
  responseModel?: string;
  thinkingLevel?: ThinkingLevel;
  usage: Usage;
  stopReason: string;
  timestamp?: number;
  durationMs?: number;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  usage?: Usage;
  isError: boolean;
  timestamp?: number;
  durationMs?: number;
}

export interface OtherAgentMessage {
  role: string;
  timestamp?: number;
  usage?: Usage;
  [key: string]: unknown;
}

export type AgentMessage = UserMessage | AssistantMessage | ToolResultMessage | OtherAgentMessage;

export interface SessionHeader {
  type: "session";
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

export interface UsageEntry {
  type: "usage";
  id: string;
  parentId: string | null;
  timestamp: string;
  kind: string;
  provider: string;
  model: string;
  usage: Usage;
  note?: string;
}

export interface CompactionEntry {
  type: "compaction";
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  usage?: Usage;
  fromHook?: boolean;
}

export interface BranchSummaryEntry {
  type: "branch_summary";
  id: string;
  parentId: string | null;
  timestamp: string;
  fromId: string;
  summary: string;
  usage?: Usage;
  fromHook?: boolean;
}

export interface OtherSessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  [key: string]: unknown;
}

export type SessionEntry = UsageEntry | CompactionEntry | BranchSummaryEntry | OtherSessionEntry;

export interface ReadonlySessionManager {
  getCwd(): string;
  getSessionId(): string;
  getSessionFile(): string | undefined;
  getHeader(): SessionHeader | null;
  getEntries(): SessionEntry[];
  getSessionName(): string | undefined;
}

export interface ExtensionUIContext {
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface ModelRef {
  id: string;
  provider?: string;
}

export interface ExtensionContext {
  ui: ExtensionUIContext;
  mode: ExtensionMode;
  hasUI: boolean;
  cwd: string;
  sessionManager: ReadonlySessionManager;
  model: ModelRef | undefined;
  thinkingLevel?: ThinkingLevel;
}

export type ExtensionCommandContext = ExtensionContext;

export interface SessionStartEvent {
  type: "session_start";
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}

export interface SessionInfoChangedEvent {
  type: "session_info_changed";
  name: string | undefined;
}

export interface SessionCompactEvent {
  type: "session_compact";
  compactionEntry: CompactionEntry;
  fromExtension: boolean;
  reason: "manual" | "threshold" | "overflow";
  willRetry: boolean;
}

export interface SessionTreeEvent {
  type: "session_tree";
  newLeafId: string | null;
  oldLeafId: string | null;
  summaryEntry?: BranchSummaryEntry;
  fromExtension?: boolean;
}

export interface SessionShutdownEvent {
  type: "session_shutdown";
  reason: "quit" | "reload" | "new" | "resume" | "fork";
  targetSessionFile?: string;
}

export interface AfterProviderResponseEvent {
  type: "after_provider_response";
  status: number;
  headers: Record<string, string>;
}

export interface AgentStartEvent {
  type: "agent_start";
}

export interface AgentSettledEvent {
  type: "agent_settled";
  aborted: boolean;
}

export interface UIPromptStartEvent {
  type: "ui_prompt_start";
  reason: "ui_prompt";
  kind: "select" | "confirm" | "input" | "editor" | "custom";
  title?: string;
}

export interface UIPromptEndEvent {
  type: "ui_prompt_end";
  reason: "ui_prompt";
  kind: "select" | "confirm" | "input" | "editor" | "custom";
  title?: string;
}

export interface TurnEndEvent {
  type: "turn_end";
  turnIndex: number;
  message: AgentMessage;
  toolResults: ToolResultMessage[];
}

export interface MessageEndEvent {
  type: "message_end";
  message: AgentMessage;
}

export interface ToolCallEvent {
  type: "tool_call";
  toolCallId: string;
  toolName: string;
  parentToolCallId?: string;
  input: Record<string, unknown>;
}

export interface ToolExecutionStartEvent {
  type: "tool_execution_start";
  toolCallId: string;
  toolName: string;
  args: unknown;
  parentToolCallId?: string;
}

export interface ToolExecutionEndEvent {
  type: "tool_execution_end";
  toolCallId: string;
  toolName: string;
  result: { usage?: Usage; [key: string]: unknown } | unknown;
  isError: boolean;
  durationMs?: number;
  parentToolCallId?: string;
}

export interface ToolResultEvent {
  type: "tool_result";
  toolCallId: string;
  toolName: string;
  parentToolCallId?: string;
  isError: boolean;
  usage?: Usage;
}

export interface InputEvent {
  type: "input";
  text: string;
  images?: ImageContent[];
  source: InputSource;
  streamingBehavior?: "steer" | "followUp";
}

export interface ExtensionAPI {
  on(event: "session_start", handler: (event: SessionStartEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "session_info_changed", handler: (event: SessionInfoChangedEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "session_compact", handler: (event: SessionCompactEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "session_tree", handler: (event: SessionTreeEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "session_shutdown", handler: (event: SessionShutdownEvent, ctx: ExtensionContext) => Promise<void> | void): () => void;
  on(event: "after_provider_response", handler: (event: AfterProviderResponseEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "agent_start", handler: (event: AgentStartEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "agent_settled", handler: (event: AgentSettledEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "ui_prompt_start", handler: (event: UIPromptStartEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "ui_prompt_end", handler: (event: UIPromptEndEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "turn_end", handler: (event: TurnEndEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "message_end", handler: (event: MessageEndEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "tool_call", handler: (event: ToolCallEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "tool_execution_start", handler: (event: ToolExecutionStartEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "tool_execution_end", handler: (event: ToolExecutionEndEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "tool_result", handler: (event: ToolResultEvent, ctx: ExtensionContext) => void): () => void;
  on(event: "input", handler: (event: InputEvent, ctx: ExtensionContext) => void): () => void;
  registerCommand(
    name: string,
    options: {
      description?: string;
      getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
    },
  ): void;
}

export type ExtensionFactory = (pi: ExtensionAPI) => void;
