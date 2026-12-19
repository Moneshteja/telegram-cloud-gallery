export type MediaKind = "photo" | "video";

export type MediaItem = {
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
  startedAt: number | null;
  finishedAt: number | null;
};

export type ChatInfo = {
  id: string;
  title: string;
  kind: "group" | "channel";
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
  connected: boolean;
  user: UserInfo | null;
  error: string | null;
  chat: { id: string; title: string } | null;
  index: IndexStatus;
  indexed: boolean;
  totals: { total: number; photos: number; videos: number };
};

export type Backend = {
  getStatus(): Promise<StatusResponse>;
  loginWithToken(token: string): Promise<void>;
  logout(): Promise<void>;
  listChats(): Promise<ChatInfo[]>;
  selectChat(chatId: string | null, title: string | null): Promise<void>;
  startIndex(mode: "sync" | "full"): Promise<IndexStatus>;
  getIndexStatus(): Promise<IndexStatus>;
  getTimeline(): Promise<YearCount[]>;
  queryMedia(params: URLSearchParams): Promise<{ items: MediaItem[]; nextCursor: string | null }>;
  thumbUrl(item: MediaItem): Promise<string | null>;
  fileUrl(item: MediaItem): Promise<string>;
  saveFile(item: MediaItem): Promise<void>;
  clearFileCache(): Promise<void>;
};
