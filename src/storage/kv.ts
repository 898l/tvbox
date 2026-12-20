// Cloudflare KV 适配

import type { Storage } from './interface';

export class KVStorage implements Storage {
  constructor(private kv: KVNamespace) {}

  async get(key: string): Promise<string | null> {
    return this.kv.get(key);
  }

  async put(key: string, value: string): Promise<void> {
    // 先读后写去重：JAR/直播映射等每次聚合重复写相同值，是 put 额度的大户
    const existing = await this.kv.get(key);
    if (existing === value) return;
    await this.kv.put(key, value);
  }
}
