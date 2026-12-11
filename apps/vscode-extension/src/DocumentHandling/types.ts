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

/** One table column: `key` is the field to read from each row, `header` is the heading shown. */
export interface DocumentTableColumn {
  key: string;
  header: string;
}

/** Everything needed to draw a table of extracted information. */
export interface DocumentTableInput {
  title?: string;
  columns: DocumentTableColumn[];
  rows: Array<Record<string, unknown>>;
  /** Columns that identify the same item across rows, used to fill in missing cells. */
  matchKeys?: string[];
  /** Names of the documents the data came from, shown beside the title. */
  sources?: string[];
}
