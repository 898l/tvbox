// Upstash Redis REST 存储（Vercel 部署用，Vercel KV / Upstash 集成自动注入环境变量）
import type { Storage } from './interface';

export class UpstashStorage implements Storage {
  constructor(private url: string, private token: string) {}
  private async cmd(args: string[]): Promise<unknown> {
    const resp = await fetch(this.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    if (!resp.ok) throw new Error(`Upstash ${resp.status}`);
    const data = await resp.json() as { result?: unknown };
    return data.result ?? null;
  }
  async get(key: string): Promise<string | null> {
    const v = await this.cmd(['GET', key]);
    return typeof v === 'string' ? v : null;
  }
  async put(key: string, value: string): Promise<void> {
    const existing = await this.get(key);
    if (existing === value) return;
    await this.cmd(['SET', key, value]);
  }
}
