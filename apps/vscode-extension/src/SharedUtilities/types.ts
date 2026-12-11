export type AgentMode = 'agent' | 'ask' | 'selection';
/** Controls whether workspace-changing agent tools pause for human approval. */
export type PermissionMode = 'ask' | 'full';
/** The model sources Vectra can use, from models run on this computer to online services. */
export type ProviderId = 'llamaCpp' | 'ollama' | 'chatgpt' | 'openai' | 'anthropic' | 'gemini' | 'openaiCompatible';
/** Document types Vectra can read text from. */
export type SupportedDocumentFormat = 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'rtf';
/** Document types Vectra can also create and edit. */
export type WritableDocumentFormat = 'pdf' | 'docx';

/** A file given to the model along with a prompt. */
export interface Attachment {
  id: string;
  name: string;
  /** Content type, such as "image/png" or "application/pdf". */
  mime: string;
  size: number;
  kind: 'text' | 'image' | 'pdf' | 'document' | 'binary';
  /** Whether the user picked the file or it was loaded from the open project. */
  source?: 'picker' | 'workspace';
  path?: string;
  /** Readable text taken from the file, when there is any. */
  text?: string;
  /** The file's original bytes, encoded as text so they can be sent in a request. */
  base64?: string;
}

/** One message in the chat history. */
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: number;
  mode?: AgentMode;
  /** Short descriptions of the attached files; the file contents are not kept in the history. */
  attachments?: Array<Pick<Attachment, 'id' | 'name' | 'mime' | 'size' | 'kind'>>;
}

/** One model a provider offers: its ID, plus an optional display name and extra detail. */
export interface ModelInfo { id: string; label?: string; detail?: string }
/**
 * `structured` defaults to true. Set it to false for conversational turns so
 * providers that can pin a JSON schema return natural prose instead.
 */
/** `reasoning: 'minimal'` marks a turn that must not cost an extended thinking pass (greetings, small talk). */
export interface ProviderRequest { systemPrompt: string; userPrompt: string; model: string; attachments?: Attachment[]; structured?: boolean; reasoning?: 'minimal'; /** Upper limit on the reply length in tokens, for callers that need a fast, short answer. */ maxTokens?: number; signal?: AbortSignal; onDelta?: (delta: string) => void; onThinking?: (delta: string) => void }
/** One message in a tool-calling conversation, including tool requests and tool results. */
export interface NativeToolMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; toolCallId?: string; toolCalls?: NativeToolCall[] }
/** The model asking for one tool to be run with the given arguments. */
export interface NativeToolCall { id: string; name: string; args: Record<string, unknown> }
/** A tool described to the model: its name, what it does, and the arguments it accepts. */
export interface NativeToolDefinition { name: string; description?: string; parameters: unknown }
/** A request that lets the model answer in text or ask for tools to be run. */
export interface NativeToolRequest { messages: NativeToolMessage[]; tools: NativeToolDefinition[]; model: string; signal?: AbortSignal }
/** The model's reply to such a request: its text and the tools it asked for. */
export interface NativeToolResult { text: string; toolCalls: NativeToolCall[] }
/** What every model provider must be able to do; tool calling (`completeWithTools`) is optional. */
export interface TextProvider { readonly id: ProviderId; complete(request: ProviderRequest): Promise<string>; completeWithTools?(request: NativeToolRequest): Promise<NativeToolResult>; listModels(signal?: AbortSignal): Promise<ModelInfo[]>; testConnection(signal?: AbortSignal): Promise<string> }

/** A complete file included in one reviewed, multi-file proposal batch. */
export interface ProposedFileInput {
  path: string;
  content: string;
  reason?: string;
}

/** One entry in the agent's to-do list for the current task. */
export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/** One step of a plan the agent proposes before doing the work. */
export interface PlanStep {
  id: string;
  text: string;
}

/** Whether the user has answered the plan yet, and how. */
export type PlanStatus = 'pending' | 'approved' | 'rejected';

/** A list of steps the agent wants approved before it starts. */
export interface Plan {
  id: string;
  steps: PlanStep[];
  reason?: string;
  status: PlanStatus;
  /** Counts how many times the plan has been rewritten. */
  revision: number;
  createdAt: number;
}

