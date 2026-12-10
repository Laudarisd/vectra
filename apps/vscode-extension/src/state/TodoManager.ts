// Beginner guide: Handles todo manager responsibilities for Vectra.
import { TodoState } from '../agent/AgentSession';
import { TodoItem } from '../types';

/**
 * Holds the agent's live task checklist for the current session. Full-replace
 * semantics: every todo_write call supplies the complete list, so this class
 * never merges partial updates.
 */
export class TodoManager extends TodoState<TodoItem> {}
