import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["telegram", "better-sqlite3"],
};

export default nextConfig;
