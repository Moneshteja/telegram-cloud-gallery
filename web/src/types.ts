export type MediaKind = "photo" | "video" | "audio" | "document" | "apk" | "other";

export const MEDIA_PAGE_SIZE = 30;

export type MediaItem = {
  accountId?: string | null;
  accountName?: string | null;
  chatId?: string | null;
  id: number;
  messageId: number;
  kind: MediaKind;
  date: number;
  caption: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  size: number | null;
  groupedId: string | null;
  mime: string | null;
  fileName: string | null;
  fileId: string | null;
  thumbFileId: string | null;
};

export type IndexStatus = {
  running: boolean;
  chatId: string | null;
  mode: "sync" | "full" | null;
  scanned: number;
  added: number;
  error: string | null;
  problems?: string[];
  detail?: string | null;
  report?: string[];
  startedAt: number | null;
  finishedAt: number | null;
};

export type ChatInfo = {
  accountId?: string | null;
  accountName?: string | null;
  id: string;
  title: string;
  kind: "private" | "group" | "channel";
  username: string | null;
  members: number | null;
};

export type UserInfo = {
  id: string;
  name: string;
  username: string | null;
};

export type YearCount = {
  year: string;
  count: number;
};

export type StatusResponse = {
  accounts?: { id: string; name: string; username: string | null; serverSync?: boolean }[];
  connected: boolean;
  user: UserInfo | null;
  error: string | null;
  chat: { id: string; title: string } | null;
  index: IndexStatus;
  indexed: boolean;
        totals: { total: number; photos: number; videos: number; audios: number; documents: number; apks: number; others: number };
};

export type Backend = {
  getStatus(): Promise<StatusResponse>;
  logout(): Promise<void>;
  listChats(): Promise<ChatInfo[]>;
  listStoredChats?(): Promise<ChatInfo[]>;
  selectChat(chatId: string | null, title: string | null): Promise<void>;
  startIndex(mode: "sync" | "full"): Promise<IndexStatus>;
  getIndexStatus(): Promise<IndexStatus>;
  getTimeline(): Promise<YearCount[]>;
  queryMedia(params: URLSearchParams): Promise<{ items: MediaItem[]; nextCursor: string | null; total: number }>;
  prefetchMessages?(items: MediaItem[]): Promise<void>;
  thumbUrl(item: MediaItem): Promise<string | null>;
  fileUrl(item: MediaItem, onProgress?: (loaded: number, total: number | null) => void): Promise<string>;
  streamError?(item: MediaItem): string | null;
  canStreamFile?(item: MediaItem): boolean;
  streamFile?(item: MediaItem, writer: { write(data: any): Promise<void> | void; close(): Promise<void> | void; abort?(): Promise<void> | void }, signal?: AbortSignal): Promise<void>;
  saveFile(item: MediaItem): Promise<void>;
  clearFileCache(): Promise<void>;
};
