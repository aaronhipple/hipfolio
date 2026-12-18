export type LibraryDialog =
  | { kind: 'bulkNewSetlist' }
  | { kind: 'bulkNewProject' }
  | { kind: 'merge' }
  | { kind: 'bulkMetadata' }
  | { kind: 'editProject'; projectId: string }
  | { kind: 'deletePacket'; pdfId: string };
