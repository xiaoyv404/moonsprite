import type { WorkspaceState } from './workspace-state'

// The root store supplies the factory to keep command modules independent of
// the Zustand singleton. Nested commands share the same document-bound get/set.
let forDocument: (id: string) => WorkspaceState
export function registerDocumentCommandFactory(factory: typeof forDocument): void { forDocument = factory }
export function workspaceForDocument(id: string): WorkspaceState { return forDocument(id) }