/** Every tool the agent can ask for; `type` names the tool and the other fields are its inputs. */
export type AgentAction =
  // Looking at the project: listing, reading, searching, and checking problems and git state.
  | { type: 'workspace_summary'; path?: string }
  | { type: 'list_directory'; path?: string; maxResults?: number; maxDepth?: number }
  | { type: 'list_files'; path?: string; glob?: string; maxResults?: number }
  | { type: 'read_file'; path: string; startLine?: number; endLine?: number }
  | { type: 'read_files'; paths: string[]; startLine?: number; endLine?: number }
  | { type: 'read_document'; path: string }
  | { type: 'inspect_file'; path: string }
  | { type: 'search_text'; query: string; path?: string; glob?: string; maxResults?: number; caseSensitive?: boolean }
  | { type: 'get_diagnostics'; path?: string }
  | { type: 'git_status' }
  | { type: 'git_diff'; path?: string; staged?: boolean }
  // Changing files, documents and folders.
  | { type: 'create_file'; path: string; content: string; reason?: string }
  | { type: 'propose_file'; path: string; content: string; reason?: string }
  | { type: 'propose_files'; files: ProposedFileInput[]; reason?: string }
  | { type: 'replace_lines'; path: string; startLine: number; endLine: number; content: string; reason?: string }
  | { type: 'delete_lines'; path: string; startLine: number; endLine: number; reason?: string }
  | { type: 'insert_lines'; path: string; line: number; content: string; position?: 'before' | 'after'; reason?: string }
  | { type: 'create_document'; path: string; content: string; title?: string; reason?: string }
  | { type: 'edit_document'; path: string; content: string; title?: string; reason?: string }
  | { type: 'delete_file'; path: string; reason?: string }
  | { type: 'create_directory'; path: string; reason?: string }
  | { type: 'rename_path'; path: string; destinationPath: string; reason?: string }
  | { type: 'move_path'; path: string; destinationPath: string; reason?: string }
  | { type: 'copy_path'; path: string; destinationPath: string; reason?: string }
  | { type: 'delete_directory'; path: string; recursive?: boolean; reason?: string }
  // Running programs, commands and tests.
  | { type: 'run_file'; path: string; args?: string[]; timeoutMs?: number; reason?: string }
  | { type: 'run_project'; path?: string; timeoutMs?: number; reason?: string }
  | { type: 'run_command'; command: string; cwd?: string; timeoutMs?: number; reason?: string }
  | { type: 'run_tests'; command?: string; cwd?: string; timeoutMs?: number; reason?: string }
  // Planning, looking things up on the web, and handing a sub-task to a helper agent.
  | { type: 'todo_write'; todos: TodoItem[] }
  | { type: 'propose_plan'; steps: string[]; reason?: string }
  | { type: 'web_search'; query: string; maxResults?: number }
  | { type: 'web_fetch'; url: string }
  | { type: 'delegate_task'; task: string; reason?: string };

/** The JSON reply the agent expects from a model: a message, the tools to run, and a "finished" flag. */
export interface AgentEnvelope {
  message: string;
  actions: AgentAction[];
  /** True when the model considers the task complete. */
  done: boolean;
  /** Present when JSON parsed but one or more model-generated actions were not dispatchable. */
  actionError?: string;
}
/** What a proposed change does to a file. */
export type ProposalKind = 'modify' | 'create' | 'delete';
/** Where a proposed change stands; "stale" means the file changed after the proposal was made. */
export type ProposalStatus = 'pending' | 'accepted' | 'rejected' | 'stale' | 'undone';

/** A file change the agent suggests, held for the user to accept or reject. */
export interface EditProposal {
  id: string;
  path: string;
  reason: string;
  kind: ProposalKind;
  /** The file's content when the proposal was made. */
  baseContent: string;
  proposedContent: string;
  /** Fingerprint of `baseContent`, used to notice if the file changed in the meantime. */
  baseHash: string;
  createdAt: number;
  status: ProposalStatus;
  contentType?: 'text' | 'document' | 'binary';
  documentFormat?: SupportedDocumentFormat;
  /** The finished file bytes for documents such as PDF or DOCX, encoded as text. */
  binaryOutputBase64?: string;
  /** Root of the subagent git worktree this proposal belongs to; unset for the real workspace. */
  scope?: string;
}

/** `runId` identifies one subagent instance; `agentId` on an activity is the instance that did it. */
export interface SubagentEvent { event: 'started' | 'finished' | 'failed'; role: string; runId?: string; description?: string; output?: unknown; error?: string }
/** A progress report about one tool run, shown in the work log. */
export interface ToolActivity { event: 'started' | 'finished' | 'failed' | 'note'; runId: string; tool: string; agentId?: string; label?: string; summary?: string; input?: unknown; output?: unknown; error?: string }
/** Model usage of one request. Token counts are estimated from text length (about 4 characters per token). */
export interface RunUsage { provider: ProviderId; model: string; calls: number; inputTokens: number; outputTokens: number }
/** Everything needed to run the agent once; the `on...` functions report progress back to the chat view. */
export interface AgentRunRequest { mode: AgentMode; permissionMode?: PermissionMode; userText: string; history: ChatMessage[]; attachments?: Attachment[]; onProgress?: (message: string) => void; onDelta?: (delta: string) => void; onThinking?: (delta: string) => void; onTodosChanged?: (todos: TodoItem[]) => void; onPlanChanged?: (plan: Plan) => void; onProposalsChanged?: () => void; onSubagentEvent?: (event: SubagentEvent) => void; onToolActivity?: (event: ToolActivity) => void; onUsage?: (usage: RunUsage) => void; signal?: AbortSignal }
/** What a run produces: the final answer and any file changes awaiting review. */
export interface AgentRunResult { text: string; proposals: EditProposal[] }
/** A snapshot of the editor given to the model: open folders and files, the selection, and reported problems. */
export interface WorkspaceContext { workspaceFolders: string[]; workspaceOverview?: string; activeFile?: string; activeLanguage?: string; activeFileContent?: string; selectionText?: string; selectionStartLine?: number; selectionEndLine?: number; openFiles: string[]; diagnostics: string[]; projectInstructions?: string }
