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
