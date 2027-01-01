// Send to Google Drive and OneDrive: the words the parts share.

export type SendService = 'drive' | 'onedrive' | 'dropbox' | 'box' | 'webdav';
export type SendScope = 'selection' | 'page' | 'section' | 'notebook';
/** `gdoc`, `gsheet`, and `gslides` are Office files that Drive turns into Google's own as it takes them. */
export type SendFormat = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'gdoc' | 'gsheet' | 'gslides' | 'png';

export interface RemoteFolder {
  id: string;
  name: string;
}

/** A file made on this PC, in the transfer folder, ready to send. */
export interface LocalFile {
  /** A name in the transfer folder, or a path inside it. */
  file: string;
  name: string;
  mime: string;
  /** The names of the whole pages the export left out, as words for a message. */
  leftOut?: string;
}

export interface Sent {
  id: string;
  name: string;
  link: string;
  /** What the service calls this version of the content, to tell later whether someone changed it there. */
  version?: string | undefined;
}

/** A file at the service as it is now. */
export interface RemoteState {
  version?: string | undefined;
  /** When it last changed there. */
  modified?: string | undefined;
}

/** A service as the Send to flow uses it. */
export interface Destination {
  service: SendService;
  /** The folders inside a folder; null is the top. */
  folders(parent: string | null): Promise<RemoteFolder[]>;
  /** Sends a new file. `convertTo` is the type of Google file an Office file becomes, or null to keep it as it is. */
  send(local: LocalFile, folder: string | null, convertTo: string | null): Promise<Sent>;
  /** Replaces the content of a file sent before. */
  replace(local: LocalFile, remote: string): Promise<Sent>;
  /** What a file sent before is now, or null when it is gone. */
  stateOf(remote: string): Promise<RemoteState | null>;
}

/** A page, section, or notebook that is linked to the file it was sent as. */
export interface SentCopy {
  service: SendService;
  remote: string;
  name: string;
  link: string;
  /** The page, section, or notebook that was sent. */
  node: string;
  scope: Exclude<SendScope, 'selection'>;
  format: SendFormat;
  folder: string;
  sentAt: string;
  /** The version that was sent. An older OpenNote's copy has none, and then the times tell. */
  version?: string | undefined;
  /** The account it was sent from. A copy without one (an older version's) is never sent again. */
  account?: string;
  /** The person was told this copy stopped updating because the notes are protected. */
  warnedProtected?: boolean;
  /** The person was told this copy stopped updating because someone changed it at the service. */
  warnedChanged?: boolean;
}

export const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/** What each Office type is as a file, and the Google file Drive makes of it. */
export const OFFICE: Record<'docx' | 'xlsx' | 'pptx', { mime: string; convertTo: string }> = {
  docx: { mime: DOCX, convertTo: 'application/vnd.google-apps.document' },
  xlsx: { mime: XLSX, convertTo: 'application/vnd.google-apps.spreadsheet' },
  pptx: { mime: PPTX, convertTo: 'application/vnd.google-apps.presentation' },
};

/** The Office type a format is made from, and whether Drive converts it. Null for a PDF or a picture. */
export function officeOf(format: SendFormat): { type: 'docx' | 'xlsx' | 'pptx'; convert: boolean } | null {
  switch (format) {
    case 'docx':
    case 'xlsx':
    case 'pptx':
      return { type: format, convert: false };
    case 'gdoc':
      return { type: 'docx', convert: true };
    case 'gsheet':
      return { type: 'xlsx', convert: true };
    case 'gslides':
      return { type: 'pptx', convert: true };
    default:
      return null;
  }
}
