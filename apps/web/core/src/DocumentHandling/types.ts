/** Provider-neutral representation of one uploaded or derived document part. */
export interface VectraAttachmentRecord {
  name: string;
  kind?: string;
  mime?: string;
  text?: string;
  /** Raw file bytes for image attachments, so tools can re-display them. */
  base64?: string;
  /** Display-only bytes retained after base64 is released from the prompt path (e.g. post-OCR); never sent to models. */
  viewBase64?: string;
  width?: number;
  height?: number;
  pageNumber?: number;
  pageClassification?: string;
  ocrRequired?: boolean;
}

/** One table column: the key used in row objects and the heading shown to the user. */
export interface DocumentTableColumn {
  key: string;
  header: string;
}

/** The data needed to draw one extracted-information table. */
export interface DocumentTableInput {
  title?: string;
  columns: DocumentTableColumn[];
  rows: Array<Record<string, unknown>>;
  matchKeys?: string[];
  sources?: string[];
}
